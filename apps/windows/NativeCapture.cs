using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using global::Windows.Graphics.Capture;
using global::Windows.Graphics.DirectX;
using global::Windows.Graphics.DirectX.Direct3D11;
using global::Windows.Graphics.Imaging;
using global::Windows.Media.Capture;
using global::Windows.Media.MediaProperties;
using global::Windows.Storage.Streams;

namespace Memoed.Windows;

internal sealed record CapturedOriginal(string Kind, byte[] Bytes, long RecordedAtMs);

internal static class NativeWindowProtection
{
    internal static bool Exclude(IntPtr window) => SetWindowDisplayAffinity(window, 0x11);
    [DllImport("user32.dll")] private static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
}

internal static class NativeCapture
{
    internal static async Task<CapturedOriginal?> PickFrameAsync(IntPtr window, CancellationToken cancellation)
    {
        if (!GraphicsCaptureSession.IsSupported()) throw new NotSupportedException();
        var picker = new GraphicsCapturePicker();
        WinRT.Interop.InitializeWithWindow.Initialize(picker, window);
        var item = await picker.PickSingleItemAsync().AsTask(cancellation);
        cancellation.ThrowIfCancellationRequested();
        if (item is null) return null;
        var size = item.Size;
        if (size.Width is < 1 or > 8192 || size.Height is < 1 or > 8192
            || (long)size.Width * size.Height > 16_777_216) throw new InvalidDataException();

        using var device = CreateDevice();
        using var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 1, size);
        using var session = pool.CreateCaptureSession(item);
        var captured = new TaskCompletionSource<CapturedOriginal>(TaskCreationOptions.RunContinuationsAsynchronously);
        long acquisitionStartTicks = 0;
        int first = 0;
        async void FrameArrived(Direct3D11CaptureFramePool sender, object _)
        {
            if (Interlocked.Exchange(ref first, 1) != 0) return;
            try
            {
                using var frame = sender.TryGetNextFrame() ?? throw new InvalidDataException();
                if (frame.ContentSize.Width != size.Width || frame.ContentSize.Height != size.Height)
                    throw new InvalidDataException();
                var received = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var eventTime = frame.SystemRelativeTime;
                var sinceFrame = Stopwatch.GetElapsedTime(0) - eventTime;
                // WGC reports the compositor's QPC time. Derive the original's
                // displayed wall time from that observation, never the picker click.
                if (eventTime.Ticks < Volatile.Read(ref acquisitionStartTicks) || sinceFrame < TimeSpan.Zero || sinceFrame > TimeSpan.FromSeconds(7))
                    throw new InvalidDataException();
                long acquired = received - (long)Math.Ceiling(sinceFrame.TotalMilliseconds);
                using var bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore);
                if (!HasVisiblePixels(bitmap)) throw new InvalidDataException();
                using var stream = new InMemoryRandomAccessStream();
                var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, stream);
                encoder.SetSoftwareBitmap(bitmap);
                await encoder.FlushAsync();
                var bytes = await ReadAsync(stream, 16 * 1024 * 1024);
                if (!captured.TrySetResult(new("photo", bytes, acquired)))
                    System.Security.Cryptography.CryptographicOperations.ZeroMemory(bytes);
            }
            catch (Exception error) { captured.TrySetException(error); }
        }
        void Closed(GraphicsCaptureItem _, object __) => captured.TrySetException(new InvalidDataException());
        pool.FrameArrived += FrameArrived;
        item.Closed += Closed;
        try
        {
            session.IsCursorCaptureEnabled = false;
            Volatile.Write(ref acquisitionStartTicks, Stopwatch.GetElapsedTime(0).Ticks);
            session.StartCapture();
            return await captured.Task.WaitAsync(TimeSpan.FromSeconds(7), cancellation);
        }
        finally
        {
            captured.TrySetCanceled();
            item.Closed -= Closed;
            pool.FrameArrived -= FrameArrived;
        }
    }

    private static bool HasVisiblePixels(SoftwareBitmap bitmap)
    {
        byte[] pixels = new byte[checked(bitmap.PixelWidth * bitmap.PixelHeight * 4)];
        try
        {
            bitmap.CopyToBuffer(pixels.AsBuffer());
            for (int index = 0; index < pixels.Length; index += 4)
                if ((pixels[index] | pixels[index + 1] | pixels[index + 2]) != 0) return true;
            return false;
        }
        finally { System.Security.Cryptography.CryptographicOperations.ZeroMemory(pixels); }
    }

    internal static async Task<byte[]> ReadAsync(IRandomAccessStream stream, int limit)
    {
        if (stream.Size is 0 || stream.Size > (ulong)limit) throw new InvalidDataException();
        using var reader = new DataReader(stream.GetInputStreamAt(0));
        uint size = (uint)stream.Size;
        if (await reader.LoadAsync(size) != size) throw new EndOfStreamException();
        byte[] bytes = new byte[size];
        reader.ReadBytes(bytes);
        return bytes;
    }

    private static IDirect3DDevice CreateDevice()
    {
        Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7,
            out var device, out _, IntPtr.Zero));
        try
        {
            var iid = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(device, in iid, out var dxgi));
            try
            {
                Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out var inspectable));
                try { return WinRT.MarshalInterface<IDirect3DDevice>.FromAbi(inspectable); }
                finally { Marshal.Release(inspectable); }
            }
            finally { Marshal.Release(dxgi); }
        }
        finally { Marshal.Release(device); }
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, uint driver, IntPtr software, uint flags, IntPtr levels,
        uint count, uint sdkVersion, out IntPtr device, out int featureLevel, IntPtr context);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);
}

internal sealed class MicrophoneRecording : IDisposable
{
    private readonly MediaCapture device = new();
    private readonly InMemoryRandomAccessStream stream = new();
    private long startedAtMs;
    private bool active;
    private bool disposed;
    private volatile bool failed;

    internal async Task StartAsync()
    {
        device.Failed += OnFailure;
        await device.InitializeAsync(new MediaCaptureInitializationSettings { StreamingCaptureMode = StreamingCaptureMode.Audio });
        var profile = MediaEncodingProfile.CreateWav(AudioEncodingQuality.Low);
        profile.Audio = AudioEncodingProperties.CreatePcm(16_000, 1, 16);
        await device.StartRecordToStreamAsync(profile, stream);
        startedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        active = !failed;
        if (!active) throw new InvalidDataException();
    }

    private void OnFailure(MediaCapture _, MediaCaptureFailedEventArgs __) => failed = true;

    internal async Task<CapturedOriginal> StopAsync()
    {
        if (!active || failed) throw new InvalidDataException();
        active = false;
        await device.StopRecordAsync();
        if (failed) throw new InvalidDataException();
        byte[] bytes = await NativeCapture.ReadAsync(stream, 4 * 1024 * 1024);
        if (bytes.Length <= 44 || !bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) || !bytes.AsSpan(8, 4).SequenceEqual("WAVE"u8))
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(bytes);
            throw new InvalidDataException();
        }
        return new("audio", bytes, startedAtMs);
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        device.Failed -= OnFailure;
        device.Dispose();
        stream.Dispose();
    }
}
