using System.Runtime.Versioning;
using Memoed.Store;

[SupportedOSPlatform("windows")]
public static class StoreSearchRuntime
{
    public static string SearchSources(this ProtectedStore store, string spec) =>
        store.ProjectionIndex().Search(spec, MemoedCore.ProcessText);
}
