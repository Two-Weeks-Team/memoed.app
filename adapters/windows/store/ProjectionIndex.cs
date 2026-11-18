using System.Runtime.Versioning;
namespace Memoed.Store;
[SupportedOSPlatform("windows")]
public sealed class ProjectionIndex(ProtectedStore store)
{
    public IReadOnlyList<string> Current()=>store.Projections();
}
