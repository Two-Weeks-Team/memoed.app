using System.Runtime.Versioning;

namespace Memoed.Store;

/// <summary>All live Store instances hold a shared read handle; physical cache
/// replacement requires an exclusive handle so peers cannot open mid-cleanup.</summary>
[SupportedOSPlatform("windows")]
internal sealed class StoreLease : IDisposable
{
    private readonly string path;
    private FileStream? handle;
    public StoreLease(string root)
    {
        path=Path.Combine(root,"coordinator.lock");
        if(!File.Exists(path)){try{using var created=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.ReadWrite);}catch(IOException){if(!File.Exists(path))throw;}}
        KeyStore.ProtectPath(path);handle=SharedHandle();
    }
    private FileStream SharedHandle()=>new(path,FileMode.Open,FileAccess.Read,FileShare.Read);
    public void AssertHeld(){if(handle is null||handle.SafeFileHandle.IsClosed||handle.SafeFileHandle.IsInvalid)throw new InvalidOperationException("STORE_MAINTENANCE_BUSY");}
    public void Exclusive()
    {
        if(handle is null)throw new ObjectDisposedException(nameof(StoreLease));handle.Dispose();handle=null;
        try{handle=new FileStream(path,FileMode.Open,FileAccess.ReadWrite,FileShare.None);}
        catch(IOException error){try{handle=SharedHandle();}catch{}throw new InvalidOperationException("STORE_PEERS_STILL_OPEN",error);}
    }
    public void Shared(){handle?.Dispose();handle=SharedHandle();}
    public void Dispose(){handle?.Dispose();handle=null;}
}
