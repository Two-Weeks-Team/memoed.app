using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Memoed.Windows;

internal sealed class MicrophoneRecording(MicrophoneStartGate.Lease admission) : IDisposable
{
    private const int ChunkBytes = PcmCapture.SamplesPerSecond * PcmCapture.SampleBytes / 5;
    private const int Completed = 1;
    private Task<CapturedOriginal>? recording;
    private int disposed;
    private static int deviceCleanupFailed;
    internal bool Finished => recording?.IsCompleted == true;
    internal bool StopRequested => admission.StopRequested;

    internal Task StartAsync()
    {
        if (Volatile.Read(ref deviceCleanupFailed) != 0) throw new InvalidOperationException("MICROPHONE_DRIVER_BUSY");
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        recording = Task.Factory.StartNew(() => Record(started), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        return started.Task;
    }

    internal void RequestStop() => admission.Stop();

    internal async Task<CapturedOriginal> StopAsync()
    {
        RequestStop();
        return await (recording ?? throw new InvalidOperationException());
    }

    private CapturedOriginal Record(TaskCompletionSource started)
    {
        using var available = new AutoResetEvent(false);
        var stop = admission.Token;
        var handles = new[] { available, stop.WaitHandle };
        var signal = available.SafeWaitHandle;
        bool signalPinned = false;
        IntPtr device = IntPtr.Zero;
        bool reset = false;
        var buffers = new List<(IntPtr Header, IntPtr Data, bool Prepared)>();
        var chunk = new byte[ChunkBytes];
        try
        {
            var format = new WaveFormat { Tag = 1, Channels = 1, Rate = PcmCapture.SamplesPerSecond,
                BytesPerSecond = PcmCapture.SamplesPerSecond * PcmCapture.SampleBytes,
                BlockAlign = PcmCapture.SampleBytes, BitsPerSample = PcmCapture.SampleBytes * 8 };
            signal.DangerousAddRef(ref signalPinned);
            admission.RunNative(() => Check(WaveOpen(out device, uint.MaxValue, in format, signal.DangerousGetHandle(), IntPtr.Zero, 0x50000)));
            for (int index = 0; index < 2; index++)
            {
                var data = Marshal.AllocHGlobal(ChunkBytes);
                IntPtr header;
                try { header = Marshal.AllocHGlobal((int)HeaderSize); }
                catch { Marshal.FreeHGlobal(data); throw; }
                buffers.Add((header, data, false));
                Marshal.StructureToPtr(new WaveHeader { Data = data, Capacity = ChunkBytes }, header, false);
                Check(WavePrepare(device, header, HeaderSize));
                buffers[index] = (header, data, true);
                Check(WaveAdd(device, header, HeaderSize));
            }
            long startTicks = Stopwatch.GetTimestamp();
            long startWall = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            long limit = 120 * Stopwatch.Frequency;
            using var pcm = new PcmCapture(startTicks, limit);
            admission.RunNative(() => Check(WaveStart(device)));
            started.TrySetResult();
            while (!stop.IsCancellationRequested && !pcm.IsFull)
            {
                long left = limit - (Stopwatch.GetTimestamp() - startTicks);
                if (left <= 0) break;
                int wait = WaitHandle.WaitAny(handles, TimeSpan.FromSeconds((double)left / Stopwatch.Frequency));
                if (wait != 0) break;
                foreach (var (headerPointer, data, _) in buffers)
                {
                    var header = Marshal.PtrToStructure<WaveHeader>(headerPointer);
                    if ((header.Flags & Completed) == 0) continue;
                    long now = Stopwatch.GetTimestamp();
                    if (now - startTicks >= limit || stop.IsCancellationRequested || pcm.IsFull) break;
                    if (header.Recorded > ChunkBytes) throw new InvalidDataException();
                    if (header.Recorded > 0)
                    {
                        Marshal.Copy(data, chunk, 0, (int)header.Recorded);
                        pcm.Append(chunk.AsSpan(0, (int)header.Recorded), Stopwatch.GetTimestamp(), stop.IsCancellationRequested);
                    }
                    if (!pcm.IsFull && !stop.IsCancellationRequested && Stopwatch.GetTimestamp() - startTicks < limit)
                        Check(WaveAdd(device, headerPointer, HeaderSize));
                }
            }
            Check(WaveReset(device));
            reset = true;
            return new CapturedOriginal("audio", pcm.Finish(), startWall);
        }
        catch (Exception error) { started.TrySetException(error); throw; }
        finally
        {
            CryptographicOperations.ZeroMemory(chunk);
            if (device != IntPtr.Zero && !reset)
            {
                // CALLBACK_EVENT signals this worker. Stop/reset happen off the
                // WPF dispatcher and outside any audio driver callback.
                WaveReset(device);
            }
            foreach (var (header, data, prepared) in buffers)
            {
                // A faulty driver may still own this unmanaged header. Leave
                // its bounded allocation in place and refuse a new capture.
                if (prepared && WaveUnprepare(device, header, HeaderSize) != 0)
                {
                    Interlocked.Exchange(ref deviceCleanupFailed, 1);
                    continue;
                }
                Marshal.Copy(chunk, 0, data, ChunkBytes);
                Marshal.FreeHGlobal(data);
                Marshal.FreeHGlobal(header);
            }
            if (device != IntPtr.Zero && WaveClose(device) != 0) Interlocked.Exchange(ref deviceCleanupFailed, 1);
            else if (signalPinned) signal.DangerousRelease();
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        RequestStop();
        if (recording is null) admission.Dispose();
        else _ = recording.ContinueWith(completed => { _ = completed.Exception; admission.Dispose(); }, TaskScheduler.Default);
    }

    private static void Check(uint result)
    {
        if (result != 0) throw new InvalidOperationException("MICROPHONE_CAPTURE_UNAVAILABLE");
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        internal ushort Tag, Channels;
        internal uint Rate, BytesPerSecond;
        internal ushort BlockAlign, BitsPerSample, ExtraSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WaveHeader
    {
        internal IntPtr Data;
        internal uint Capacity, Recorded;
        internal UIntPtr User;
        internal uint Flags, Loops;
        internal IntPtr Next;
        internal UIntPtr Reserved;
    }

    private static readonly uint HeaderSize = (uint)Marshal.SizeOf<WaveHeader>();

    [DllImport("winmm.dll", EntryPoint = "waveInOpen")]
    private static extern uint WaveOpen(out IntPtr device, uint id, in WaveFormat format, IntPtr signal, IntPtr context, uint flags);
    [DllImport("winmm.dll", EntryPoint = "waveInPrepareHeader")]
    private static extern uint WavePrepare(IntPtr device, IntPtr header, uint length);
    [DllImport("winmm.dll", EntryPoint = "waveInAddBuffer")]
    private static extern uint WaveAdd(IntPtr device, IntPtr header, uint length);
    [DllImport("winmm.dll", EntryPoint = "waveInStart")]
    private static extern uint WaveStart(IntPtr device);
    [DllImport("winmm.dll", EntryPoint = "waveInReset")]
    private static extern uint WaveReset(IntPtr device);
    [DllImport("winmm.dll", EntryPoint = "waveInUnprepareHeader")]
    private static extern uint WaveUnprepare(IntPtr device, IntPtr header, uint length);
    [DllImport("winmm.dll", EntryPoint = "waveInClose")]
    private static extern uint WaveClose(IntPtr device);
}
