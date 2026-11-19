using System.Text.Json.Nodes;

public interface IMemoedJournal
{
    Task<bool> CommitAsync(long expectedRevision, string result);
    Task<bool> ClaimAsync(string effectId, long expectedRevision);
    Task RecordOutcomeAsync(string effect, string result);
    Task<string?> LoadAsync(string runId);
    Task<string?> LoadOutcomeAsync(string effectId, string kind);
}
public sealed record MemoedExecutionContext(Func<string,Task<string>> CheckInput);
public interface IMemoedPorts
{
    Task<string> AuthorityAsync();
    Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context);
}
/// <summary>Transport/outbox pump; Rust owns workflows, routing and recovery.</summary>
public enum MemoedEngine { Workflow,Collection,Source,SourceTransfer }
public sealed class MemoedRuntime(Func<string, string> core, IMemoedPorts ports,
                                 IMemoedJournal journal, Func<long>? clock = null, Action<string>? onView = null, MemoedEngine engine=MemoedEngine.Workflow,string? clockDomain=null)
{
    private readonly SemaphoreSlim serial = new(1, 1);
    private readonly Dictionary<string, CancellationTokenSource> operations = new();
    private JsonObject? current;
    private (string Id, string Event)? unrecordedCollectionStoreFailure;
    private readonly string? effectClockDomain = engine!=MemoedEngine.Workflow ? clockDomain ?? throw new ArgumentException("COLLECTION_CLOCK_DOMAIN_REQUIRED",nameof(clockDomain)) : null;
    private readonly Func<long> readClock = clock ?? (engine!=MemoedEngine.Workflow ? throw new ArgumentException("COLLECTION_MONOTONIC_CLOCK_REQUIRED",nameof(clock)) : () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    private long Now => readClock();
    private static JsonObject Object(string text) => JsonNode.Parse(text)?.AsObject() ?? throw new InvalidOperationException("INVALID_JSON");
    private static JsonNode? Clone(JsonNode? value) => value?.DeepClone();
    private JsonObject Process(JsonObject request)
    {
        if(engine!=MemoedEngine.Workflow) {
            var prefix=engine==MemoedEngine.Collection?"collection_":engine==MemoedEngine.Source?"source_":"source_transfer_";
            var operation=request["operation"]!.GetValue<string>().Replace("runtime_",prefix);
            request["operation"]=operation;request.Remove("configuration");
            if(!operation.EndsWith("_withhold_view")&&(engine==MemoedEngine.Collection||!operation.EndsWith("_begin")))request["clockDomain"]=effectClockDomain;
        }
        var response = Object(core(request.ToJsonString()));
        if (response["ok"]?.GetValue<bool>() != true)
            throw new InvalidOperationException(response["error"]?["code"]?.GetValue<string>() ?? "INVALID_CORE_RESPONSE");
        return response["result"]!.AsObject();
    }
    private async Task<JsonObject> AuthorityAsync()
    {
        try { return Object(await ports.AuthorityAsync()); }
        catch {
            if(engine==MemoedEngine.Source)return new JsonObject{["ownerId"]="",["sourceId"]="",["rowRevision"]=0,["contentRevision"]=0,["sourceEpoch"]=0,["deleted"]=true,["observedAtMs"]=Now};
            if(engine==MemoedEngine.SourceTransfer)return new JsonObject{["ownerId"]="",["scopeDigest"]="",["consentEpoch"]=0,["sourceVersions"]=new JsonArray(),["sync"]=false,["share"]=false,["cloudAi"]=false,["revoked"]=true,["observedAtMs"]=Now,["serverSequence"]=0};
            if(engine==MemoedEngine.Collection)return new JsonObject{["ownerId"]="",["scopeDigest"]="",["permissionEpoch"]=0,["targets"]=new JsonArray(),["audioAllowed"]=false,["imagesAllowed"]=false,["eventsAllowed"]=false,["observedAtMs"]=Now,["revoked"]=true};
            return new JsonObject { ["ownerId"] = "", ["scopeDigest"] = "", ["epoch"] = 0,
            ["sourceRevision"] = 0, ["cloudAi"] = false, ["sync"] = false, ["share"] = false,
            ["deleted"] = true, ["observedAtMs"] = Now, ["leaseGeneration"] = 0,
            ["serverSequence"] = 0, ["sourceVersions"] = new JsonArray() }; }
    }
    private async Task<string> AcceptAsync(JsonObject next, long expected, bool allowUnchanged = false)
    {
        if (!(allowUnchanged && next["state"]!["revision"]!.GetValue<long>() == expected) &&
            !await journal.CommitAsync(expected, next.ToJsonString())) throw new InvalidOperationException("STATE_CAS_CONFLICT");
        current = (JsonObject)next.DeepClone();
        var view=next["view"]!.ToJsonString();onView?.Invoke(view);return view;
    }
    public async Task<string> CheckInputAsync(string measurement)
    {
        await serial.WaitAsync();
        try
        {
            var state=current?["state"] ?? throw new InvalidOperationException("RUN_NOT_STARTED");
            var authority=await AuthorityAsync();var measured=JsonNode.Parse(measurement)!.AsArray();
            var admission=Process(new JsonObject { ["schemaVersion"]=1,["operation"]="runtime_input_admission",["state"]=Clone(state),
                ["expectedRevision"]=state["revision"]!.GetValue<long>(),["nowMs"]=Now,["authority"]=authority,["measurements"]=measured });
            return admission.ToJsonString();
        }
        finally { serial.Release(); }
    }
    public async Task<string?> SnapshotAsync()
    {
        await serial.WaitAsync(); try { return current?.ToJsonString(); } finally { serial.Release(); }
    }
    public async Task<string?> ViewAsync()
    {
        await serial.WaitAsync();try { return current?["view"]?.ToJsonString(); }finally { serial.Release(); }
    }
    public async Task<string> StartAsync(string spec, string configuration = "{}")
    {
        await serial.WaitAsync();
        try
        {
            if (current != null) throw new InvalidOperationException("RUN_ALREADY_STARTED");
            return await AcceptAsync(Process(new JsonObject { ["schemaVersion"] = 1, ["operation"] = "runtime_begin",
                ["spec"] = Object(spec), ["configuration"] = Object(configuration) }), 0);
        }
        finally { serial.Release(); }
    }
    public async Task<string> RestoreAsync(string runId)
    {
        await serial.WaitAsync();
        try
        {
            if (current != null) throw new InvalidOperationException("RUN_ALREADY_STARTED");
            var loaded = Object(await journal.LoadAsync(runId) ?? throw new InvalidOperationException("RUN_NOT_FOUND"));
            if (loaded["state"]?["spec"]?["runId"]?.GetValue<string>() != runId) throw new InvalidOperationException("RUN_ID_MISMATCH");
            var expected=loaded["state"]!["revision"]!.GetValue<long>();
            var authority=await AuthorityAsync();
            return await AcceptAsync(Process(new JsonObject { ["schemaVersion"]=1,["operation"]="runtime_restore",
                ["state"]=Clone(loaded["state"]),["expectedRevision"]=expected,["nowMs"]=Now,["authority"]=authority }),expected,true);
        }
        finally { serial.Release(); }
    }
    public async Task<string> RefreshAsync()
    {
        var view=await RefreshStateAsync();
        return await RunAsync() ?? view;
    }
    private async Task<string> RefreshStateAsync()
    {
        await serial.WaitAsync();
        try
        {
            var previous=current?["state"] ?? throw new InvalidOperationException("RUN_NOT_STARTED");
            var hidden=Process(new JsonObject { ["schemaVersion"]=1,["operation"]="runtime_withhold_view",["state"]=Clone(previous) });
            current!["view"]=hidden.DeepClone();onView?.Invoke(hidden.ToJsonString());
            var identity=previous["spec"]!;
            var loaded=Object(await journal.LoadAsync(identity["runId"]!.GetValue<string>()) ?? throw new InvalidOperationException("RUN_NOT_FOUND"));
            var state=loaded["state"]!;
            if(state["spec"]!["runId"]!.GetValue<string>()!=identity["runId"]!.GetValue<string>() || state["spec"]!["ownerId"]!.GetValue<string>()!=identity["ownerId"]!.GetValue<string>()) throw new InvalidOperationException("RUN_ID_MISMATCH");
            if(state["revision"]!.GetValue<long>()<previous["revision"]!.GetValue<long>()) throw new InvalidOperationException("JOURNAL_REVISION_ROLLBACK");
            var expected=state["revision"]!.GetValue<long>();var authority=await AuthorityAsync();
            var active=engine==MemoedEngine.Collection || (state["pending"]?["id"]?.GetValue<string>() is string activeId && operations.ContainsKey(activeId));
            var request=new JsonObject { ["schemaVersion"]=1,["operation"]=active ? "runtime_advance" : "runtime_restore",
                ["state"]=Clone(state),["expectedRevision"]=expected,["nowMs"]=Now,["authority"]=authority };
            if(active) request["event"]=new JsonObject { ["type"]="tick" };
            return await AcceptAsync(Process(request),expected,true);
        }
        finally { serial.Release(); }
    }
    private async Task<string> AdvanceAsync(JsonObject @event)
    {
        var state = current?["state"] ?? throw new InvalidOperationException("RUN_NOT_STARTED");
        var expected = state["revision"]!.GetValue<long>();
        var authority = await AuthorityAsync();
        return await AcceptAsync(Process(new JsonObject { ["schemaVersion"] = 1, ["operation"] = "runtime_advance",
            ["state"] = Clone(state), ["expectedRevision"] = expected, ["nowMs"] = Now,
            ["authority"] = authority, ["event"] = @event }), expected, true);
    }
    public async Task<string> SendAsync(string @event)
    {
        await serial.WaitAsync(); try { return await AdvanceAsync(Object(@event)); } finally { serial.Release(); }
    }
    public async Task<bool> StepAsync()
    {
        JsonObject effect; string id; Task<string> completion;
        await serial.WaitAsync();
        try
        {
            if(current?["recoveryEffects"] is JsonArray recovery)foreach(var reference in recovery) {
                var refId=reference!["effectId"]!.GetValue<string>();if(operations.ContainsKey(refId))continue;
                var recoveryText=await journal.LoadOutcomeAsync(refId,reference["kind"]!.GetValue<string>());if(recoveryText==null)continue;
                var recordedEvent=Object(recoveryText);
                if(reference["acceptedEventTypes"]!.AsArray().Any(t=>t!.GetValue<string>()==recordedEvent["type"]!.GetValue<string>())) {await AdvanceAsync(recordedEvent);return true;}
            }
            if (current?["state"]?["pending"] == null) return false;
            var state = current["state"]!;
            var previous = state["pending"]!;
            var previousId = previous["id"]!.GetValue<string>();
            if (operations.ContainsKey(previousId)) return false;
            var recorded = await journal.LoadOutcomeAsync(previousId, previous["kind"]!.GetValue<string>());
            if (unrecordedCollectionStoreFailure is { } failed && failed.Id == previousId)
            {
                // Prefer the durable result. If neither write committed, retry only the failure record.
                if (recorded is null)
                {
                    await journal.RecordOutcomeAsync(previous.ToJsonString(), failed.Event);
                    recorded = failed.Event;
                }
                unrecordedCollectionStoreFailure = null;
            }
            if (recorded is not null)
            {
                await AdvanceAsync(Object(recorded)); return true;
            }
            var expected = state["revision"]!.GetValue<long>();
            var authority = await AuthorityAsync();
            var prepared = Process(new JsonObject { ["schemaVersion"] = 1, ["operation"] = "runtime_prepare_effect",
                ["state"] = Clone(state), ["expectedRevision"] = expected, ["nowMs"] = Now, ["authority"] = authority });
            if (prepared["state"]!["revision"]!.GetValue<long>() != expected) await AcceptAsync(prepared, expected);
            if (prepared["effect"] is not JsonObject pending) return false;
            effect = (JsonObject)pending.DeepClone(); id = effect["id"]!.GetValue<string>();
            if (operations.ContainsKey(id) || !await journal.ClaimAsync(id,prepared["state"]!["revision"]!.GetValue<long>())) return false;
            if (effect["kind"]!.GetValue<string>() == "cancel_operation" &&
                operations.TryGetValue(effect["targetEffectId"]!.GetValue<string>(), out var target)) target.Cancel();
            var cancellation = new CancellationTokenSource(); operations[id] = cancellation;
            completion = Task.Run(() => ports.ExecuteAsync(effect.ToJsonString(), cancellation.Token, new MemoedExecutionContext(CheckInputAsync)));
        }
        finally { serial.Release(); }
        string @event;
        bool effectFailed = false;
        try { @event = await completion; }
        catch
        {
            effectFailed = true;
            @event = new JsonObject { ["type"] = "effect_failed", ["effectId"] = id, ["error"] = "unknown" }.ToJsonString();
        }
        bool outcomeRecorded = false;
        try
        {
            await journal.RecordOutcomeAsync(effect.ToJsonString(), @event);
            outcomeRecorded = true;
        }
        finally
        {
            // A Collection port can durably publish success before the ordinary journal call.
            // On failure, let the next pump read that outcome once the operation has exited.
            if (outcomeRecorded || engine == MemoedEngine.Collection)
            {
                await serial.WaitAsync();
                try
                {
                    if (!outcomeRecorded && effectFailed && engine == MemoedEngine.Collection && (string?)effect["kind"] == "store_context")
                        unrecordedCollectionStoreFailure = (id, @event);
                    operations.Remove(id, out var cancellation); cancellation?.Dispose();
                    if (outcomeRecorded && (engine!=MemoedEngine.Workflow || current?["state"]?["pending"]?["id"]?.GetValue<string>() == id || Object(@event)["type"]?.GetValue<string>() == "reservation_committed" || (Object(@event)["type"]?.GetValue<string>() == "host_completed" && current?["state"]?["interruptedHostEffectId"]?.GetValue<string>() == id))) await AdvanceAsync(Object(@event));
                }
                finally { serial.Release(); }
            }
        }
        return true;
    }
    public async Task<string?> RunAsync()
    {
        for (var i = 0; i < 64; i++) if (!await StepAsync()) return await ViewAsync();
        throw new InvalidOperationException("HOST_PUMP_LIMIT");
    }
    public async Task<string?> CancelAsync()
    {
        await SendAsync(new JsonObject { ["type"] = "cancel" }.ToJsonString());
        return await RunAsync();
    }
}
