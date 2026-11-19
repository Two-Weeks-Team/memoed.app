#if DEBUG
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Memoed.Store;

[SupportedOSPlatform("windows")]
static class InitializationChecks
{
    private const string Owner = "owner-c8-synthetic";

    public static async Task<int> Run()
    {
        Console.WriteLine($"C8 host={Environment.OSVersion.Version}; runtime={RuntimeInformation.FrameworkDescription}; winsqlite3={SQLite.Version}");
        var root = Path.Combine(Path.GetTempPath(), "memoed-c8-" + Guid.NewGuid());
        try {
            CheckReopenAndUnsupportedSchema(Path.Combine(root, "reopen"));
            await CheckConcurrentFirstOpen(Path.Combine(root, "concurrent"));
            return 3;
        } finally {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static void CheckReopenAndUnsupportedSchema(string root)
    {
        var body = Encoding.UTF8.GetBytes("owned synthetic C8 original");
        string identity;
        using (var first = new ProtectedStore(root, Owner)) {
            identity = StoreId(first);
            first.PutOriginal("source-c8", "original-c8", body);
        }
        using (var reopened = new ProtectedStore(root, Owner)) {
            Check(StoreId(reopened) == identity && reopened.StagedOriginal("original-c8") is byte[] stored &&
                  stored.SequenceEqual(body), "C8 reopen preserves identity and original");
        }
        Console.WriteLine("C8 normal reopen preserves identity and DPAPI-backed original");

        var main = Path.Combine(root, "main.sqlite");
        using (var database = new SQLite(main)) {
            database.Exec("CREATE TABLE unrelated(k TEXT PRIMARY KEY)");
            database.Exec("INSERT INTO unrelated VALUES('synthetic')");
        }
        var before = DurableRows(main);
        var media = Directory.GetFiles(Path.Combine(root, "Media")).Single();
        var ciphertext = File.ReadAllBytes(media);
        bool rejected = false;
        try { using var invalid = new ProtectedStore(root, Owner); }
        catch (InvalidOperationException error) when (error.Message == "UNSUPPORTED_STORE_SCHEMA") { rejected = true; }
        Check(rejected, "C8 unsupported canonical schema must fail closed");
        Check(before.SequenceEqual(DurableRows(main)) && ciphertext.SequenceEqual(File.ReadAllBytes(media)),
              "C8 unsupported schema rejection preserves canonical rows and original ciphertext");
        Console.WriteLine("C8 unsupported schema rejected with rows and ciphertext preserved");
    }

    private static string[] DurableRows(string main)
    {
        using var reader = new SQLite(main);
        reader.Exec("PRAGMA query_only=ON");
        return reader.Rows("""
            SELECT 'meta', k, v FROM meta
            UNION ALL SELECT kind, id, hex(payload) FROM records
            UNION ALL SELECT 'nonce', CAST(version AS TEXT), hex(nonce) FROM nonces
            UNION ALL SELECT 'unrelated', k, k FROM unrelated ORDER BY 1,2,3
            """).Select(row => string.Join("\t", row)).ToArray();
    }

    private static async Task CheckConcurrentFirstOpen(string root)
    {
        using var keyProvisioning = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var peerStarting = new ManualResetEventSlim();
        var keyDirectory = Path.Combine(root, "Keys") + Path.DirectorySeparatorChar;
        KeyStore.ObserveFixtureProtection = path => {
            if (!path.StartsWith(keyDirectory, StringComparison.OrdinalIgnoreCase) || Path.GetExtension(path) != ".tmp") return;
            keyProvisioning.Set();
            Check(release.Wait(TimeSpan.FromSeconds(15)), "C8 key publication was not released");
        };
        var first = Task.Run(() => Open(root));
        Task<string>? peer = null;
        try {
            Check(keyProvisioning.Wait(TimeSpan.FromSeconds(10)), "C8 first open did not reach key provisioning");
            var main = Path.Combine(root, "main.sqlite");
            string[] tables;
            using (var reader = new SQLite(main)) {
                reader.Exec("PRAGMA query_only=ON");
                tables = MainTables(reader);
            }
            Console.WriteLine($"C8 committed tables before key publication [{string.Join(", ", tables)}]");
            Check(tables.Length == 0, "C8 schema visible before the initial identity and sentinel committed");
            peer = Task.Run(() => { peerStarting.Set(); return Open(root); });
            Check(peerStarting.Wait(TimeSpan.FromSeconds(5)), "C8 second open did not start");
        } finally {
            release.Set();
            try {
                if (peer is null) await first;
                else await Task.WhenAll(first, peer);
            } finally { KeyStore.ObserveFixtureProtection = null; }
        }

        var identity = await first;
        Check(identity == await peer! && Open(root) == identity,
              "C8 concurrent first open and normal reopen must share a Store ID");
        using var committed = new SQLite(Path.Combine(root, "main.sqlite"));
        committed.Exec("PRAGMA query_only=ON");
        Check(MainTables(committed).SequenceEqual(new[] { "meta", "nonces", "records" }) &&
              committed.Rows("SELECT id FROM records WHERE kind='sentinel'").Single()[0] as string == "store",
              "C8 complete canonical schema and sentinel after commit");
        Console.WriteLine("C8 both first openers and a normal reopen share one committed identity");
    }

    private static string[] MainTables(SQLite reader) =>
        reader.Rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
              .Select(row => (string)row[0]!).ToArray();

    private static string Open(string root)
    {
        using var store = new ProtectedStore(root, Owner);
        return StoreId(store);
    }

    private static string StoreId(ProtectedStore store)
    {
        Check(store.Meta("owner") == Owner, "C8 persisted owner changed");
        return store.Meta("storeID") ?? throw new InvalidOperationException("C8 missing Store ID");
    }

    private static void Check(bool passed, string message)
    {
        if (!passed) throw new InvalidOperationException(message);
    }
}
#endif
