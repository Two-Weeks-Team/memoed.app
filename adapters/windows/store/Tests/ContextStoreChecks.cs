using System.Buffers.Binary;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
internal static class ContextStoreChecks
{
    private static readonly byte[] Image = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGOULzzIwMDAxAAGAA9UAVWTdlQCAAAAAElFTkSuQmCC");
    private static readonly byte[] Audio = Wav();
    private enum Fault { None, AbortTransaction, BeforeOrdinaryOutcome, BeforeStateCommit, AbortTransactionAndOutcome, LoseStoreReturn }

    private static byte[] LargePng()
    {
        const int payloadBytes = 64 * 1024 * 1024;
        const uint payloadCrc = 0xe1857852; // CRC32 of meMo plus 64 MiB of zero bytes.
        var bytes = new byte[Image.Length + 12 + payloadBytes];
        var chunks = Image.AsSpan(0, Image.Length - 12); // Insert an ancillary chunk before IEND.
        chunks.CopyTo(bytes);
        BinaryPrimitives.WriteInt32BigEndian(bytes.AsSpan(chunks.Length), payloadBytes);
        "meMo"u8.CopyTo(bytes.AsSpan(chunks.Length + 4));
        BinaryPrimitives.WriteUInt32BigEndian(bytes.AsSpan(chunks.Length + 8 + payloadBytes), payloadCrc);
        Image.AsSpan(chunks.Length).CopyTo(bytes.AsSpan(chunks.Length + 12 + payloadBytes));
        return bytes;
    }

    private static byte[] Wav()
    {
        var bytes = new byte[8_044];
        "RIFF"u8.CopyTo(bytes);
        "WAVEfmt "u8.CopyTo(bytes.AsSpan(8));
        "data"u8.CopyTo(bytes.AsSpan(36));
        foreach (var (offset, value) in new[] { (4, 8036), (16, 16), (24, 16000), (28, 32000), (40, 8000) })
            BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(offset), value);
        foreach (var (offset, value) in new (int, short)[] { (20, 1), (22, 1), (32, 2), (34, 16) })
            BinaryPrimitives.WriteInt16LittleEndian(bytes.AsSpan(offset), value);
        for (int i = 0; i < 4000; i++)
            BinaryPrimitives.WriteInt16LittleEndian(bytes.AsSpan(44 + i * 2), (short)(i % 32 < 16 ? 10000 : -10000));
        return bytes;
    }

    private sealed class Capture(JsonObject fixture, byte[] image) : IMemoedPorts
    {
        internal long Now = 1000;
        internal int Commands;
        internal int Loads;
        internal string? Started;
        internal string ImageHandle => (string)fixture["frameAsset"]!["handle"]!;

        public Task<string> AuthorityAsync()
        {
            var authority = fixture["authority"]!.DeepClone();
            authority["observedAtMs"] = Now;
            return Task.FromResult(authority.ToJsonString());
        }

        internal Task<byte[]?> Load(string handle)
        {
            Loads++;
            return Task.FromResult<byte[]?>(handle == ImageHandle ? image : handle == "context-wav" ? Audio : null);
        }

        public Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
        {
            var command = ProtectedStore.Object(effect);
            var id = (string)command["id"]!;
            var kind = (string)command["kind"]!;
            Commands++;
            if (kind == "capture_frame")
            {
                var asset = fixture["frameAsset"]!.DeepClone();
                asset["sha256"] = ProtectedStore.Hash(image);
                asset["bytes"] = image.Length;
                return Task.FromResult(new JsonObject
                {
                    ["type"] = "frame_received", ["effectId"] = id, ["asset"] = asset
                }.ToJsonString());
            }
            if (kind == "start_acquisition") Started = id;
            else if (kind != "stop_acquisition") throw new InvalidOperationException("UNEXPECTED_ACQUISITION");
            return Task.FromResult(new JsonObject
            {
                ["type"] = "command_completed", ["effectId"] = id, ["success"] = true, ["receiptId"] = "fixture-" + kind
            }.ToJsonString());
        }

        internal string AudioReceived() => new JsonObject
        {
            ["type"] = "audio_received", ["startEffectId"] = Started,
            ["asset"] = new JsonObject
            {
                ["assetId"] = "synthetic-wav", ["handle"] = "context-wav", ["sha256"] = ProtectedStore.Hash(Audio),
                ["bytes"] = Audio.Length, ["mimeType"] = "audio/wav",
                ["timing"] = new JsonObject
                {
                    ["rawClockDomain"] = "synthetic-pcm", ["rawTicks"] = "2075000000", ["rawUnit"] = "ns",
                    ["mappingId"] = "synthetic-pcm-map", ["mappedClockDomain"] = fixture["spec"]!["clockDomain"]!.DeepClone(),
                    ["verified"] = true, ["lowerMs"] = 2075, ["upperMs"] = 2325
                }
            }
        }.ToJsonString();
    }

    private sealed class Journal(SourceJournal inner, Fault fault) : IMemoedJournal
    {
        private readonly MemoedStoreJournal journal = new(inner);
        private bool armed = true;
        internal JsonObject? StoreEffect;

        public Task<bool> CommitAsync(long expected, string result)
        {
            if (armed && fault == Fault.BeforeStateCommit && (string?)ProtectedStore.Object(result)["view"]?["phase"] == "saved")
            {
                armed = false;
                throw new InvalidOperationException("FIXTURE_BEFORE_COLLECTION_STATE_COMMIT");
            }
            return journal.CommitAsync(expected, result);
        }

        public Task<bool> ClaimAsync(string id, long expected) => journal.ClaimAsync(id, expected);
        public Task<string?> LoadAsync(string id) => journal.LoadAsync(id);
        public Task<string?> LoadOutcomeAsync(string id, string kind) => journal.LoadOutcomeAsync(id, kind);

        public Task RecordOutcomeAsync(string effect, string result)
        {
            var command = ProtectedStore.Object(effect);
            if ((string?)command["kind"] == "store_context")
            {
                StoreEffect = command;
                if (armed && fault == Fault.BeforeOrdinaryOutcome && (bool?)ProtectedStore.Object(result)["success"] == true)
                {
                    armed = false;
                    throw new InvalidOperationException("FIXTURE_BEFORE_ORDINARY_COLLECTION_OUTCOME");
                }
            }
            return journal.RecordOutcomeAsync(effect, result);
        }
    }

    private sealed class LostStoreReturn(IMemoedPorts inner) : IMemoedPorts
    {
        public Task<string> AuthorityAsync() => inner.AuthorityAsync();
        public async Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
        {
            string result = await inner.ExecuteAsync(effect, cancellation, context);
            if ((string?)ProtectedStore.Object(effect)["kind"] == "store_context")
                throw new InvalidOperationException("FIXTURE_STORE_RETURN_LOST");
            return result;
        }
    }

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException("WINDOWS_CONTEXT_STORE: " + message);
    }

    internal static async Task Run(string vectorsPath)
    {
        var fixturePath = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(vectorsPath))!, "..", "fixtures", "core", "collection.json");
        var fixture = ProtectedStore.Object(File.ReadAllText(fixturePath));
        var vectorSource = ProtectedStore.Object(File.ReadAllText(vectorsPath))["source"]!.AsObject();
        await RunCase(fixture, vectorSource, Fault.None, LargePng());
        foreach (Fault fault in Enum.GetValues<Fault>()) await RunCase(fixture, vectorSource, fault, Image);
        Console.WriteLine("WINDOWS_CONTEXT_STORE: exact mixed originals, atomic outcome, rollback, same-runtime/reopen recovery, delete/revoke PASS");
        await RunCase(fixture, vectorSource, Fault.None, Image, verifyWav: true);
    }

    private static async Task RunCase(JsonObject fixture, JsonObject vectorSource, Fault fault, byte[] image, bool verifyWav = false)
    {
        var spec = fixture["spec"]!;
        var owner = (string)spec["ownerId"]!;
        var id = (string)spec["runId"]!;
        var clockDomain = (string)spec["clockDomain"]!;
        var authority = new JsonObject
        {
            ["schemaVersion"] = 1, ["policyVersion"] = 1, ["ownerId"] = owner,
            ["confirmed"] = true, ["sequence"] = 0, ["tombstones"] = new JsonArray()
        }.ToJsonString();
        var capture = new Capture(fixture, image);
        long Clock() => capture.Now;
        var root = Path.Combine(Path.GetTempPath(), "memoed-windows-context-" + Guid.NewGuid());
        ProtectedStore? store = null;
        try
        {
            store = new ProtectedStore(root, owner);
            store.Recover(authority);
            var journal = new Journal(store.CollectionJournal(id, store.Generation), fault);
            var ports = new MemoedCollectionStorePorts(store, id, store.Generation, capture, capture.Load);
            var runtime = new MemoedRuntime(MemoedCore.ProcessText, fault == Fault.LoseStoreReturn ? new LostStoreReturn(ports) : ports, journal, Clock,
                engine: MemoedEngine.Collection, clockDomain: clockDomain);
            await runtime.StartAsync(spec.ToJsonString());
            Check(store.ContextOriginal(id) is null, "unfinished collection published a root");
            capture.Now = 2000;
            await runtime.SendAsync("""{"type":"tick"}""");
            await runtime.RunAsync();
            capture.Now = 2300;
            await runtime.SendAsync("""{"type":"request_frame","targetId":"synthetic-window"}""");
            await runtime.RunAsync();
            capture.Now = 2326;
            await runtime.SendAsync(capture.AudioReceived());
            capture.Now = 2500;
            await runtime.SendAsync("""{"type":"release"}""");

            if (fault is Fault.AbortTransaction or Fault.AbortTransactionAndOutcome)
            {
                bool abortOutcome = fault == Fault.AbortTransactionAndOutcome;
                if (abortOutcome) Check(await runtime.StepAsync(), "did not finish acquisition before blocking the Store outcome");
                using (var db = new SQLite(Path.Combine(root, "main.sqlite")))
                {
                    db.Exec("""
                        CREATE TRIGGER fixture_abort_context BEFORE INSERT ON records
                        WHEN NEW.kind='context_manifest' BEGIN SELECT RAISE(ABORT,'fixture context abort'); END
                        """);
                    if (abortOutcome) db.Exec("""
                        CREATE TRIGGER fixture_abort_outcome BEFORE INSERT ON records
                        WHEN NEW.kind='outcome' BEGIN SELECT RAISE(ABORT,'fixture outcome abort'); END
                        """);
                }
                JsonObject view;
                if (abortOutcome)
                {
                    try
                    {
                        await runtime.RunAsync();
                        throw new InvalidOperationException("controlled outcome write fault did not occur");
                    }
                    catch (InvalidOperationException error) when (error.Message == "SQLITE_STEP_19") { }
                    var failedId = (string)journal.StoreEffect!["id"]!;
                    Check(await journal.LoadOutcomeAsync(failedId, "store_context") is null, "aborted ordinary outcome was committed");
                    view = ProtectedStore.Object((await runtime.ViewAsync())!);
                    Check((string?)view["phase"] == "finalizing", "both writes failed outside finalizing");
                }
                else view = ProtectedStore.Object((await runtime.RunAsync())!);
                Check((string?)view["phase"] != "saved" && store.ContextOriginal(id) is null &&
                    store.StagedOriginal(capture.ImageHandle) is null && store.StagedOriginal("context-wav") is null,
                    "aborted publication exposed a protected root or member");
                using (var db = new SQLite(Path.Combine(root, "main.sqlite")))
                {
                    db.Exec("DROP TRIGGER fixture_abort_context");
                    if (abortOutcome) db.Exec("DROP TRIGGER fixture_abort_outcome");
                }
                Check(capture.Loads == 2 && journal.StoreEffect is not null &&
                    Directory.EnumerateFiles(Path.Combine(root, "Media")).Any(), "abort did not reach staged protected members");
                var loads = capture.Loads;
                store.Recover(authority);
                view = ProtectedStore.Object((await runtime.RunAsync())!);
                Check(capture.Loads == loads && !Directory.EnumerateFiles(Path.Combine(root, "Media")).Any(),
                    "aborted effect replayed or left protected orphans after recovery");
                if (abortOutcome)
                {
                    Check((string?)view["phase"] == "save_failed" && (bool?)view["canRetrySave"] == true,
                        $"after both writes failed, same runtime phase={view["phase"]} canRetrySave={view["canRetrySave"]}");
                    await runtime.SendAsync("""{"type":"retry_save"}""");
                    view = ProtectedStore.Object((await runtime.RunAsync())!);
                    Check((string?)view["phase"] == "saved" && capture.Commands == 3 && capture.Loads == loads + 2 &&
                        store.StagedOriginal(capture.ImageHandle)!.AsSpan().SequenceEqual(image) &&
                        store.StagedOriginal("context-wav")!.SequenceEqual(Audio), "explicit Store retry did not recover exact originals");
                    Console.WriteLine("WINDOWS_CONTEXT_STORE case=AbortTransactionAndOutcome no implicit replay, same-runtime explicit retry PASS");
                }
                return;
            }

            if (fault == Fault.None)
            {
                Check(await runtime.StepAsync(), "ordinary Collection did not finish acquisition");
                var pending = ProtectedStore.Object((await runtime.SnapshotAsync())!)["state"]!["pending"]!;
                Check((string?)pending["kind"] == "store_context", "ordinary Collection did not prepare a store effect");
                try
                {
                    await ports.ExecuteAsync(pending.ToJsonString(), CancellationToken.None, new(runtime.CheckInputAsync));
                    throw new InvalidOperationException("unclaimed ContextSet was saved");
                }
                catch (InvalidOperationException error) when (error.Message == "UNCLAIMED_CONTEXT") { }
                Check(capture.Loads == 0 && store.ContextOriginal(id) is null, "unclaimed effect accessed original bytes");
                Check(ProtectedStore.Object((await runtime.RunAsync())!)["phase"]!.GetValue<string>() == "saved", "ordinary Collection was not saved");
            }
            else
            {
                string expected = fault switch
                {
                    Fault.BeforeOrdinaryOutcome => "FIXTURE_BEFORE_ORDINARY_COLLECTION_OUTCOME",
                    Fault.LoseStoreReturn => "OUTCOME_CONFLICT",
                    _ => "FIXTURE_BEFORE_COLLECTION_STATE_COMMIT"
                };
                try
                {
                    await runtime.RunAsync();
                    throw new InvalidOperationException("controlled fault did not occur");
                }
                catch (InvalidOperationException error) when (error.Message == expected) { }
                var effectId = (string)journal.StoreEffect!["id"]!;
                var durable = ProtectedStore.Object((await journal.LoadOutcomeAsync(effectId, "store_context"))!);
                Check((bool?)durable["success"] == true && store.ContextOriginal(id) is not null,
                    "originals and success did not share a durable boundary");
                string? view;
                if (fault is Fault.BeforeOrdinaryOutcome or Fault.LoseStoreReturn) view = await runtime.RefreshAsync();
                else
                {
                    store.Dispose();
                    store = new ProtectedStore(root, owner);
                    store.Recover(authority);
                    var reopened = new MemoedRuntime(MemoedCore.ProcessText,
                        new MemoedCollectionStorePorts(store, id, store.Generation, capture, capture.Load),
                        new MemoedStoreJournal(store.CollectionJournal(id, store.Generation)), Clock,
                        engine: MemoedEngine.Collection, clockDomain: clockDomain);
                    await reopened.RestoreAsync(id);
                    view = await reopened.RunAsync();
                }
                Check((string?)ProtectedStore.Object(view!)["phase"] == "saved", "durable success did not restore saved phase");
            }

            Check(capture.Commands == 3 && capture.Loads == 2, "acquisition or originals replayed");
            var manifest = journal.StoreEffect!;
            var descriptor = ProtectedStore.Object(store.ContextOriginal(id)!);
            var raw = Encoding.UTF8.GetBytes((string)manifest["manifestJson"]!);
            Check((string?)descriptor["sha256"] == (string?)manifest["manifestSha256"] &&
                store.StagedOriginal((string)descriptor["handle"]!)!.SequenceEqual(raw) &&
                store.StagedOriginal(capture.ImageHandle)!.AsSpan().SequenceEqual(image) &&
                store.StagedOriginal("context-wav")!.SequenceEqual(Audio), "exact protected manifest or member bytes");

            if (fault is Fault.None or Fault.BeforeStateCommit)
            {
                var source = vectorSource.DeepClone().AsObject();
                source["id"] = id;
                source["ownerId"] = owner;
                source["kind"] = "capture";
                source["origin"] = "own_capture";
                source["original"] = descriptor.DeepClone();
                source["content"] = verifyWav ? AudioContent(vectorSource, descriptor, 75, 325) : null;
                await MutateSource(store, source, "ingest", clockDomain);
                Check(store.Original(id).SequenceEqual(raw), "ordinary Source did not bind the protected manifest");
                if (verifyWav)
                {
                    store.Dispose();
                    store = new ProtectedStore(root, owner);
                    store.Recover(authority);
                    VerifyWav(store, owner, id, clockDomain, raw);
                }
                var current = ProtectedStore.Object(store.Source(id)!);
                await MutateSource(store, current, fault == Fault.None ? "delete" : "revoke", clockDomain);
                Check(store.ContextOriginal(id) is null && store.StagedOriginal(capture.ImageHandle) is null &&
                    store.StagedOriginal("context-wav") is null, "Source removal retained ContextSet provenance or members");
                store.Dispose();
                store = new ProtectedStore(root, owner);
                store.Recover(authority);
                Check(store.ContextOriginal(id) is null && !Directory.EnumerateFiles(Path.Combine(root, "Media")).Any(),
                    "reopen restored a removed protected context");
            }
            Console.WriteLine($"WINDOWS_CONTEXT_STORE case={fault} acquisition={capture.Commands} members={capture.Loads} imageBytes={image.Length} PASS");
        }
        finally
        {
            store?.Dispose();
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static JsonObject AudioContent(JsonObject vectorSource, JsonObject descriptor, int start, int end)
    {
        var content = vectorSource["content"]!.DeepClone().AsObject();
        content["purpose"] = "own_record";
        content["method"] = "asr";
        content["methodVersion"] = "fixture-asr-v1";
        content["body"] = "숙소 주차에 관한 합성 발언";
        content["originalSha256"] = descriptor["sha256"]!.DeepClone();
        content["anchor"] = new JsonObject { ["kind"] = "audio", ["startMs"] = start, ["endMs"] = end };
        return content;
    }

    private static void VerifyWav(ProtectedStore store, string owner, string id, string clockDomain, byte[] manifest)
    {
        var search = ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = owner, ["query"] = "주차", ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));
        var access = search["originalAccess"]!;
        var card = search["result"]!["cards"]!.AsArray().Single()!;
        var coreRequest = new JsonObject
        {
            ["schemaVersion"] = 1, ["operation"] = "source_original_resolve", ["ownerId"] = owner,
            ["expectedGeneration"] = access["generation"]!.DeepClone(), ["currentGeneration"] = store.Generation,
            ["source"] = ProtectedStore.Object(store.Source(id)!), ["card"] = card.DeepClone()
        }.ToJsonString();
        var required = ProtectedStore.Object(MemoedCore.ProcessOriginal(coreRequest, manifest))["result"]!;
        var pending = required["pendingTarget"]!;
        Check((string?)required["status"] == "context_member_required" && (string?)required["handle"] == "context-wav" &&
            (string?)pending["clockDomain"] == clockDomain && (int?)pending["startMs"] == 75 && (int?)pending["endMs"] == 325,
            "actual Core did not select the exact acquired WAV interval");
        Check(store.StagedOriginal("context-wav")!.AsSpan().SequenceEqual(Audio), "protected WAV did not survive reopen");
        var opened = ProtectedStore.Object(store.OpenTextOriginal(access.ToJsonString(), card.ToJsonString()))["result"]!;
        Console.WriteLine($"WINDOWS_CONTEXT_WAV: actual search and Core selected [75,325) after reopen, host status={opened["status"]}");
        Check((string?)opened["status"] == "local" && opened["target"] is not null, "WINDOWS_CONTEXT_WAV: selected WAV has no Windows open target");
    }

    private static async Task MutateSource(ProtectedStore store, JsonObject source, string operation, string clockDomain)
    {
        string id = (string)source["id"]!, runId = operation + "-" + id;
        var mutation = new JsonObject { ["type"] = operation, ["source"] = source };
        if (operation != "ingest") mutation["recordedAtMs"] = 1794691005000L;
        var runtime = new MemoedRuntime(MemoedCore.ProcessText,
            new MemoedSourceStorePorts(store, id, store.Generation, (long)source["sourceEpoch"]!, () => 3000,
                handle => Task.FromResult(store.StagedOriginal(handle))),
            new MemoedStoreJournal(store.Journal(runId, id, store.Generation)), () => 3000,
            engine: MemoedEngine.Source, clockDomain: clockDomain);
        await runtime.StartAsync(new JsonObject
        {
            ["runId"] = runId, ["clockDomain"] = clockDomain, ["startedAtMs"] = 3000, ["stopAtMs"] = 5000, ["mutation"] = mutation
        }.ToJsonString());
        var view = ProtectedStore.Object((await runtime.RunAsync())!);
        Check(operation == "ingest" ? (bool?)view["saved"] == true : (bool?)view["purged"] == true, "Source mutation " + operation);
    }
}
