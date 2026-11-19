using System.Security.Cryptography;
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

    private static JsonObject SearchEvent(ProtectedStore store, string id, string query) =>
        ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = EventOwner, ["query"] = query, ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));

    private static (string Access, string Card) FindEvent(ProtectedStore store, string id, string query = "이벤트")
    {
        var search = SearchEvent(store, id, query);
        Check((bool?)search["ok"] == true && (string?)search["result"]?["status"] == "matches", "protected event search did not match");
        return (search["originalAccess"]!.ToJsonString(), search["result"]!["cards"]!.AsArray().Single()!.ToJsonString());
    }

    private static string OpenEvent(ProtectedStore store, (string Access, string Card) hit) => store.OpenContextEventOriginal(hit.Access, hit.Card);

    private static JsonNode EventResult(string response)
    {
        var envelope = ProtectedStore.Object(response);
        Check((bool?)envelope["ok"] == true, "event open did not return an access state");
        return envelope["result"]!;
    }

    private static void CheckEventUnavailable(string response, string status)
    {
        var result = EventResult(response);
        Check((string?)result["status"] == status && result["target"] is null && result["bytes"] is null,
            $"event open expected {status}, received {result["status"]}");
    }

    private static void CheckEventTarget(string response, string id, JsonObject manifest)
    {
        var result = EventResult(response);
        var target = result["target"];
        var input = target?["event"];
        var observed = manifest["events"]!.AsArray().Single(item => (string?)item?["eventId"] == "fixture-down");
        var expectedInput = ProtectedStore.Object("""
            {"eventId":"fixture-down","gestureId":"fixture-gesture","action":"down","routing":"pass_through",
             "targetId":"fixture-window","x":-12,"y":34,"coordinateSpace":"fixture-window-px",
             "timing":{"rawClockDomain":"fixture-input-clock","rawTicks":"9890000123","rawUnit":"ns",
                       "mappingId":"fixture-input-map","mappedClockDomain":"fixture-context-clock",
                       "verified":true,"lowerMs":2144,"upperMs":2149}}
            """);
        Check((string?)result["status"] == "local" && result["bytes"] is null && (string?)target?["kind"] == "context_event" &&
            (string?)target?["contextId"] == id && (int?)target?["admissionRevision"] == 4 &&
            ProtectedStore.Same(target?["admissionRevision"], manifest["admissions"]!["event:fixture-down"]) &&
            (int?)target?["startMs"] == 144 && (int?)target?["endMs"] == 149, "admitted event, relative timing, or provenance changed");
        Check(ProtectedStore.Same(input, observed) && ProtectedStore.Same(input, expectedInput), "raw or mapped observation changed");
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
            string response = OpenEvent(reopened, hit);
            var opened = EventResult(response);
            CheckEventTarget(response, id, captured.Manifest);
            Console.WriteLine($"WINDOWS_CONTEXT_EVENT: admitted revision 4, (-12,34), 9890000123 ns and [144,149] after reopen, host status={opened["status"]} PASS");
            Check((string?)ProtectedStore.Object(hit.Card)["matchOrigin"] == "extraction" &&
                (string?)SearchEvent(reopened, id, "예약")["result"]?["status"] == "no_matches", "input observation acquired an unrelated claim");
            CheckWavUnavailable(reopened.OpenContextWavOriginal(hit.Access, hit.Card), "unverified_anchor");
            CheckPngUnavailable(reopened.OpenContextPngOriginal(hit.Access, hit.Card), "unverified_anchor");
            CheckEventProtection(reopened, hit);
            await RejectStagedEvent(directory + "-ordinary", vectorSource, id, captured.Original, captured.Raw);
            await CheckOtherEventSelections(reopened, vectorSource);

            using (var writer = new ProtectedStore(directory, EventOwner))
            {
                writer.Recover(EventAuthority);
                await MutateSource(writer, ProtectedStore.Object(writer.Source(id)!), "correct_text", EventClock, "정정한 예약 완료 메모");
            }
            CheckEventUnavailable(OpenEvent(reopened, hit), "stale");
            var current = FindEvent(reopened, id, "예약");
            Check((string?)ProtectedStore.Object(current.Card)["matchOrigin"] == "user_correction", "corrected claim was not separately attributed");
            CheckEventTarget(OpenEvent(reopened, current), id, captured.Manifest);

            const string revoked = "fixture-event-revoked";
            var revokeCapture = await CaptureEvent(reopened, revoked);
            await MutateSource(reopened, EventSource(vectorSource, revoked, revokeCapture.Original, EventSelection()), "ingest", EventClock);
            var revokeHit = FindEvent(reopened, revoked);
            CheckEventTarget(OpenEvent(reopened, revokeHit), revoked, revokeCapture.Manifest);
            await RemoveEvent(reopened, id, current, captured.Original, "delete");
            await RemoveEvent(reopened, revoked, revokeHit, revokeCapture.Original, "revoke");
            using var afterRemoval = new ProtectedStore(directory, EventOwner);
            afterRemoval.Recover(EventAuthority);
            CheckEventUnavailable(OpenEvent(afterRemoval, current), "denied");
            CheckEventUnavailable(OpenEvent(afterRemoval, revokeHit), "denied");
            Console.WriteLine("WINDOWS_CONTEXT_EVENT: correction attribution, stale card, delete/revoke and reopen PASS");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    private static void CheckEventProtection(ProtectedStore store, (string Access, string Card) hit)
    {
        var denied = ProtectedStore.Object(hit.Access);
        denied["ownerId"] = "foreign-owner";
        CheckEventUnavailable(OpenEvent(store, (denied.ToJsonString(), hit.Card)), "denied");
        denied["ownerId"] = EventOwner;
        denied["generation"] = store.Generation + 1;
        CheckEventUnavailable(OpenEvent(store, (denied.ToJsonString(), hit.Card)), "stale");
        var other = ProtectedStore.Object(hit.Card);
        other["sourceId"] = "unknown-event-source";
        CheckEventUnavailable(OpenEvent(store, (hit.Access, other.ToJsonString())), "denied");

        var key = Directory.GetFiles(Path.Combine(store.Root, "Keys"), "v1.key", SearchOption.AllDirectories).Single();
        var parked = key + ".fixture";
        File.Move(key, parked);
        try
        {
            OpenEvent(store, hit);
            throw new InvalidOperationException("event opened without its active key");
        }
        catch (InvalidOperationException error) when (error.Message == "KEY_MISSING") { }
        finally { File.Move(parked, key); }

        var blob = Directory.EnumerateFiles(Path.Combine(store.Root, "Media")).Single();
        var sealedBytes = File.ReadAllBytes(blob);
        var envelope = ProtectedStore.Object(Encoding.UTF8.GetString(sealedBytes));
        var ciphertext = Convert.FromBase64String((string)envelope["Ciphertext"]!);
        ciphertext[0] ^= 1;
        envelope["Ciphertext"] = Convert.ToBase64String(ciphertext);
        File.WriteAllText(blob, envelope.ToJsonString());
        try
        {
            OpenEvent(store, hit);
            throw new InvalidOperationException("tampered protected event opened");
        }
        catch (CryptographicException) { }
        finally { File.WriteAllBytes(blob, sealedBytes); }
        Console.WriteLine("WINDOWS_CONTEXT_EVENT: owner/source/generation, active key, tampered manifest and one protected manifest only PASS");
    }

    private static async Task RejectStagedEvent(string directory, JsonObject template, string id, JsonObject original, byte[] raw)
    {
        try
        {
            using var imported = new ProtectedStore(directory, EventOwner);
            imported.Recover(EventAuthority);
            imported.PutOriginal(id, (string)original["handle"]!, raw);
            await MutateSource(imported, EventSource(template, id, original, EventSelection()), "ingest", EventClock);
            Check(imported.ContextOriginal(id) is null && imported.Original(id).AsSpan().SequenceEqual(raw), "ordinary staging changed event provenance");
            CheckEventUnavailable(OpenEvent(imported, FindEvent(imported, id)), "unverified_anchor");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    private static async Task CheckOtherEventSelections(ProtectedStore store, JsonObject template)
    {
        foreach (var (name, changed) in new (string, JsonObject)[]
        {
            ("move", new() { ["eventId"] = "fixture-move", ["startMs"] = 170, ["endMs"] = 179 }),
            ("different-event", new() { ["eventId"] = "fixture-up" }),
            ("target", new() { ["targetId"] = "other-window" }),
            ("coordinates", new() { ["coordinateSpace"] = "other-window-px" }),
            ("raw-clock", new() { ["rawClockDomain"] = "other-input-clock" }),
            ("mapped-clock", new() { ["clockDomain"] = "other-context-clock" }),
            ("range", new() { ["startMs"] = 145 })
        })
        {
            var id = "fixture-event-" + name;
            var captured = await CaptureEvent(store, id);
            var selection = EventSelection();
            foreach (var (key, value) in changed) selection[key] = value!.DeepClone();
            await MutateSource(store, EventSource(template, id, captured.Original, selection), "ingest", EventClock);
            CheckEventUnavailable(OpenEvent(store, FindEvent(store, id)), "unverified_anchor");
        }
        const string unsupported = "fixture-event-unsupported-claim";
        var context = await CaptureEvent(store, unsupported);
        try
        {
            await MutateSource(store, EventSource(template, unsupported, context.Original, EventSelection(), "예약 완료 및 녹화 저장"),
                "ingest", EventClock);
            throw new InvalidOperationException("input observation became an unsupported claim");
        }
        catch (InvalidOperationException error) when (error.Message == "invalid_field") { }
        foreach (var query in new[] { "예약", "녹화" })
            Check((string?)SearchEvent(store, unsupported, query)["result"]?["status"] == "no_matches", "unsupported event claim was indexed");
        Console.WriteLine("WINDOWS_CONTEXT_EVENT: ordinary staging, seven anchor mismatches, and unsupported observed_input search claims refused PASS");
    }

    private static async Task RemoveEvent(ProtectedStore store, string id, (string Access, string Card) hit, JsonObject original, string operation)
    {
        await MutateSource(store, ProtectedStore.Object(store.Source(id)!), operation, EventClock);
        CheckEventUnavailable(OpenEvent(store, hit), "denied");
        Check(store.ContextOriginal(id) is null && store.StagedOriginal((string)original["handle"]!) is null &&
            (string?)SearchEvent(store, id, "이벤트")["result"]?["status"] == "no_matches", "removed input survived Store purge");
    }
}
