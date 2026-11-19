using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
internal static partial class WindowsImaging
{
    internal const int MaxJpegEncodedBytes = 16 * 1024 * 1024;
    private const int MaxEdge = 8192;
    private const ulong MaxPixels = 50_000_000;
    private const int AlreadyInDifferentApartment = unchecked((int)0x80010106);
    private const int PropertyNotFound = unchecked((int)0x88982F40);
    private const ushort UnsignedShortVariant = 18; // VT_UI2

    private static readonly Guid JpegDecoderClass = new("9456a480-e88b-43ea-9e73-0b2d9b71b1ca");
    private static readonly Guid ImagingFactoryClass = new("cacaf262-9370-4615-a13b-9f5539da4c0a");
    private static readonly Guid JpegFormat = new("19e4a5aa-5662-4fc5-a0c0-1758028e1057");
    private static readonly Guid Gray8 = new("6fddc324-4e03-4bfe-b185-3d77768dc908");
    private static readonly Guid Bgr24 = new("6fddc324-4e03-4bfe-b185-3d77768dc90c");

    internal static JsonObject? JpegTarget(byte[] jpeg, JsonNode? selection)
    {
        if (jpeg.Length is < 4 or > MaxJpegEncodedBytes || jpeg[0] != 0xff || jpeg[1] != 0xd8 ||
            jpeg[^2] != 0xff || jpeg[^1] != 0xd9) return null;

        int apartment = CoInitializeEx(0, 0); // Use MTA if this thread has no apartment.
        if (apartment < 0 && apartment != AlreadyInDifferentApartment) Marshal.ThrowExceptionForHR(apartment);
        IStream? stream = null;
        BitmapDecoder? decoder = null;
        FrameDecode? frame = null;
        ImagingFactory? factory = null;
        FlipRotator? rotator = null;
        try
        {
            stream = TakeComPointer<IStream>(SHCreateMemStream(jpeg, (uint)jpeg.Length));
            decoder = Activate<BitmapDecoder>(JpegDecoderClass);
            decoder.Initialize(stream, 0); // WICDecodeMetadataCacheOnDemand
            decoder.GetContainerFormat(out var container);
            decoder.GetFrameCount(out uint frames);
            if (container != JpegFormat || frames != 1) return null;
            decoder.GetFrame(0, out frame);
            var bitmap = (BitmapSource)frame;
            bitmap.GetSize(out uint width, out uint height);
            if (width is 0 or > MaxEdge || height is 0 or > MaxEdge || (ulong)width * height > MaxPixels) return null;

            int orientation = Orientation(frame);
            if (orientation is < 1 or > 8) return null;
            const uint rotate90 = 1, rotate180 = 2, rotate270 = 3, flipHorizontal = 8, flipVertical = 16;
            // WIC flips before rotating. EXIF 5 and 7 transpose and transverse respectively.
            uint transform = orientation switch
            {
                2 => flipHorizontal, 3 => rotate180, 4 => flipVertical,
                5 => flipVertical | rotate90, 6 => rotate90, 7 => flipHorizontal | rotate90, 8 => rotate270,
                _ => 0
            };
            if (transform != 0)
            {
                factory = Activate<ImagingFactory>(ImagingFactoryClass);
                factory.CreateBitmapFlipRotator(out rotator);
                rotator.Initialize(bitmap, transform);
                bitmap = (BitmapSource)rotator;
            }

            bitmap.GetSize(out uint displayWidth, out uint displayHeight);
            if (displayWidth != (orientation >= 5 ? height : width) || displayHeight != (orientation >= 5 ? width : height)) return null;
            if (PixelRange(selection, (int)displayWidth, (int)displayHeight) is not { } range || !DecodeSelection(bitmap, range)) return null;
            return new JsonObject
            {
                ["kind"] = "photo", ["mimeType"] = "image/jpeg", ["orientation"] = "from-image",
                ["coordinateSpace"] = "oriented_image_pixels", ["rasterWidth"] = displayWidth, ["rasterHeight"] = displayHeight,
                ["pixelRange"] = new JsonObject { ["x"] = range.X, ["y"] = range.Y, ["width"] = range.Width, ["height"] = range.Height }
            };
        }
        catch (COMException error) when (((uint)error.ErrorCode & 0xFFFFFF00) == 0x88982F00)
        {
            // WIC rejected the encoded stream, metadata, output format or requested pixels.
            return null;
        }
        finally
        {
            Release(rotator);
            Release(factory);
            Release(frame);
            Release(decoder);
            Release(stream);
            if (apartment >= 0) CoUninitialize();
        }
    }

    private static int Orientation(FrameDecode frame)
    {
        frame.GetMetadataQueryReader(out var reader);
        var value = default(PropVariant);
        try
        {
            int status = reader.GetMetadataByName("/app1/ifd/{ushort=274}", ref value);
            if (status == PropertyNotFound) return 1;
            Marshal.ThrowExceptionForHR(status);
            return value.Type == UnsignedShortVariant ? value.UnsignedShort : 0;
        }
        finally
        {
            PropVariantClear(ref value);
            Release(reader);
        }
    }

    private static Rect? PixelRange(JsonNode? selection, int width, int height)
    {
        if (selection is null) return new Rect(0, 0, width, height);
        long x = (long)selection["x"]!, y = (long)selection["y"]!;
        long w = (long)selection["width"]!, h = (long)selection["height"]!;
        if (x < 0 || y < 0 || w <= 0 || h <= 0 || x > width - w || y > height - h) return null;
        return new Rect((int)x, (int)y, (int)w, (int)h);
    }

    private static bool DecodeSelection(BitmapSource bitmap, Rect region)
    {
        bitmap.GetPixelFormat(out var format);
        int pixelBytes = format == Bgr24 ? 3 : format == Gray8 ? 1 : 0;
        if (pixelBytes == 0) return false;
        // Exercise decoding at both edges of the oriented selection, using only a row-sized managed buffer.
        var row = new byte[region.Width * pixelBytes];
        var sample = new Rect(region.X, region.Y, region.Width, 1);
        try
        {
            bitmap.CopyPixels(ref sample, (uint)row.Length, (uint)row.Length, row);
            if (region.Height > 1)
            {
                sample.Y = region.Y + region.Height - 1;
                bitmap.CopyPixels(ref sample, (uint)row.Length, (uint)row.Length, row);
            }
            return true;
        }
        finally { CryptographicOperations.ZeroMemory(row); }
    }

    private static T Activate<T>(Guid classId) where T : class
    {
        var iid = typeof(T).GUID;
        Marshal.ThrowExceptionForHR(CoCreateInstance(in classId, 0, 1, in iid, out nint pointer)); // CLSCTX_INPROC_SERVER
        return TakeComPointer<T>(pointer);
    }

    private static T TakeComPointer<T>(nint pointer) where T : class
    {
        if (pointer == 0) throw new InvalidOperationException("WIC_OBJECT_UNAVAILABLE");
        try { return (T)Marshal.GetObjectForIUnknown(pointer); }
        finally { Marshal.Release(pointer); }
    }

    private static void Release(object? value)
    {
        if (value is not null) Marshal.ReleaseComObject(value);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect(int x, int y, int width, int height)
    {
        public int X = x, Y = y, Width = width, Height = height;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)] // PROPVARIANT on Windows x64
    private struct PropVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public ushort UnsignedShort;
    }

    // Preserve method order from wincodec.h, including the unused slots before each called method.
    [ComImport, Guid("9edde9e7-8dee-47ea-99df-e6faf2ed44bf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface BitmapDecoder
    {
        void QueryCapability(IStream stream, out uint capability);
        void Initialize(IStream stream, uint decodeOptions);
        void GetContainerFormat(out Guid format);
        void GetDecoderInfo(out nint decoderInfo);
        void CopyPalette(nint palette);
        void GetMetadataQueryReader(out nint reader);
        void GetPreview(out nint preview);
        void GetColorContexts(uint count, nint contexts, out uint actual);
        void GetThumbnail(out nint thumbnail);
        void GetFrameCount(out uint count);
        void GetFrame(uint index, out FrameDecode frame);
    }

    [ComImport, Guid("00000120-a8f2-4877-ba0a-fd2b6645fb94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface BitmapSource
    {
        void GetSize(out uint width, out uint height);
        void GetPixelFormat(out Guid format);
        void GetResolution(out double dpiX, out double dpiY);
        void CopyPalette(nint palette);
        void CopyPixels(ref Rect rect, uint stride, uint bufferSize, [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] byte[] buffer);
    }

    [ComImport, Guid("3b16811b-6a43-4ec9-a813-3d930c13b940"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface FrameDecode
    {
        void GetSize(out uint width, out uint height);
        void GetPixelFormat(out Guid format);
        void GetResolution(out double dpiX, out double dpiY);
        void CopyPalette(nint palette);
        void CopyPixels(ref Rect rect, uint stride, uint bufferSize, nint buffer);
        void GetMetadataQueryReader(out MetadataQueryReader reader);
    }

    [ComImport, Guid("30989668-e1c9-4597-b395-458eedb808df"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface MetadataQueryReader
    {
        void GetContainerFormat(out Guid format);
        void GetLocation(uint capacity, nint location, out uint actual);
        [PreserveSig] int GetMetadataByName([MarshalAs(UnmanagedType.LPWStr)] string name, ref PropVariant value);
    }

    [ComImport, Guid("ec5ec8a9-c395-4314-9c77-54d7a935ff70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ImagingFactory
    {
        void CreateDecoderFromFilename(nint filename, nint vendor, uint access, uint metadata, out nint decoder);
        void CreateDecoderFromStream(nint stream, nint vendor, uint metadata, out nint decoder);
        void CreateDecoderFromFileHandle(nuint file, nint vendor, uint metadata, out nint decoder);
        void CreateComponentInfo(in Guid component, out nint info);
        void CreateDecoder(in Guid format, nint vendor, out nint decoder);
        void CreateEncoder(in Guid format, nint vendor, out nint encoder);
        void CreatePalette(out nint palette);
        void CreateFormatConverter(out FormatConverter converter);
        void CreateBitmapScaler(out nint scaler);
        void CreateBitmapClipper(out nint clipper);
        void CreateBitmapFlipRotator(out FlipRotator rotator);
    }

    [ComImport, Guid("5009834f-2d6a-41ce-9e1b-17c5aff7a782"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface FlipRotator
    {
        void GetSize(out uint width, out uint height);
        void GetPixelFormat(out Guid format);
        void GetResolution(out double dpiX, out double dpiY);
        void CopyPalette(nint palette);
        void CopyPixels(ref Rect rect, uint stride, uint bufferSize, nint buffer);
        void Initialize(BitmapSource source, uint options);
    }

    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CoInitializeEx(nint reserved, uint flags);
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void CoUninitialize();
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CoCreateInstance(in Guid classId, nint outer, uint context, in Guid iid, out nint pointer);
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int PropVariantClear(ref PropVariant value);
    [DllImport("shlwapi.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern nint SHCreateMemStream([In] byte[] original, uint length);
}
