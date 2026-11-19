using System.Runtime.Versioning;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
internal static class ContextStoreChecks
{
    private static readonly byte[] Original = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGOULzzIwMDAxAAGAA9UAVWTdlQCAAAAAElFTkSuQmCC");

    private sealed class Capture(JsonNode fixture, MemoedSourceStorePorts baseline) : IMemoedPorts
    {
        public Task<string> AuthorityAsync() => Task.FromResult(fixture["authority"]!.ToJsonString());

        public Task<string> ExecuteAsync(string effect, CancellationToken cancellation, MemoedExecutionContext context)
        {
            var command = ProtectedStore.Object(effect);
            var kind = (string)command["kind"]!;
            if (kind == "store_context") return baseline.ExecuteAsync(effect, cancellation, context);
            if (kind == "capture_frame")
            {
                var asset = fixture["frameAsset"]!.DeepClone();
                asset["sha256"] = ProtectedStore.Hash(Original);
                asset["bytes"] = Original.Length;
                return Task.FromResult(new JsonObject
                {
                    ["type"] = "frame_received", ["effectId"] = command["id"]!.DeepClone(), ["asset"] = asset
                }.ToJsonString());
            }
            if (kind is not ("start_acquisition" or "stop_acquisition")) throw new InvalidOperationException("UNEXPECTED_ACQUISITION");
            return Task.FromResult(new JsonObject
            {
                ["type"] = "command_completed", ["effectId"] = command["id"]!.DeepClone(),
                ["success"] = true, ["receiptId"] = "fixture-" + kind
            }.ToJsonString());
        }
    }

    internal static async Task Run(string vectorsPath)
    {
        var fixturePath = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(vectorsPath))!, "..", "fixtures", "core", "collection.json");
        var fixture = ProtectedStore.Object(File.ReadAllText(fixturePath));
        var spec = fixture["spec"]!;
        var owner = (string)spec["ownerId"]!;
        var id = (string)spec["runId"]!;
        string root = Path.Combine(Path.GetTempPath(), "memoed-windows-context-" + Guid.NewGuid());
        try
        {
            using var store = new ProtectedStore(root, owner);
            store.Recover(new JsonObject
            {
                ["schemaVersion"] = 1, ["policyVersion"] = 1, ["ownerId"] = owner,
                ["confirmed"] = true, ["sequence"] = 0, ["tombstones"] = new JsonArray()
            }.ToJsonString());
            long Clock() => 2300;
            var journal = new MemoedStoreJournal(store.Journal(id, id, store.Generation));
            var ports = new Capture(fixture, new MemoedSourceStorePorts(store, id, store.Generation, 1, Clock,
                _ => Task.FromResult<byte[]?>(Original)));
            var runtime = new MemoedRuntime(MemoedCore.ProcessText, ports, journal, Clock,
                engine: MemoedEngine.Collection, clockDomain: (string)spec["clockDomain"]!);
            Console.WriteLine($"WINDOWS_CONTEXT_STORE build={Environment.OSVersion.Version} winsqlite3={SQLite.Version} dotnet={Environment.Version}");
            try { await runtime.StartAsync(spec.ToJsonString()); }
            catch (NullReferenceException error)
            {
                throw new InvalidOperationException("WINDOWS_CONTEXT_STORE: ordinary Collection cannot enter the Windows protected journal", error);
            }
            await runtime.SendAsync("""{"type":"tick"}""");
            await runtime.RunAsync();
            await runtime.SendAsync("""{"type":"request_frame","targetId":"synthetic-window"}""");
            await runtime.RunAsync();
            await runtime.SendAsync("""{"type":"release"}""");
            var view = ProtectedStore.Object((await runtime.RunAsync())!);
            if ((string?)view["phase"] != "saved") throw new InvalidOperationException("WINDOWS_CONTEXT_STORE: protected Collection save is unavailable");
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }
}
