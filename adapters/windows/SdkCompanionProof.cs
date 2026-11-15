using System.Text.Json.Nodes;

/// Synthetic Store/authority harness for a real Windows Core + SDK companion.
/// It proves the public consumer path, not production Store authorization.
internal static class SdkCompanionProof
{
    private sealed class Journal : IMemoedJournal {
        private readonly object gate=new();private string? saved;
        private readonly HashSet<string> claims=[];
        private readonly Dictionary<(string,string),string> outcomes=[];
        public Task<string?> LoadAsync(string runId) {lock(gate)return Task.FromResult(saved);}
        public Task<bool> CommitAsync(long expected,string result) {lock(gate){
            if((saved==null?0:JsonNode.Parse(saved)!["state"]!["revision"]!.GetValue<long>())!=expected)return Task.FromResult(false);
            saved=result;return Task.FromResult(true);
        }}
        public Task<bool> ClaimAsync(string id,long revision) {lock(gate){
            var state=saved==null?null:JsonNode.Parse(saved)!["state"];
            return Task.FromResult(state?["revision"]?.GetValue<long>()==revision&&state["pending"]?["id"]?.GetValue<string>()==id&&claims.Add(id));
        }}
        public Task RecordOutcomeAsync(string effect,string result) {lock(gate){var e=JsonNode.Parse(effect)!;outcomes[(e["id"]!.GetValue<string>(),e["kind"]!.GetValue<string>())]=result;return Task.CompletedTask;}}
        public Task<string?> LoadOutcomeAsync(string id,string kind) {lock(gate)return Task.FromResult(outcomes.GetValueOrDefault((id,kind)));}
    }
    private sealed class Ports(JsonObject spec,MemoedSdkCompanion sdk) : IMemoedPorts {
        public int Measurements,Generations;
        public Task<string> AuthorityAsync() {
            var scope=spec["scope"]!;
            return Task.FromResult(new JsonObject { ["ownerId"]=spec["ownerId"]!.DeepClone(),["scopeDigest"]=scope["digest"]!.DeepClone(),
                ["epoch"]=scope["epoch"]!.DeepClone(),["sourceRevision"]=scope["sourceRevision"]!.DeepClone(),["cloudAi"]=scope["cloudAi"]!.DeepClone(),
                ["sync"]=scope["sync"]!.DeepClone(),["share"]=scope["share"]!.DeepClone(),["deleted"]=false,["observedAtMs"]=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["leaseGeneration"]=spec["lease"]!["generation"]!.DeepClone(),["serverSequence"]=scope["serverSequence"]!.DeepClone(),["sourceVersions"]=scope["sourceVersions"]!.DeepClone() }.ToJsonString());
        }
        public async Task<string> ExecuteAsync(string effect,CancellationToken cancellation,MemoedExecutionContext context) {
            var e=JsonNode.Parse(effect)!.AsObject();var id=e["id"]!.GetValue<string>();var kind=e["kind"]!.GetValue<string>();
            if(kind=="measure_input"||kind=="invoke_sdk") {
                if(kind=="measure_input")Measurements++;else Generations++;
                return await sdk.ExecuteAsync(effect,cancellation);
            }
            var result=new JsonObject { ["effectId"]=id };
            switch(kind) {
                case "refresh_authority":result["type"]="authority_refreshed";break;
                case "reserve_attempts":result["type"]="reservation_committed";result["receiptId"]="synthetic-reservation-"+Guid.NewGuid().ToString("N");break;
                case "read_tool":result["type"]="host_completed";result["success"]=true;result["receiptId"]="synthetic-read";
                    var allowed=e["command"]!["sources"]!.AsArray();
                    result["records"]=new JsonArray(spec["records"]!.AsArray().Where(r=>allowed.Any(s=>s!["originalId"]!.GetValue<string>()==r!["original"]!["id"]!.GetValue<string>()&&s["revision"]!.GetValue<long>()==r["revision"]!.GetValue<long>())).Select(r=>r!.DeepClone()).ToArray());break;
                case "commit_artifact":result["type"]="host_completed";result["success"]=true;result["receiptId"]="synthetic-commit";result["records"]=new JsonArray();break;
                case "cancel_operation":case "release_reservation":result["type"]="cleanup_finished";result["success"]=true;break;
                default:throw new InvalidOperationException("UNSUPPORTED_PROOF_EFFECT");
            }
            return result.ToJsonString();
        }
    }
    public static async Task RunAsync(string path) {
        var input=JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        await using var sdk=await MemoedSdkCompanion.ConnectAsync(Console.In,Console.Out);
        var spec=input["spec"]!.AsObject();var ports=new Ports(spec,sdk);
        var runtime=new MemoedRuntime(value=>System.Text.Encoding.UTF8.GetString(MemoedCore.Process(System.Text.Encoding.UTF8.GetBytes(value))),ports,new Journal(),()=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        await runtime.StartAsync(spec.ToJsonString(),input["configuration"]?.ToJsonString() ?? "{}");
        await runtime.RunAsync();
        await Console.Out.WriteLineAsync(new JsonObject { ["type"]="proof_result",["measurements"]=ports.Measurements,["generations"]=ports.Generations,
            ["result"]=JsonNode.Parse((await runtime.SnapshotAsync())!),["authorityAndStore"]="synthetic" }.ToJsonString());
        await Console.Out.FlushAsync();
    }
}
