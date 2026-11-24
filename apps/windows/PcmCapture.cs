using System.Buffers.Binary;
using System.Security.Cryptography;

namespace Memoed.Windows;

internal sealed class PcmCapture(long startTicks, long limitTicks) : IDisposable
{
    internal const int SamplesPerSecond = 16_000;
    internal const int SampleBytes = 2;
    internal const int MaximumBytes = SamplesPerSecond * SampleBytes * 120;
    private const int Header = 44;
    private byte[] buffer = new byte[Header + MaximumBytes];
    private int count;
    internal int Count => count;
    internal bool IsFull => count == MaximumBytes;

    internal bool Aligned(int length) => length > 0 && length % SampleBytes == 0;

    // Each callback must arrive inside the acquisition window. If its timing
    // is uncertain at the boundary, withhold the whole callback buffer.
    internal int Append(ReadOnlySpan<byte> pcm, long arrivedAt, bool stopping)
    {
        if (stopping || arrivedAt < startTicks || arrivedAt - startTicks >= limitTicks || !Aligned(pcm.Length)) return 0;
        int take = Math.Min(pcm.Length, MaximumBytes - count);
        pcm[..take].CopyTo(buffer.AsSpan(Header + count));
        count += take;
        return take;
    }

    internal byte[] Finish()
    {
        if (count == 0 || buffer.Length == 0) throw new InvalidDataException();
        "RIFF"u8.CopyTo(buffer);
        "WAVEfmt "u8.CopyTo(buffer.AsSpan(8));
        "data"u8.CopyTo(buffer.AsSpan(36));
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(4), count + 36);
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(16), 16);
        BinaryPrimitives.WriteInt16LittleEndian(buffer.AsSpan(20), 1);
        BinaryPrimitives.WriteInt16LittleEndian(buffer.AsSpan(22), 1);
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(24), SamplesPerSecond);
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(28), SamplesPerSecond * SampleBytes);
        BinaryPrimitives.WriteInt16LittleEndian(buffer.AsSpan(32), SampleBytes);
        BinaryPrimitives.WriteInt16LittleEndian(buffer.AsSpan(34), SampleBytes * 8);
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(40), count);
        if (count == MaximumBytes)
        {
            var output = buffer;
            buffer = [];
            return output;
        }
        return buffer.AsSpan(0, Header + count).ToArray();
    }

    public void Dispose() => CryptographicOperations.ZeroMemory(buffer);
}
