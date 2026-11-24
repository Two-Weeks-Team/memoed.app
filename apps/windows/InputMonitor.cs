using System.Runtime.InteropServices;
using System.Windows.Interop;

namespace Memoed.Windows;

internal sealed class InputMonitor : IDisposable
{
    private const int HotKeyMessage = 0x0312;
    private const uint ControlAltNoRepeat = 0x4003;
    private readonly HwndSource source;
    private readonly Action activate;
    private int? activeId;

    internal InputMonitor(HwndSource source, Action activate)
    {
        this.source = source;
        this.activate = activate;
        source.AddHook(Handle);
    }

    internal bool Set(uint virtualKey)
    {
        int id = activeId == 1 ? 2 : 1;
        if (!RegisterHotKey(source.Handle, id, ControlAltNoRepeat, virtualKey)) return false;
        if (activeId is int previous) UnregisterHotKey(source.Handle, previous);
        activeId = id;
        return true;
    }

    private IntPtr Handle(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam, ref bool handled)
    {
        if (message == HotKeyMessage && wparam.ToInt32() == activeId)
        {
            handled = true;
            source.Dispatcher.BeginInvoke(activate);
        }
        return IntPtr.Zero;
    }

    public void Dispose()
    {
        Clear();
        source.RemoveHook(Handle);
    }

    internal void Clear()
    {
        if (activeId is int id) UnregisterHotKey(source.Handle, id);
        activeId = null;
    }

    [DllImport("user32.dll")] private static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hwnd, int id);
}
