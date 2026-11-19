using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Runtime.Versioning;
using System.Text.Json.Nodes;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
internal static class WindowsVideo
{
    private const uint FirstVideo = 0xFFFFFFFC, AllStreams = 0xFFFFFFFE, MediaSource = 0xFFFFFFFF;
    private const uint EndOfStream = 2, StreamTick = 0x100, InvalidStream = 1 | 4 | 0x10;
    private const int DifferentApartment = unchecked((int)0x80010106), MaxReadSamples = 256;
    private const ushort SignedLongVariant = 20, UnsignedLongVariant = 21; // VT_I8, VT_UI8
    private static readonly Guid MajorType = new("48eba18e-f8c9-4687-bf11-0a74c9f96a8f");
    private static readonly Guid Subtype = new("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
    private static readonly Guid FrameSize = new("1652c33d-d6b2-4012-b834-72030849a37d");
    private static readonly Guid PresentationDuration = new("6c990d33-bb8e-477a-8598-0d5d96fcd88a");
    private static readonly Guid DisableDxva = new("aa456cfd-3943-4a1e-a77d-1838c0ea2e35");
    private static readonly Guid Video = new("73646976-0000-0010-8000-00aa00389b71");
    private static readonly Guid H264 = new("34363248-0000-0010-8000-00aa00389b71");
    private static readonly Guid Nv12 = new("3231564e-0000-0010-8000-00aa00389b71");

    internal static JsonObject? Target(byte[] original, JsonNode? selection)
    {
        long requested = (long)(uint)selection! * WindowsMp4.TicksPerMillisecond;
        if (!WindowsMp4.TryTiming(original, out var timing) || !timing.Contains(requested)) return null;

        int apartment = CoInitializeEx(0, 0);
        if (apartment < 0 && apartment != DifferentApartment) Marshal.ThrowExceptionForHR(apartment);
        bool started = false;
        IStream? memory = null;
        ByteStream? stream = null;
        Attributes? options = null;
        SourceReader? reader = null;
        try
        {
            Marshal.ThrowExceptionForHR(MFStartup(0x00020070, 1)); // MF_VERSION, MFSTARTUP_NOSOCKET
            started = true;
            nint pointer = SHCreateMemStream(original, (uint)original.Length);
            if (pointer == 0) throw new InvalidOperationException("MF_MEMORY_STREAM_UNAVAILABLE");
            try { memory = (IStream)Marshal.GetObjectForIUnknown(pointer); }
            finally { Marshal.Release(pointer); }
            Marshal.ThrowExceptionForHR(MFCreateMFByteStreamOnStream(memory, out stream));
            Marshal.ThrowExceptionForHR(MFCreateAttributes(out options, 1));
            options.SetUINT32(in DisableDxva, 1);
            Marshal.ThrowExceptionForHR(MFCreateSourceReaderFromByteStream(stream, options, out reader));
            if (!DurationMatches(reader, timing, requested) || !ConfigureDecoder(reader)) return null;

            if (requested != 0)
            {
                var time = new PropVariant { Type = SignedLongVariant, SignedLong = requested };
                reader.SetCurrentPosition(in Guid.Empty, in time);
            }
            return DecodeAt(reader, requested, timing.DurationMs);
        }
        catch (COMException error) when (((uint)error.ErrorCode >> 16) == 0xC00D)
        {
            // Media Foundation rejected the stream, media type, seek or sample.
            return null;
        }
        finally
        {
            Release(reader);
            Release(options);
            Release(stream);
            Release(memory);
            if (started) MFShutdown();
            if (apartment >= 0) CoUninitialize();
        }
    }

    private static bool DurationMatches(SourceReader reader, WindowsMp4.Timing timing, long requested)
    {
        var value = default(PropVariant);
        try
        {
            reader.GetPresentationAttribute(MediaSource, in PresentationDuration, out value);
            return value.Type == UnsignedLongVariant && (ulong)requested < value.UnsignedLong && timing.MatchesNativeDuration(value.UnsignedLong);
        }
        finally { PropVariantClear(ref value); }
    }

    private static bool ConfigureDecoder(SourceReader reader)
    {
        reader.SetStreamSelection(AllStreams, false);
        reader.SetStreamSelection(FirstVideo, true);
        reader.GetNativeMediaType(FirstVideo, 0, out var native);
        try { if (!IsBoundedVideo(native, H264)) return false; }
        finally { Release(native); }

        Marshal.ThrowExceptionForHR(MFCreateMediaType(out var output));
        try
        {
            var attributes = (Attributes)output;
            attributes.SetGUID(in MajorType, in Video);
            attributes.SetGUID(in Subtype, in Nv12);
            reader.SetCurrentMediaType(FirstVideo, 0, output);
            return true;
        }
        finally { Release(output); }
    }

    private static bool IsBoundedVideo(MediaType mediaType, Guid expectedSubtype)
    {
        var attributes = (Attributes)mediaType;
        attributes.GetGUID(in MajorType, out var kind);
        attributes.GetGUID(in Subtype, out var subtype);
        attributes.GetUINT64(in FrameSize, out ulong size);
        var width = (uint)(size >> 32);
        var height = (uint)size;
        return kind == Video && subtype == expectedSubtype && width is >= 1 and <= 4096 && height is >= 1 and <= 4096 &&
            (ulong)width * height <= 4096UL * 2160;
    }

    private static JsonObject? DecodeAt(SourceReader reader, long requested, double durationMs)
    {
        for (int i = 0; i < MaxReadSamples; i++)
        {
            reader.ReadSample(FirstVideo, 0, out uint stream, out uint flags, out long timestamp, out nint sample);
            try
            {
                if ((flags & InvalidStream) != 0 || stream != 0) return null;
                if (sample != 0 && (flags & StreamTick) == 0)
                {
                    if (timestamp > requested) return null;
                    if (timestamp == requested)
                    {
                        reader.GetCurrentMediaType(FirstVideo, out var actual);
                        try { if (!IsBoundedVideo(actual, Nv12)) return null; }
                        finally { Release(actual); }
                        return new JsonObject
                        {
                            ["kind"] = "video", ["mimeType"] = "video/mp4",
                            ["atMs"] = timestamp / WindowsMp4.TicksPerMillisecond,
                            ["durationMs"] = durationMs
                        };
                    }
                }
                if ((flags & EndOfStream) != 0) return null;
            }
            finally { if (sample != 0) Marshal.Release(sample); }
        }
        return null;
    }

    private static void Release(object? value)
    {
        if (value is not null) Marshal.ReleaseComObject(value);
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)] // PROPVARIANT on Windows x64
    private struct PropVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public long SignedLong;
        [FieldOffset(8)] public ulong UnsignedLong;
    }

    [ComImport, Guid("ad4c1b00-4bf7-422f-9175-756693d9130d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ByteStream { }

    [ComImport, Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface MediaType { }

    // Native method order from the pinned Windows SDK declarations.
    [ComImport, Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface Attributes
    {
        void GetItem(in Guid key, nint value);
        void GetItemType(in Guid key, out uint type);
        void CompareItem(in Guid key, nint value, out int result);
        void Compare(Attributes other, uint matchType, out int result);
        void GetUINT32(in Guid key, out uint value);
        void GetUINT64(in Guid key, out ulong value);
        void GetDouble(in Guid key, out double value);
        void GetGUID(in Guid key, out Guid value);
        void GetStringLength(in Guid key, out uint length);
        void GetString(in Guid key, nint value, uint capacity, out uint length);
        void GetAllocatedString(in Guid key, out nint value, out uint length);
        void GetBlobSize(in Guid key, out uint length);
        void GetBlob(in Guid key, nint data, uint capacity, out uint length);
        void GetAllocatedBlob(in Guid key, out nint data, out uint length);
        void GetUnknown(in Guid key, in Guid iid, out nint value);
        void SetItem(in Guid key, nint value);
        void DeleteItem(in Guid key);
        void DeleteAllItems();
        void SetUINT32(in Guid key, uint value);
        void SetUINT64(in Guid key, ulong value);
        void SetDouble(in Guid key, double value);
        void SetGUID(in Guid key, in Guid value);
    }

    [ComImport, Guid("70ae66f2-c809-4e4f-8915-bdcb406b7993"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface SourceReader
    {
        void GetStreamSelection(uint stream, out int selected);
        void SetStreamSelection(uint stream, [MarshalAs(UnmanagedType.Bool)] bool selected);
        void GetNativeMediaType(uint stream, uint typeIndex, out MediaType mediaType);
        void GetCurrentMediaType(uint stream, out MediaType mediaType);
        void SetCurrentMediaType(uint stream, nint reserved, MediaType mediaType);
        void SetCurrentPosition(in Guid timeFormat, in PropVariant position);
        void ReadSample(uint stream, uint control, out uint actual, out uint flags, out long timestamp, out nint sample);
        void Flush(uint stream);
        void GetServiceForStream(uint stream, in Guid service, in Guid iid, out nint value);
        void GetPresentationAttribute(uint stream, in Guid key, out PropVariant value);
    }

    [DllImport("mfplat.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFShutdown();
    [DllImport("mfplat.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFCreateMFByteStreamOnStream(IStream memory, out ByteStream stream);
    [DllImport("mfplat.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFCreateAttributes(out Attributes attributes, uint capacity);
    [DllImport("mfplat.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFCreateMediaType(out MediaType mediaType);
    [DllImport("mfreadwrite.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int MFCreateSourceReaderFromByteStream(ByteStream stream, Attributes options, out SourceReader reader);
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CoInitializeEx(nint reserved, uint flags);
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void CoUninitialize();
    [DllImport("ole32.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int PropVariantClear(ref PropVariant value);
    [DllImport("shlwapi.dll", ExactSpelling = true), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern nint SHCreateMemStream([In] byte[] bytes, uint length);
}
