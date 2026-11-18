using System.Runtime.InteropServices;
using System.Text;

internal static class MemoedCore
{
    [StructLayout(LayoutKind.Sequential)]
    private struct NativeResult { public uint Status; public nuint Length; }
    [DllImport("memoed_native", CallingConvention = CallingConvention.Cdecl)]
    private static extern NativeResult memoed_process_v1([In] byte[] input, nuint length,
                                                        [Out] byte[]? output, nuint capacity);
    public static string ProcessText(string input) => Encoding.UTF8.GetString(Process(Encoding.UTF8.GetBytes(input)));

    public static byte[] Process(byte[] input)
    {
        if (input.Length > 4194304) throw new ArgumentOutOfRangeException(nameof(input));
        var size = memoed_process_v1(input, (nuint)input.Length, null, 0);
        if (size.Status != 3 || size.Length > 4194304) throw new InvalidOperationException($"ABI sizing status {size.Status}");
        var output = new byte[checked((int)size.Length)];
        var result = memoed_process_v1(input, (nuint)input.Length, output, (nuint)output.Length);
        if (result.Status != 0 || result.Length != (nuint)output.Length) throw new InvalidOperationException($"ABI status {result.Status}");
        return output;
    }
}
