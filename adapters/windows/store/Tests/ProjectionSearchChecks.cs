using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
internal static class ProjectionSearchChecks
{
    private const string Owner = "owner-synthetic";
    private const string Source = "source-synthetic";
    private const string Authority = """{"schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]}""";

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void Reject(string code, Action action)
    {
        try { action(); }
        catch (InvalidOperationException error) when (error.Message == code) { return; }
        throw new InvalidOperationException("Expected " + code);
    }

    private static void Apply(JsonObject fixture, string name, ProtectedStore store, bool skipIndex = false)
    {
        var scenario = fixture["scenarios"]!.AsArray().Single(s => (string?)s!["name"] == name)!;
        var id = (string)scenario["begin"]!["state"]!["source"]!["id"]!;
        var original = Encoding.UTF8.GetBytes((string)fixture["originalText"]!);
        foreach (var step in scenario["steps"]!.AsArray())
        {
            var effect = step!["prepared"]!["effect"]!;
            if (skipIndex && (string?)effect["kind"] == "apply_index") continue;
            store.Execute(effect.ToJsonString(), id, store.Generation, original);
        }
    }

    private static void InStore(Action<ProtectedStore> action)
    {
        var root = Path.Combine(Path.GetTempPath(), "memoed-windows-search-" + Guid.NewGuid());
        try
        {
            using var store = new ProtectedStore(root, Owner);
            action(store);
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    internal static void RecoveryRace(JsonObject fixture)
    {
        InStore(reader =>
        {
            using var rebuilding = new ProtectedStore(reader.Root, Owner);
            reader.Recover(Authority);
            Apply(fixture, "ingest-a", reader);
            using var main = new SQLite(Path.Combine(reader.Root, "main.sqlite"));
            using var cache = new SQLite(Path.Combine(reader.Root, "cache.sqlite"));
            // Model the prior connection publishing the same authority between
            // the new recovery's start and its first cache write.
            main.Exec("""
                CREATE TRIGGER peer_publishes AFTER INSERT ON meta
                WHEN NEW.k='recoveryDigest' AND NEW.v<>'' BEGIN
                    UPDATE meta SET v='1' WHERE k='ready';
                    UPDATE meta SET v='0' WHERE k='recoverySequence';
                    UPDATE meta SET v='' WHERE k IN ('recoveryDigest','recoveryAttempt');
                END
                """);
            cache.Exec("""
                CREATE TRIGGER stop_refill BEFORE INSERT ON records
                WHEN NEW.kind='projection' BEGIN SELECT RAISE(ABORT,'synthetic refill failure'); END
                """);
            Console.WriteLine($"WINDOWS_SEARCH_ENGINE build={Environment.OSVersion.Version} winsqlite3={SQLite.Version}");
            bool interrupted = false;
            try { rebuilding.Recover(Authority); }
            catch (InvalidOperationException error) when (error.Message is "SQLITE_STEP_19" or "RECOVERY_SUPERSEDED")
            {
                interrupted = true;
            }
            Check(interrupted, "expected interrupted recovery");
            Check(reader.Projections().Count == 1, "peer publication must not expose an empty rebuilt index");
            main.Exec("DROP TRIGGER peer_publishes");
            Reject("SQLITE_STEP_19", () => rebuilding.Recover(Authority));
            Reject("SEARCH_NOT_READY", () => reader.Projections());
            cache.Exec("DROP TRIGGER stop_refill");
            rebuilding.Recover(Authority);
            Check(reader.Projections().Count == 1, "projection after retry");
        });
    }
}
