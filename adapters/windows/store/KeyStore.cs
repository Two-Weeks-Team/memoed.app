using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed class KeyStore(string root, string scope)
{
    private readonly byte[] entropy = SHA256.HashData(Encoding.UTF8.GetBytes(scope));
    private bool rootProtected;
    [StructLayout(LayoutKind.Sequential)] private struct Blob { public int Length; public IntPtr Data; }
    [DllImport("crypt32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    [return:MarshalAs(UnmanagedType.Bool)] private static extern bool CryptProtectData(ref Blob input, string? description, ref Blob entropy, IntPtr reserved, IntPtr prompt, uint flags, out Blob output);
    [DllImport("crypt32.dll", SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)] private static extern bool CryptUnprotectData(ref Blob input, IntPtr description, ref Blob entropy, IntPtr reserved, IntPtr prompt, uint flags, out Blob output);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
#if DEBUG
    internal static Action<string>? ObserveFixtureProtection;
#endif
    public static void ProtectPath(string path)
    {
#if DEBUG
        ObserveFixtureProtection?.Invoke(path);
#endif
        var sid=WindowsIdentity.GetCurrent().User ?? throw new InvalidOperationException("WINDOWS_USER_REQUIRED");
        if(Directory.Exists(path)) {
            var security=new DirectorySecurity();security.SetAccessRuleProtection(true,false);security.SetOwner(sid);
            security.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.FullControl,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
            new DirectoryInfo(path).SetAccessControl(security);
        } else {
            var security=new FileSecurity();security.SetAccessRuleProtection(true,false);security.SetOwner(sid);
            security.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.FullControl,AccessControlType.Allow));new FileInfo(path).SetAccessControl(security);
        }
    }
    private byte[] Protect(byte[] data,bool decrypt)
    {
        Blob input=new(){Length=data.Length,Data=Marshal.AllocHGlobal(data.Length)},salt=new(){Length=entropy.Length,Data=Marshal.AllocHGlobal(entropy.Length)},output=default;
        try {
            Marshal.Copy(data,0,input.Data,data.Length);Marshal.Copy(entropy,0,salt.Data,entropy.Length);
            bool ok=decrypt?CryptUnprotectData(ref input,IntPtr.Zero,ref salt,IntPtr.Zero,IntPtr.Zero,1,out output):CryptProtectData(ref input,null,ref salt,IntPtr.Zero,IntPtr.Zero,1,out output);
            if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error());var result=new byte[output.Length];Marshal.Copy(output.Data,result,0,result.Length);return result;
        } finally {
            Marshal.Copy(new byte[input.Length],0,input.Data,input.Length);Marshal.FreeHGlobal(input.Data);Marshal.FreeHGlobal(salt.Data);if(output.Data!=IntPtr.Zero)LocalFree(output.Data);
        }
    }
    public byte[] Key(int version,bool create)
    {
        if(!Directory.Exists(root)){
            if(!create)throw new InvalidOperationException("KEY_MISSING");
            Directory.CreateDirectory(root);
            rootProtected=false;
        }
        if(!rootProtected){ProtectPath(root);rootProtected=true;}
        var file=Path.Combine(root,$"v{version}.key");
        if(File.Exists(file)) { var existing=Protect(File.ReadAllBytes(file),true);if(existing.Length!=32)throw new InvalidOperationException("INVALID_KEY");return existing; }
        if(!create)throw new InvalidOperationException("KEY_MISSING");
        var key=RandomNumberGenerator.GetBytes(32);var temporary=Path.Combine(root,Guid.NewGuid()+".tmp");
        try {
            var wrapped=Protect(key,false);using(var stream=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)){ProtectPath(temporary);stream.Write(wrapped);stream.Flush(true);}
            File.Move(temporary,file);ProtectPath(file);return key;
        } catch { CryptographicOperations.ZeroMemory(key);throw; }
    }
}
