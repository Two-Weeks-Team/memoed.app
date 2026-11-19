using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Memoed.Store;

internal static partial class WindowsImaging
{
    internal const int MaxPngEncodedBytes = 32 * 1024 * 1024;
    private const uint MaxPngEdge = 8192;
    private const ulong MaxPngPixels = 16 * 1024 * 1024; // At most 64 MiB of BGRA pixels.

    private static readonly byte[] PngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
    private static readonly Guid PngDecoderClass = new("389ea17b-5078-4cde-b6ef-25c15175c751");
    private static readonly Guid PngFormat = new("1b7cfaf4-713f-473c-bbcd-6137425faeaf");
    private static readonly Guid Bgra32 = new("6fddc324-4e03-4bfe-b185-3d77768dc90f");

    internal sealed record PngRaster(int Width, int Height, byte[] Pixels);

    internal static JsonObject? PngTarget(byte[] png, JsonObject selection)
    {
        var raster = DecodePng(png);
        if (raster is null) return null;
        try
        {
            var target = selection.DeepClone().AsObject();
            target["pixelRange"] = new JsonObject { ["x"] = 0, ["y"] = 0, ["width"] = raster.Width, ["height"] = raster.Height };
            return target;
        }
        finally { CryptographicOperations.ZeroMemory(raster.Pixels); }
    }

    internal static PngRaster? DecodePng(byte[] png)
    {
        if (png.Length is < 33 or > MaxPngEncodedBytes || !png.AsSpan().StartsWith(PngSignature) ||
            BinaryPrimitives.ReadUInt32BigEndian(png.AsSpan(8, 4)) != 13 || !png.AsSpan(12, 4).SequenceEqual("IHDR"u8)) return null;
        uint width = BinaryPrimitives.ReadUInt32BigEndian(png.AsSpan(16, 4));
        uint height = BinaryPrimitives.ReadUInt32BigEndian(png.AsSpan(20, 4));
        if (width is 0 or > MaxPngEdge || height is 0 or > MaxPngEdge || (ulong)width * height > MaxPngPixels ||
            !CompletePngContainer(png.AsSpan(8))) return null;

        int apartment = CoInitializeEx(0, 0);
        if (apartment < 0 && apartment != AlreadyInDifferentApartment) Marshal.ThrowExceptionForHR(apartment);
        IStream? stream = null;
        BitmapDecoder? decoder = null;
        FrameDecode? frame = null;
        ImagingFactory? factory = null;
        FormatConverter? converter = null;
        byte[]? pixels = null;
        bool returned = false;
        try
        {
            stream = TakeComPointer<IStream>(SHCreateMemStream(png, (uint)png.Length));
            decoder = Activate<BitmapDecoder>(PngDecoderClass);
            decoder.Initialize(stream, 0);
            decoder.GetContainerFormat(out var format);
            decoder.GetFrameCount(out uint frames);
            if (format != PngFormat || frames != 1) return null;
            decoder.GetFrame(0, out frame);
            frame.GetSize(out uint actualWidth, out uint actualHeight);
            if (actualWidth != width || actualHeight != height) return null;

            factory = Activate<ImagingFactory>(ImagingFactoryClass);
            factory.CreateFormatConverter(out converter);
            converter.Initialize((BitmapSource)frame, in Bgra32, 0, 0, 0, 0);
            var bitmap = (BitmapSource)converter;
            var rect = new Rect(0, 0, (int)width, (int)height);
            int stride = (int)width * 4;
            pixels = new byte[stride * (int)height];
            bitmap.CopyPixels(ref rect, (uint)stride, (uint)pixels.Length, pixels);
            returned = true;
            return new PngRaster(rect.Width, rect.Height, pixels);
        }
        catch (COMException error) when (((uint)error.ErrorCode & 0xFFFFFF00) == 0x88982F00) { return null; }
        finally
        {
            if (!returned && pixels is not null) CryptographicOperations.ZeroMemory(pixels);
            Release(converter);
            Release(factory);
            Release(frame);
            Release(decoder);
            Release(stream);
            if (apartment >= 0) CoUninitialize();
        }
    }

    private static bool CompletePngContainer(ReadOnlySpan<byte> chunks)
    {
        bool hasImageData = false;
        // WIC can produce a raster for an incomplete IDAT. Require complete chunks and a terminal IEND first.
        while (chunks.Length >= 12)
        {
            uint length = BinaryPrimitives.ReadUInt32BigEndian(chunks);
            if (length > chunks.Length - 12) return false;
            var type = chunks.Slice(4, 4);
            if (type.SequenceEqual("IEND"u8))
                return hasImageData && length == 0 && chunks.Length == 12 && BinaryPrimitives.ReadUInt32BigEndian(chunks[8..]) == 0xae426082;
            if (type.SequenceEqual("IDAT"u8) && length > 0) hasImageData = true;
            chunks = chunks[((int)length + 12)..];
        }
        return false;
    }

    // IWICFormatConverter derives from IWICBitmapSource. The first five slots are inherited.
    [ComImport, Guid("00000301-a8f2-4877-ba0a-fd2b6645fb94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface FormatConverter
    {
        void GetSize(out uint width, out uint height);
        void GetPixelFormat(out Guid format);
        void GetResolution(out double dpiX, out double dpiY);
        void CopyPalette(nint palette);
        void CopyPixels(ref Rect rect, uint stride, uint bufferSize, nint buffer);
        void Initialize(BitmapSource source, in Guid format, uint dither, nint palette, double alphaThreshold, uint paletteTranslate);
    }
}
