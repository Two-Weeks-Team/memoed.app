namespace Memoed.Windows;

internal sealed class MicrophoneStartGate
{
    private readonly object sync = new();
    private bool locked, suspended, closed;
    private Lease? current;

    internal Lease? TryRegister()
    {
        lock (sync)
        {
            if (Blocked || current is not null) return null;
            return current = new Lease(this);
        }
    }

    internal void SetLocked(bool value)
    {
        Volatile.Write(ref locked, value);
        if (value) CancelCurrent();
    }

    internal void SetSuspended(bool value)
    {
        Volatile.Write(ref suspended, value);
        if (value) CancelCurrent();
    }

    internal void Close()
    {
        Volatile.Write(ref closed, true);
        CancelCurrent();
    }

    private bool Blocked => Volatile.Read(ref locked) || Volatile.Read(ref suspended) || Volatile.Read(ref closed);

    private void CancelCurrent()
    {
        lock (sync) current?.CancelLocked();
    }

    internal sealed class Lease(MicrophoneStartGate gate) : IDisposable
    {
        private readonly CancellationTokenSource stop = new();
        private bool stopping;
        internal CancellationToken Token => stop.Token;
        internal bool StopRequested => Volatile.Read(ref stopping);

        internal void CancelLocked()
        {
            Volatile.Write(ref stopping, true);
            stop.Cancel();
        }

        internal void RunNative(Action action)
        {
            lock (gate.sync)
            {
                if (gate.current != this || gate.Blocked || StopRequested)
                    throw new OperationCanceledException();
                action();
            }
        }

        internal void Stop()
        {
            // Publish the stop even if WaveOpen currently holds the gate.
            Volatile.Write(ref stopping, true);
            lock (gate.sync)
            {
                if (gate.current == this) CancelLocked();
            }
        }

        public void Dispose()
        {
            lock (gate.sync)
            {
                if (gate.current != this) return;
                CancelLocked();
                gate.current = null;
                stop.Dispose();
            }
        }
    }
}
