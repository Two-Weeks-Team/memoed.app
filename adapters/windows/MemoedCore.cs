using System.Runtime.InteropServices;
using System.Text;

internal static class MemoedCore
{
    private const int MaxAbiBytes = 4 * 1024 * 1024;

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeResult { public uint Status; public nuint Length; }
    [DllImport("memoed_native", CallingConvention = CallingConvention.Cdecl)]
    private static extern NativeResult memoed_process_v1([In] byte[] input, nuint length,
                                                        [Out] byte[]? output, nuint capacity);
    [DllImport("memoed_native", CallingConvention = CallingConvention.Cdecl)]
    private static extern NativeResult memoed_process_original_v1([In] byte[] input, nuint length,
        [In] byte[] original, nuint originalLength, [Out] byte[]? output, nuint capacity);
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

    internal static string ProcessOriginal(string request, byte[] original)
    {
        if (Encoding.UTF8.GetByteCount(request) > MaxAbiBytes) throw new ArgumentOutOfRangeException(nameof(request));
        if (original.Length > MaxAbiBytes) throw new ArgumentOutOfRangeException(nameof(original));
        var input = Encoding.UTF8.GetBytes(request);
        var size = memoed_process_original_v1(input, (nuint)input.Length, original, (nuint)original.Length, null, 0);
        if (size.Status != 3 || size.Length > MaxAbiBytes) throw new InvalidOperationException($"Original ABI sizing status {size.Status}");
        var output = new byte[checked((int)size.Length)];
        var result = memoed_process_original_v1(input, (nuint)input.Length, original, (nuint)original.Length,
            output, (nuint)output.Length);
        if (result.Status != 0 || result.Length != (nuint)output.Length)
            throw new InvalidOperationException($"Original ABI status {result.Status}");
        return Encoding.UTF8.GetString(output);
    }
}
