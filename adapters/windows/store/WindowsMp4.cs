using System.Buffers.Binary;

namespace Memoed.Store;

internal static class WindowsMp4
{
    internal const int MaxEncodedBytes = 16 * 1024 * 1024;
    internal const long TicksPerMillisecond = 10_000;
    private const ulong TicksPerSecond = 10_000_000;

    internal readonly record struct Timing(uint MovieScale, ulong MovieTicks, uint MediaScale, ulong MediaTicks)
    {
        internal double DurationMs => Math.Min(MovieTicks * 1000.0 / MovieScale, MediaTicks * 1000.0 / MediaScale);

        internal bool Contains(long requested) => requested >= 0 && (ulong)requested < 120 * TicksPerSecond &&
            (ulong)requested * MovieScale < MovieTicks * TicksPerSecond &&
            (ulong)requested * MediaScale < MediaTicks * TicksPerSecond;

        internal bool MatchesNativeDuration(ulong reported) =>
            MatchesClock(reported, MovieTicks, MovieScale) || MatchesClock(reported, MediaTicks, MediaScale);

        private static bool MatchesClock(ulong reported, ulong ticks, uint scale)
        {
            ulong value = ticks * TicksPerSecond;
            ulong floor = value / scale;
            return reported == floor || (value % scale != 0 && reported == floor + 1);
        }
    }

    internal static bool TryTiming(ReadOnlySpan<byte> raw, out Timing timing)
    {
        timing = default;
        if (raw.Length is < 16 or > MaxEncodedBytes || !raw.Slice(4, 4).SequenceEqual("ftyp"u8) ||
            Find(raw, "ftyp"u8, out var type) != 1 || !SupportedBrands(type) ||
            Find(raw, "moov"u8, out var movie) != 1 || Find(raw, "mdat"u8, out var data) != 1 || data.IsEmpty ||
            Find(raw, "moof"u8, out _) != 0 || Find(movie, "mvex"u8, out _) != 0 ||
            Find(movie, "mvhd"u8, out var movieHeader) != 1 || !Clock(movieHeader, out var movieScale, out var movieTicks) ||
            Find(movie, "trak"u8, out var track) != 1 || !IdentityEdit(track, movieTicks) ||
            Find(track, "mdia"u8, out var media) != 1 || Find(media, "mdhd"u8, out var mediaHeader) != 1 ||
            !Clock(mediaHeader, out var mediaScale, out var mediaTicks) ||
            Find(media, "hdlr"u8, out var handler) != 1 || handler.Length < 12 || !handler.Slice(8, 4).SequenceEqual("vide"u8) ||
            Find(media, "minf"u8, out var mediaInfo) != 1 || !HasLocalAvcEntry(mediaInfo)) return false;

        // The movie header can quantize the exact track duration to the movie timescale.
        // Only the difference caused by one movie tick's rounding is in this subset.
        ulong movieLength = movieTicks * mediaScale;
        ulong mediaLength = mediaTicks * movieScale;
        if (Math.Max(movieLength, mediaLength) - Math.Min(movieLength, mediaLength) >= mediaScale) return false;
        timing = new Timing(movieScale, movieTicks, mediaScale, mediaTicks);
        return true;
    }

    private static bool SupportedBrands(ReadOnlySpan<byte> type)
    {
        if (type.Length is < 8 or > (4096 - 8) || type.Length % 4 != 0) return false;
        if (Mp4Brand(type[..4])) return true;
        for (int i = 8; i < type.Length; i += 4)
            if (Mp4Brand(type.Slice(i, 4))) return true;
        return false;
    }

    private static bool Mp4Brand(ReadOnlySpan<byte> brand) => brand.SequenceEqual("isom"u8) || brand.SequenceEqual("iso2"u8) ||
        brand.SequenceEqual("mp41"u8) || brand.SequenceEqual("mp42"u8);

    private static bool Clock(ReadOnlySpan<byte> header, out uint scale, out ulong ticks)
    {
        scale = 0;
        ticks = 0;
        if (header.Length < 20 || header[0] > 1 || (header[0] == 1 && header.Length < 32)) return false;
        int offset = header[0] == 0 ? 12 : 20;
        scale = U32(header[offset..]);
        ticks = offset == 12 ? U32(header[(offset + 4)..]) : U64(header[(offset + 4)..]);
        // Integer milliseconds are on this clock's grid. Other ticks are at least 1us away,
        // so conversion to the native 100ns clock cannot turn one into an exact millisecond.
        return scale is >= 1000 and <= 1_000_000 && scale % 1000 == 0 && ticks > 0 && ticks <= (ulong)scale * 120;
    }

    private static bool IdentityEdit(ReadOnlySpan<byte> track, ulong movieTicks)
    {
        int edits = Find(track, "edts"u8, out var editBox);
        if (edits == 0) return true;
        if (edits != 1 || Find(editBox, "elst"u8, out var list) != 1 || list.Length < 20 || U32(list[4..]) != 1) return false;
        return list[0] switch
        {
            0 => list.Length == 20 && U32(list[8..]) == movieTicks && U32(list[12..]) == 0 && U32(list[16..]) == 0x00010000,
            1 => list.Length == 28 && U64(list[8..]) == movieTicks && U64(list[16..]) == 0 && U32(list[24..]) == 0x00010000,
            _ => false
        };
    }

    private static bool HasLocalAvcEntry(ReadOnlySpan<byte> mediaInfo)
    {
        // Only one self-contained data reference. Never hand an external media reference to the source resolver.
        if (Find(mediaInfo, "dinf"u8, out var dataInfo) != 1 || Find(dataInfo, "dref"u8, out var references) != 1 ||
            references.Length != 20 || U32(references) != 0 || U32(references[4..]) != 1 ||
            Find(references[8..], "url "u8, out var url) != 1 || url.Length != 4 || U32(url) != 1) return false;

        return Find(mediaInfo, "stbl"u8, out var table) == 1 && Find(table, "stsd"u8, out var descriptions) == 1 &&
            descriptions.Length >= 16 && U32(descriptions) == 0 && U32(descriptions[4..]) == 1 &&
            Find(descriptions[8..], "avc1"u8, out var avc) == 1 && avc.Length == descriptions.Length - 16 && avc.Length >= 78 &&
            BinaryPrimitives.ReadUInt16BigEndian(avc[6..]) == 1 && Find(avc[78..], "avcC"u8, out var config) == 1 &&
            config.Length >= 7 && config[0] == 1;
    }

    // Result is 1 when found once, 0 when absent and -1 for malformed or duplicate boxes.
    // This subset uses bounded 32-bit boxes with explicit ends.
    private static int Find(ReadOnlySpan<byte> input, ReadOnlySpan<byte> type, out ReadOnlySpan<byte> payload)
    {
        payload = default;
        bool found = false;
        for (int count = 0; !input.IsEmpty; count++)
        {
            if (input.Length < 8 || count >= 256) return -1;
            uint size = U32(input);
            if (size < 8 || size > input.Length) return -1;
            int length = (int)size;
            if (input.Slice(4, 4).SequenceEqual(type))
            {
                if (found) return -1;
                found = true;
                payload = input[8..length];
            }
            input = input[length..];
        }
        return found ? 1 : 0;
    }

    private static uint U32(ReadOnlySpan<byte> bytes) => BinaryPrimitives.ReadUInt32BigEndian(bytes);
    private static ulong U64(ReadOnlySpan<byte> bytes) => BinaryPrimitives.ReadUInt64BigEndian(bytes);
}
