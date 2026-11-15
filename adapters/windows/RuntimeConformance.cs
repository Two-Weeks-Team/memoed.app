using System.Text;
using System.Text.Json.Nodes;

internal static class RuntimeConformance
{
    private sealed class Journal : IMemoedJournal
    {
        private readonly object gate = new();
        private string? saved;
        private readonly HashSet<string> claims = [];
        private readonly Dictionary<(string,string),string> completed = new();
        public int Outcomes;
        public bool CrashOnCompletion;
        public Task<bool> CommitAsync(long expected, string result)
        {
            lock (gate)
            {
                var revision = saved == null ? 0 : JsonNode.Parse(saved)!["state"]!["revision"]!.GetValue<long>();
                if (revision != expected || JsonNode.Parse(result)!["state"]!["revision"]!.GetValue<long>() != expected + 1) return Task.FromResult(false);
                if (CrashOnCompletion && JsonNode.Parse(result)!["state"]!["ledger"]!["committed"]!.GetValue<int>() == 1)
                { CrashOnCompletion = false; throw new InvalidOperationException("SIMULATED_PROCESS_EXIT"); }
                saved = result; return Task.FromResult(true);
            }
        }
        public Task<bool> ClaimAsync(string id, long expected) { lock (gate) {
            var state=saved==null?null:JsonNode.Parse(saved)!["state"];
            return Task.FromResult(state?["revision"]?.GetValue<long>()==expected && state["pending"]?["id"]?.GetValue<string>()==id && claims.Add(id));
        } }
        public Task RecordOutcomeAsync(string effect, string result) {
            var e = JsonNode.Parse(effect)!;
            lock (gate) { completed[(e["id"]!.GetValue<string>(),e["kind"]!.GetValue<string>())] = result; Outcomes++; }
            return Task.CompletedTask;
        }
        public Task<string?> LoadOutcomeAsync(string id, string kind) { lock (gate) return Task.FromResult(completed.GetValueOrDefault((id,kind))); }
        public Task<string?> LoadAsync(string id) { lock (gate) return Task.FromResult(saved); }
    }
    private sealed class CollectionPorts(JsonNode fixture):IMemoedPorts {
        public int Commands;
        public Task<string> AuthorityAsync()=>Task.FromResult(fixture["authority"]!.ToJsonString());
        public Task<string> ExecuteAsync(string effect,CancellationToken cancellation,MemoedExecutionContext context) {
            var e=JsonNode.Parse(effect)!;var kind=e["kind"]!.GetValue<string>();Commands++;
            Check(new[]{"start_acquisition","capture_frame","stop_acquisition","store_context"}.Contains(kind));
            if(kind=="store_context") {
                var text=e["manifestJson"]!.GetValue<string>();
                var hash=Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(text)));
                Check(hash==e["manifestSha256"]!.GetValue<string>() && JsonNode.DeepEquals(JsonNode.Parse(text),e["manifest"]));
            }
            var result=new JsonObject{["effectId"]=e["id"]!.DeepClone()};
            if(kind=="capture_frame") {result["type"]="frame_received";result["asset"]=fixture["frameAsset"]!.DeepClone();}
            else {result["type"]="command_completed";result["success"]=true;result["receiptId"]="synthetic-os-or-store-receipt";}
            return Task.FromResult(result.ToJsonString());
        }
    }
    private sealed class Ports(bool lostAck = false, bool holdSdk = false, int? inputTokens = null, Task? sdkGate = null) : IMemoedPorts
    {
        public int Calls;
        public int Epoch = 1;
        public long ObservedAt = 1100;
        public readonly TaskCompletionSource Entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task<string> AuthorityAsync() => Task.FromResult(new JsonObject {
            ["ownerId"] = "synthetic-owner", ["scopeDigest"] = "synthetic-scope-1", ["epoch"] = Epoch,
            ["sourceRevision"] = 1, ["cloudAi"] = true, ["sync"] = false, ["share"] = false,
            ["deleted"] = false, ["observedAtMs"] = ObservedAt, ["leaseGeneration"] = 1,
            ["serverSequence"] = 1, ["sourceVersions"] = new JsonArray()
        }.ToJsonString());
        public async Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
        {
            var e = JsonNode.Parse(effect)!; var id = e["id"]!.GetValue<string>();
            var result = new JsonObject { ["effectId"] = id };
            switch (e["kind"]!.GetValue<string>())
            {
                case "refresh_authority": result["type"] = "authority_refreshed"; break;
                case "reserve_attempts":
                    if (lostAck) throw new InvalidOperationException("ACK_LOST");
                    result["type"] = "reservation_committed"; result["receiptId"] = "synthetic-" + id; break;
                case "measure_input":
                    var measuredRequest = e["request"]!;var profile=measuredRequest["modelProfile"]!;
                    var measurement=new JsonObject { ["method"]="firebase_cloud_count_tokens",["sdkVersion"]=measuredRequest["sdkVersion"]!.DeepClone(),
                        ["modelId"]=profile["cloudModel"]!.DeepClone(),["modelConfigDigest"]=profile["configDigest"]!.DeepClone(),
                        ["payloadSha256"]=measuredRequest["payload"]!["sha256"]!.DeepClone(),["mediaSha256"]=null,["totalTokens"]=inputTokens ?? 1,
                        ["startedAtMs"]=ObservedAt,["finishedAtMs"]=ObservedAt,["completeEnvelope"]=true,["responseSha256"]=new string('a',64) };
                    result["type"]="input_measured";result["measurements"]=new JsonArray(measurement);break;
                case "invoke_sdk":
                    var request = e["request"]!;
                    Interlocked.Increment(ref Calls); Entered.TrySetResult();
                    if (holdSdk) await Task.Delay(Timeout.Infinite, cancellation);
                    if (sdkGate != null) await sdkGate.WaitAsync(cancellation);
                    var output = e["task"]!.GetValue<string>() == "plan"
                        ? new JsonObject { ["type"] = "plan", ["steps"] = new JsonArray() }
                        : new JsonObject { ["type"] = "explain", ["claim"] = new JsonObject { ["placeId"] = null, ["visited"] = false, ["sources"] = new JsonArray() } };
                    result["type"] = "sdk_completed"; result["request"] = request.DeepClone(); result["provenance"] = "in_cloud";
                    result["observedLocal"] = 0; result["observedCloud"] = 1; result["verifiedUnused"] = 0;
                    result["finishReason"] = "stop"; result["output"] = output;
                    result["observation"] = new JsonObject { ["sdkVersion"] = "13.3.0", ["modelId"] = "gemini-3.5-flash-lite",
                        ["startedAtMs"] = request["dispatchedAtMs"]!.DeepClone(), ["finishedAtMs"] = ObservedAt, ["traceId"] = id, ["usage"] = null };
                    break;
                case "commit_artifact": result["type"] = "host_completed"; result["success"] = true; result["receiptId"] = "synthetic-commit"; result["records"] = new JsonArray(); break;
                case "cancel_operation": case "release_reservation": result["type"] = "cleanup_finished"; result["success"] = true; break;
                default: throw new InvalidOperationException("UNEXPECTED_EFFECT");
            }
            return result.ToJsonString();
        }
    }
    private sealed class SourcePorts(JsonObject source,JsonObject? transferAuthority=null) : IMemoedPorts
    {
        private JsonObject? persisted;
        public int Commands;
        public Task<string> AuthorityAsync() => Task.FromResult((transferAuthority??new JsonObject {
            ["ownerId"]=source["ownerId"]!.DeepClone(),["sourceId"]=source["id"]!.DeepClone(),["rowRevision"]=persisted?["rowRevision"]?.DeepClone()??JsonValue.Create(0),["contentRevision"]=persisted?["contentRevision"]?.DeepClone()??JsonValue.Create(0),["sourceEpoch"]=persisted?["sourceEpoch"]?.DeepClone()??source["sourceEpoch"]!.DeepClone(),["deleted"]=false,["observedAtMs"]=20
        }).ToJsonString());
        public Task<string> ExecuteAsync(string value,CancellationToken cancellationToken,MemoedExecutionContext context)
        {
            var e=JsonNode.Parse(value)!;Commands++;var kind=e["kind"]!.GetValue<string>();
            if(kind=="dispatch_transfer")return Task.FromResult(new JsonObject{["type"]="handoff_accepted",["effectId"]=e["id"]!.DeepClone(),["payloadSha256"]=e["payloadSha256"]!.DeepClone(),["receiptId"]="synthetic-handoff"}.ToJsonString());
            JsonObject receipt;
            if(kind=="stage_original") {var o=e["original"]!;receipt=new JsonObject{["kind"]="original_staged",["sha256"]=o["sha256"]!.DeepClone(),["bytes"]=o["bytes"]!.DeepClone(),["handle"]=o["handle"]!.DeepClone(),["receiptId"]="synthetic-original"};}
            else if(kind=="commit_source") {persisted=(JsonObject)e["source"]!.DeepClone();receipt=new JsonObject{["kind"]="source_committed",["sourceSha256"]=e["sourceSha256"]!.DeepClone(),["outboxSha256"]=e["outboxSha256"]!.DeepClone(),["version"]=e["outbox"]!["version"]!.DeepClone(),["receiptId"]="synthetic-tx"};}
            else if(kind=="apply_index")receipt=new JsonObject{["kind"]="index_applied",["projectionSha256"]=e["projectionSha256"]!.DeepClone(),["version"]=e["version"]!.DeepClone(),["purgedScopes"]=e["purgeScopes"]!.DeepClone(),["receiptId"]="synthetic-index"};
            else throw new Exception("UNEXPECTED_SOURCE_IO");
            return Task.FromResult(new JsonObject{["type"]="receipt",["effectId"]=e["id"]!.DeepClone(),["receipt"]=receipt}.ToJsonString());
        }
    }
    private static async Task SourceProtocolAsync(string fixturePath,Func<string,string> core)
    {
        var source=(JsonObject)JsonNode.Parse(File.ReadAllText(Path.Combine(Path.GetDirectoryName(fixturePath)!,"source-flow.json")))!["source"]!;
        var ports=new SourcePorts(source);var writer=new MemoedRuntime(core,ports,new Journal(),()=>20,engine:MemoedEngine.Source,clockDomain:"source-clock");
        await writer.StartAsync(new JsonObject{["runId"]="csharp-source",["clockDomain"]="source-clock",["startedAtMs"]=10,["stopAtMs"]=1000,["mutation"]=new JsonObject{["type"]="ingest",["source"]=source.DeepClone()}}.ToJsonString());
        var saved=JsonNode.Parse((await writer.RunAsync())!)!;Check(saved["saved"]!.GetValue<bool>()&&saved["indexed"]!.GetValue<bool>());Check(ports.Commands==3);
        var version=new JsonObject{["rowRevision"]=1,["contentRevision"]=1,["sourceEpoch"]=3};var reference=new JsonObject{["sourceId"]=source["id"]!.DeepClone(),["version"]=version.DeepClone()};
        var intent=new JsonObject{["ownerId"]=source["ownerId"]!.DeepClone(),["purpose"]="share",["selections"]=new JsonArray(new JsonObject{["sourceId"]=source["id"]!.DeepClone(),["version"]=version.DeepClone(),["excerpt"]=null,["includeOriginal"]=false}),["collections"]=new JsonArray(new JsonObject{["id"]="c1",["body"]="선택한 공유본",["sources"]=new JsonArray(reference.DeepClone())})};
        var preview=JsonNode.Parse(core(new JsonObject{["schemaVersion"]=1,["operation"]="source_transfer_preview",["intent"]=intent.DeepClone(),["sources"]=new JsonArray(source.DeepClone())}.ToJsonString()))!["result"]!;
        var authority=new JsonObject{["ownerId"]=source["ownerId"]!.DeepClone(),["scopeDigest"]=preview["payloadSha256"]!.DeepClone(),["consentEpoch"]=1,["sourceVersions"]=preview["payload"]!["sources"]!.DeepClone(),["sync"]=false,["share"]=true,["cloudAi"]=false,["revoked"]=false,["observedAtMs"]=20,["serverSequence"]=0};
        var share=new MemoedRuntime(core,new SourcePorts(source,authority),new Journal(),()=>20,engine:MemoedEngine.SourceTransfer,clockDomain:"source-clock");
        await share.StartAsync(new JsonObject{["runId"]="csharp-share",["clockDomain"]="source-clock",["startedAtMs"]=10,["stopAtMs"]=1000,["consentEpoch"]=1,["intent"]=intent.DeepClone(),["sources"]=new JsonArray(source.DeepClone()),["reviewedSha256"]=preview["payloadSha256"]!.DeepClone()}.ToJsonString());
        var view=JsonNode.Parse((await share.RunAsync())!)!;Check(view["phase"]!.GetValue<string>()=="handed_off"&&!view["delivered"]!.GetValue<bool>());
        Console.WriteLine("C# actual host library Source/transfer shared pump PASS; synthetic I/O, no OS/Firebase certification");
    }
    private static void Check(bool value) { if (!value) throw new Exception("Runtime conformance assertion failed"); }
    public static async Task RunAsync(string fixturePath)
    {
        var fixture = JsonNode.Parse(File.ReadAllText(fixturePath))!;
        var spec = fixture["spec"]!.ToJsonString(); var config = fixture["configuration"]!.ToJsonString();
        static string Core(string value) => Encoding.UTF8.GetString(MemoedCore.Process(Encoding.UTF8.GetBytes(value)));
        foreach (var lost in new[] { false, true })
        {
            var ports = new Ports(lost); var journal = new Journal();
            var runtime = new MemoedRuntime(Core, ports, journal, () => 1100);
            await runtime.StartAsync(spec, config);
            await runtime.SendAsync("{\"type\":\"tick\"}");
            Check(JsonNode.Parse((await runtime.SnapshotAsync())!)!["state"]!["revision"]!.GetValue<long>() == 1 && ports.Calls == 0);
            var view = JsonNode.Parse((await runtime.RunAsync())!)!;
            var state = JsonNode.Parse((await runtime.SnapshotAsync())!)!["state"]!;
            Check(view["status"]!.GetValue<string>() == state["status"]!.GetValue<string>());
            if (lost)
            {
                Check(state["reason"]!.GetValue<string>() == "host_reservation_unknown");
                Check(state["ledger"]!["unknown"]!.GetValue<int>() == 1); Check(ports.Calls == 0);
            }
            else
            {
                Check(state["status"]!.GetValue<string>() == "completed"); Check(ports.Calls == 2); Check(journal.Outcomes == 9);
                var restored = new MemoedRuntime(Core, ports, journal, () => 1100);
                await restored.RestoreAsync("synthetic-goal-1"); await restored.RunAsync(); Check(ports.Calls == 2);
                ports.ObservedAt = 100000;
                var fresh = new MemoedRuntime(Core, ports, journal, () => 100000);
                var freshView = JsonNode.Parse(await fresh.RestoreAsync("synthetic-goal-1"))!;
                Check(freshView["status"]!.GetValue<string>() == "completed"); Check(freshView["verifiedAtMs"]!.GetValue<long>() == 100000);
                ports.Epoch = 2;
                var hidden = JsonNode.Parse((await fresh.RefreshAsync())!)!;
                Check(hidden["status"]!.GetValue<string>() == "invalidated"); Check(hidden["artifact"] == null); Check(ports.Calls == 2);

            }
        }
        foreach(var tokens in new[] { 1,99999 }) {
            var ports=new Ports(inputTokens:tokens);var journal=new Journal();
            var runtime=new MemoedRuntime(Core,ports,journal,()=>1100);await runtime.StartAsync(spec,config);
            var view=JsonNode.Parse((await runtime.RunAsync())!)!;
            Check(view["status"]!.GetValue<string>()==(tokens==1?"completed":"failed"));
            Check(ports.Calls==(tokens==1?2:0));Check(journal.Outcomes==(tokens==1?9:2));
        }
        {
            var ports = new Ports(); var journal = new Journal();
            var runtime = new MemoedRuntime(Core, ports, journal, () => 1100);
            await runtime.StartAsync(spec, config); await runtime.StepAsync(); await runtime.StepAsync(); await runtime.StepAsync(); journal.CrashOnCompletion = true;
            try { await runtime.StepAsync(); throw new InvalidOperationException("CRASH_NOT_INJECTED"); }
            catch (InvalidOperationException e) when (e.Message == "SIMULATED_PROCESS_EXIT") { }
            var recovered = new MemoedRuntime(Core, ports, journal, () => 1100);
            await recovered.RestoreAsync("synthetic-goal-1");
            Check(JsonNode.Parse((await recovered.RunAsync())!)!["status"]!.GetValue<string>() == "completed");
            Check(ports.Calls == 2); Check(journal.Outcomes == 9);
        }
        foreach(var refresh in new[] { false,true }) {
            long now=1100;var gate=new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var ports=new Ports(sdkGate:gate.Task);var journal=new Journal();
            var runtime=new MemoedRuntime(Core,ports,journal,()=>Interlocked.Read(ref now));
            await runtime.StartAsync(spec,config);var reentryRun=runtime.RunAsync();
            await ports.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));Interlocked.Exchange(ref now,32000);ports.ObservedAt=32000;
            if(refresh) await runtime.RefreshAsync();else await runtime.RunAsync();
            Check(JsonNode.Parse((await runtime.SnapshotAsync())!)!["state"]!["status"]!.GetValue<string>()=="in_flight");
            gate.SetResult();await reentryRun.WaitAsync(TimeSpan.FromSeconds(5));
            Check(JsonNode.Parse((await runtime.ViewAsync())!)!["status"]!.GetValue<string>()=="completed");Check(ports.Calls==2);
        }
        var expiredPorts = new Ports(); var expiredJournal = new Journal();
        var original = new MemoedRuntime(Core, expiredPorts, expiredJournal, () => 1100);
        await original.StartAsync(spec, config); await original.StepAsync(); await original.StepAsync(); await original.StepAsync();
        var expired = new MemoedRuntime(Core, expiredPorts, expiredJournal, () => 47000);
        await expired.RestoreAsync("synthetic-goal-1");
        Check(JsonNode.Parse((await expired.RunAsync())!)!["status"]!.GetValue<string>() == "expired"); Check(expiredPorts.Calls == 0);
        var blockedPorts = new Ports(holdSdk: true); var cancelJournal = new Journal();
        var cancelling = new MemoedRuntime(Core, blockedPorts, cancelJournal, () => 1100);
        await cancelling.StartAsync(spec, config); var running = cancelling.RunAsync();
        await blockedPorts.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5)); await cancelling.CancelAsync(); await running;
        var cancelled = JsonNode.Parse((await cancelling.SnapshotAsync())!)!["state"]!;
        Check(cancelled["status"]!.GetValue<string>() == "cancelled"); Check(cancelled["ledger"]!["unknown"]!.GetValue<int>() == 1); Check(blockedPorts.Calls == 1);
        {
            var f=JsonNode.Parse(File.ReadAllText(Path.Combine(Path.GetDirectoryName(fixturePath)!,"collection.json")))!;
            var journal=new Journal();var ports=new CollectionPorts(f);
            bool clockRejected=false;try{_=new MemoedRuntime(Core,ports,new Journal(),engine:MemoedEngine.Collection,clockDomain:"host-monotonic");}catch(ArgumentException){clockRejected=true;}Check(clockRejected);
            var r=new MemoedRuntime(Core,ports,journal,()=>2300,engine:MemoedEngine.Collection,clockDomain:"host-monotonic");
            await r.StartAsync(f["spec"]!.ToJsonString());await r.RunAsync();Check(ports.Commands==0);
            await r.SendAsync("{\"type\":\"tick\"}");await r.RunAsync();
            await r.SendAsync("{\"type\":\"request_frame\",\"targetId\":\"synthetic-window\"}");await r.RunAsync();
            await r.SendAsync("{\"type\":\"release\"}");var view=JsonNode.Parse((await r.RunAsync())!)!;
            Check(view["phase"]!.GetValue<string>()=="saved" && view["imageCount"]!.GetValue<int>()==1);
            var restored=new MemoedRuntime(Core,ports,journal,()=>3000,engine:MemoedEngine.Collection,clockDomain:"host-monotonic");
            await restored.RestoreAsync("synthetic-collection");await restored.RunAsync();Check(ports.Commands==4);
            Console.WriteLine($"C# shared collection pump + actual host library on {(OperatingSystem.IsWindows() ? "Windows" : "non-Windows")}: no early OS, frame, release/drain/Store ACK, saved restore/no replay PASS; synthetic OS/Store, SDK0");
        }
        await SourceProtocolAsync(fixturePath,Core);
        Console.WriteLine("C# async pump + actual native library: full task, ACK loss, restore/no replay, recorded outcome crash recovery, expired/no dispatch, cancel/UNKNOWN PASS (synthetic ports; Chrome SDK fixture profile)");
    }
}
