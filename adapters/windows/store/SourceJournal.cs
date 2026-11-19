using System.Runtime.Versioning;
using System.Text.Json.Nodes;
namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed class SourceJournal(ProtectedStore store,string runId,string sourceId,long generation)
{
    private readonly bool collection;

    internal SourceJournal(ProtectedStore store, string contextId, long generation) : this(store, contextId, contextId, generation)
    {
        collection = true;
    }

    internal static bool TombstoneJournal(JsonObject result,string sourceId)
    {
        bool Source(JsonObject? s)=>s is not null&&s["id"]?.GetValue<string>()==sourceId&&ProtectedStore.Removed(s)&&new[]{"original","content","correction","sourceDeclaredAt"}.All(k=>s[k] is null);
        bool Effect(JsonNode? node){if(node is null)return true;var e=node.AsObject();return e["kind"]?.GetValue<string>() switch {
            "query_receipt"=>true,
            "commit_source"=>Source(e["source"]?.AsObject())&&Source(ProtectedStore.Object(e["sourceJson"]!.GetValue<string>()))&&e["outbox"]?["projection"]?["searchKey"]?.GetValue<string>()==""&&e["outbox"]?["projection"]?["indexable"]?.GetValue<bool>()==false,
            "apply_index"=>e["sourceId"]?.GetValue<string>()==sourceId&&e["removeOriginal"]?.GetValue<bool>()==true&&e["projection"]?["searchKey"]?.GetValue<string>()==""&&e["projection"]?["indexable"]?.GetValue<bool>()==false,
            _=>false};}
        var s=result["state"]?.AsObject();if(s is null||!Source(s["source"]?.AsObject()))return false;
        return new[]{s["pending"],s["uncertain"],s["retry"],result["effect"]}.All(Effect)&&(s["outbox"]?.AsArray()??[]).All(x=>Effect(x?["effect"]))&&(result["effects"]?.AsArray()??[]).All(Effect);
    }
    internal static IEnumerable<JsonObject> Effects(JsonObject result){var s=result["state"]!.AsObject();return new[]{s["pending"],s["uncertain"],s["retry"],result["effect"]}.Concat((result["effects"]?.AsArray()??[]).AsEnumerable()).Concat((s["outbox"]?.AsArray()??[]).Select(x=>x?["effect"])).Where(x=>x is not null).Select(x=>x!.AsObject());}
    internal static JsonObject? DeletionReceipt(JsonObject e){var id="r:"+ProtectedStore.Hash(System.Text.Encoding.UTF8.GetBytes(e["idempotencyKey"]!.GetValue<string>()));return e["kind"]!.GetValue<string>() switch {
        "commit_source"=>new(){["kind"]="source_committed",["sourceSha256"]=e["sourceSha256"]!.DeepClone(),["outboxSha256"]=e["outboxSha256"]!.DeepClone(),["version"]=e["outbox"]!["version"]!.DeepClone(),["receiptId"]=id},
        "apply_index"=>new(){["kind"]="index_applied",["projectionSha256"]=e["projectionSha256"]!.DeepClone(),["version"]=e["version"]!.DeepClone(),["receiptId"]=id,["purgedScopes"]=e["purgeScopes"]!.DeepClone()},_=>null};}
    internal static bool ControlOutcome(JsonObject record,Dictionary<string,JsonObject> effects,Dictionary<string,JsonObject> receipts){
        var e=record["effect"]?.AsObject();var ev=record["event"]?.AsObject();if(e is null||ev is null)return false;var id=e["id"]!.GetValue<string>();if(!effects.TryGetValue(id,out var expected)||!ProtectedStore.Same(expected,e)||ev["effectId"]?.GetValue<string>()!=id)return false;
        bool query=e["kind"]!.GetValue<string>()=="query_receipt";if(query&&ProtectedStore.Same(ev,new JsonObject{["type"]="receipt_absent",["effectId"]=id}))return true;
        if(!receipts.TryGetValue(e[query?"targetKey":"idempotencyKey"]!.GetValue<string>(),out var receipt))return false;
        return ProtectedStore.Same(ev,new JsonObject{["type"]=query?"receipt_found":"receipt",["effectId"]=id,["receipt"]=receipt.DeepClone()});
    }
    private object? Operate(string operation, JsonObject input) => store.JournalOperation(operation,runId,sourceId,generation,input,collection);
    public Task<bool> CommitAsync(long expectedRevision,string result)=>Task.FromResult((bool)Operate("commit",new(){["expected"]=expectedRevision,["result"]=JsonNode.Parse(result)})!);
    public Task<bool> ClaimAsync(string effectId,long expectedRevision)=>Task.FromResult((bool)Operate("claim",new(){["effectId"]=effectId,["expected"]=expectedRevision})!);
    public Task RecordOutcomeAsync(string effect,string result){Operate("recordOutcome",new(){["effect"]=JsonNode.Parse(effect),["event"]=JsonNode.Parse(result)});return Task.CompletedTask;}
    public Task<string?> LoadAsync(string id){ProtectedStore.Require(id==runId,"FOREIGN_RUN");return Task.FromResult(Operate("load",[]) as string);}
    public Task<string?> LoadOutcomeAsync(string effectId,string kind)=>Task.FromResult(Operate("loadOutcome",new(){["effectId"]=effectId,["kind"]=kind}) as string);
}
