using System.Runtime.Versioning;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed class MemoedStoreJournal(SourceJournal journal) : IMemoedJournal
{
    public Task<bool> CommitAsync(long expectedRevision,string result)=>journal.CommitAsync(expectedRevision,result);
    public Task<bool> ClaimAsync(string effectId,long expectedRevision)=>journal.ClaimAsync(effectId,expectedRevision);
    public Task RecordOutcomeAsync(string effect,string result)=>journal.RecordOutcomeAsync(effect,result);
    public Task<string?> LoadAsync(string runId)=>journal.LoadAsync(runId);
    public Task<string?> LoadOutcomeAsync(string effectId,string kind)=>journal.LoadOutcomeAsync(effectId,kind);
}
[SupportedOSPlatform("windows")]
public sealed class MemoedSourceStorePorts(ProtectedStore store,string sourceId,long generation,long missingSourceEpoch,Func<long> clock,Func<string,Task<byte[]?>> original) : IMemoedPorts
{
    public Task<string> AuthorityAsync()=>Task.FromResult(store.Authority(sourceId,missingSourceEpoch,clock()));
    public async Task<string> ExecuteAsync(string effect,CancellationToken cancellation,MemoedExecutionContext context){var e=JsonNode.Parse(effect)!;byte[]? bytes=null;if(e["kind"]!.GetValue<string>()=="stage_original"){cancellation.ThrowIfCancellationRequested();bytes=await original(e["original"]!["handle"]!.GetValue<string>());}cancellation.ThrowIfCancellationRequested();return store.Execute(effect,sourceId,generation,bytes);}
}

[SupportedOSPlatform("windows")]
public sealed class MemoedCollectionStorePorts(ProtectedStore store, string contextId, long generation,
    IMemoedPorts acquisition, Func<string, Task<byte[]?>> loadOriginal) : IMemoedPorts
{
    public Task<string> AuthorityAsync() => acquisition.AuthorityAsync();

    public Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
    {
        var command = JsonNode.Parse(effect);
        return (string?)command?["kind"] == "store_context"
            ? store.StoreContextAsync(effect, contextId, generation, MemoedCore.ProcessText, loadOriginal, cancellation)
            : acquisition.ExecuteAsync(effect, cancellation, context);
    }
}
