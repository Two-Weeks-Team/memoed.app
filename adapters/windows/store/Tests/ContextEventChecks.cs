using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

internal static partial class ContextStoreChecks
{
    private const string EventOwner = "owner-synthetic", EventClock = "fixture-context-clock", RawEventClock = "fixture-input-clock";
    private const string EventTarget = "fixture-window", EventCoordinates = "fixture-window-px";
    private const string EventAuthority = """{"schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]}""";

    private sealed class EventAcquisition : IMemoedPorts
    {
        internal long Now = 1000;
        internal int Commands;

        public Task<string> AuthorityAsync() => Task.FromResult(new JsonObject
        {
            ["ownerId"] = EventOwner, ["scopeDigest"] = "fixture-input-only", ["permissionEpoch"] = 9,
            ["targets"] = new JsonArray(EventTarget), ["audioAllowed"] = false, ["imagesAllowed"] = false,
            ["eventsAllowed"] = true, ["observedAtMs"] = Now, ["revoked"] = false
        }.ToJsonString());

        public Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
        {
            var command = ProtectedStore.Object(effect);
            var kind = (string?)command["kind"];
            Check(kind is "start_acquisition" or "stop_acquisition", "event-only Collection requested a media command");
            Commands++;
            return Task.FromResult(new JsonObject
            {
                ["type"] = "command_completed", ["effectId"] = command["id"]!.DeepClone(), ["success"] = true,
                ["receiptId"] = "fixture-" + kind
            }.ToJsonString());
        }
    }

    private static async Task<(JsonObject Original, byte[] Raw, JsonObject Manifest)> CaptureEvent(ProtectedStore store, string id)
    {
        var acquisition = new EventAcquisition();
        var ports = new MemoedCollectionStorePorts(store, id, store.Generation, acquisition,
            _ => throw new InvalidOperationException("event-only Collection requested media bytes"));
        var runtime = new MemoedRuntime(MemoedCore.ProcessText, ports,
            new MemoedStoreJournal(store.CollectionJournal(id, store.Generation)), () => acquisition.Now,
            engine: MemoedEngine.Collection, clockDomain: EventClock);
        await runtime.StartAsync(new JsonObject
        {
            ["runId"] = id, ["ownerId"] = EventOwner, ["clockDomain"] = EventClock, ["pressedAtMs"] = 1000,
            ["stopAtMs"] = 10000, ["scopeDigest"] = "fixture-input-only", ["permissionEpoch"] = 9,
            ["targets"] = new JsonArray(EventTarget), ["audioAllowed"] = false, ["imagesAllowed"] = false, ["eventsAllowed"] = true
        }.ToJsonString());
        acquisition.Now = 2000;
        await runtime.SendAsync("""{"type":"tick"}""");
        await runtime.RunAsync();
        foreach (var (action, observed, lower, upper, x, y, ticks) in new[]
        {
            ("down", 2150, 2144, 2149, -12, 34, "9890000123"), ("move", 2180, 2170, 2179, -11, 35, "9920000123"),
            ("up", 2200, 2196, 2199, -10, 35, "9940000123")
        })
        {
            acquisition.Now = observed;
            await runtime.SendAsync(new JsonObject
            {
                ["type"] = "input_observed", ["input"] = new JsonObject
                {
                    ["eventId"] = "fixture-" + action, ["gestureId"] = "fixture-gesture", ["action"] = action,
                    ["routing"] = "pass_through", ["targetId"] = EventTarget, ["x"] = x, ["y"] = y, ["coordinateSpace"] = EventCoordinates,
                    ["timing"] = new JsonObject
                    {
                        ["rawClockDomain"] = RawEventClock, ["rawTicks"] = ticks, ["rawUnit"] = "ns",
                        ["mappingId"] = "fixture-input-map", ["mappedClockDomain"] = EventClock,
                        ["verified"] = true, ["lowerMs"] = lower, ["upperMs"] = upper
                    }
                }
            }.ToJsonString());
        }
        acquisition.Now = 3000;
        await runtime.SendAsync("""{"type":"release"}""");
        var view = ProtectedStore.Object((await runtime.RunAsync())!);
        Check((bool?)view["saved"] == true && acquisition.Commands == 2, "event-only Collection did not save");
        var original = ProtectedStore.Object(store.ContextOriginal(id)!);
        var raw = store.StagedOriginal((string)original["handle"]!)!;
        var manifest = ProtectedStore.Object(Encoding.UTF8.GetString(raw));
        Check(manifest["events"]!.AsArray().Count == 2 && manifest["audio"]!.AsArray().Count == 0 && manifest["images"]!.AsArray().Count == 0 &&
            manifest["admissions"]!["event:fixture-move"] is null && ProtectedStore.Hash(raw) == (string?)original["sha256"],
            "event-only protected manifest changed");
        return (original, raw, manifest);
    }

    private static JsonObject EventSelection() => new()
    {
        ["eventId"] = "fixture-down", ["targetId"] = EventTarget, ["coordinateSpace"] = EventCoordinates,
        ["rawClockDomain"] = RawEventClock, ["clockDomain"] = EventClock, ["startMs"] = 144, ["endMs"] = 149
    };

    private static JsonObject EventSource(JsonObject template, string id, JsonObject original, JsonObject selection, string body = "입력 이벤트")
    {
        var source = template.DeepClone().AsObject();
        source["id"] = id;
        source["ownerId"] = EventOwner;
        source["kind"] = "capture";
        source["origin"] = "own_capture";
        source["original"] = original.DeepClone();
        var content = source["content"]!.AsObject();
        content["method"] = "observed_input";
        content["methodVersion"] = "fixture-input-v1";
        content["body"] = body;
        content["originalSha256"] = original["sha256"]!.DeepClone();
        content["anchor"] = new JsonObject { ["kind"] = "context_event", ["selection"] = selection };
        return source;
    }

    private static (string Access, string Card) FindEvent(ProtectedStore store, string id, string query = "이벤트")
    {
        var search = ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = EventOwner, ["query"] = query, ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));
        Check((bool?)search["ok"] == true && (string?)search["result"]?["status"] == "matches", "protected event search did not match");
        return (search["originalAccess"]!.ToJsonString(), search["result"]!["cards"]!.AsArray().Single()!.ToJsonString());
    }

    private static async Task RunContextEvent(JsonObject vectorSource)
    {
        const string id = "fixture-event-exact";
        var directory = Path.Combine(Path.GetTempPath(), "memoed-windows-context-event-" + Guid.NewGuid());
        try
        {
            (JsonObject Original, byte[] Raw, JsonObject Manifest) captured;
            using (var store = new ProtectedStore(directory, EventOwner))
            {
                store.Recover(EventAuthority);
                captured = await CaptureEvent(store, id);
                await MutateSource(store, EventSource(vectorSource, id, captured.Original, EventSelection()), "ingest", EventClock);
            }
            using var reopened = new ProtectedStore(directory, EventOwner);
            reopened.Recover(EventAuthority);
            var hit = FindEvent(reopened, id);
            var request = new JsonObject
            {
                ["schemaVersion"] = 1, ["operation"] = "source_original_resolve", ["ownerId"] = EventOwner,
                ["expectedGeneration"] = reopened.Generation, ["currentGeneration"] = reopened.Generation,
                ["source"] = ProtectedStore.Object(reopened.Source(id)!), ["card"] = ProtectedStore.Object(hit.Card)
            }.ToJsonString();
            var core = ProtectedStore.Object(MemoedCore.ProcessOriginal(request, captured.Raw))["result"]!;
            var eventTarget = core["target"];
            Check((string?)core["status"] == "local" && (string?)eventTarget?["kind"] == "context_event" &&
                (string?)eventTarget?["event"]?["eventId"] == "fixture-down" && (int?)eventTarget?["startMs"] == 144 &&
                (int?)eventTarget?["endMs"] == 149, "actual Core did not select the admitted input event");
            var opened = ProtectedStore.Object(reopened.OpenTextOriginal(hit.Access, hit.Card))["result"]!;
            Console.WriteLine($"WINDOWS_CONTEXT_EVENT: actual search and Core selected admitted [144,149] after reopen, host status={opened["status"]}");
            Check((string?)opened["status"] == "local" && opened["target"] is not null, "WINDOWS_CONTEXT_EVENT: selected input has no Windows open target");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}
