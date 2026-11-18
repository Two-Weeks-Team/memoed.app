using System.Text.Json.Nodes;

namespace Memoed.Store;

// Pure input validation; it does not open a Store or use Windows services.
internal static class AuthorityInput
{
    internal static long RowRevision(JsonObject tombstone)
    {
        if(!tombstone.TryGetPropertyValue("rowRevision",out var provided))return 1;
        if(provided is not JsonValue value||!value.TryGetValue<long>(out var revision)||revision is <1 or >9_007_199_254_740_991)throw new InvalidOperationException("INVALID_REVISION");
        return revision;
    }
}
