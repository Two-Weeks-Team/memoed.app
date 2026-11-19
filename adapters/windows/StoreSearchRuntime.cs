using System.Runtime.Versioning;
using Memoed.Store;

[SupportedOSPlatform("windows")]
public static class StoreSearchRuntime
{
    public static string SearchSources(this ProtectedStore store, string spec) =>
        store.ProjectionIndex().Search(spec, includeOriginalAccess: true, MemoedCore.ProcessText);

    public static string OpenTextOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolveTextOriginal(access, card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal);

    public static (string Response, byte[]? Original) OpenPhotoOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolvePhotoOriginal(access, card, MemoedCore.ProcessText);

    public static (string Response, byte[]? Original) OpenVideoOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolveVideoOriginal(access, card, MemoedCore.ProcessText);

    public static (string Response, byte[]? Original) OpenContextWavOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolveContextWavOriginal(access, card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal);

    public static (string Response, byte[]? Original) OpenContextPngOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolveContextPngOriginal(access, card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal);

    public static string OpenContextEventOriginal(this ProtectedStore store, string access, string card) =>
        store.ResolveContextEventOriginal(access, card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal);
}
