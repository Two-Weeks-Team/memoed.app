using System.Diagnostics;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
static class NonceReservationChecks
{
    const string Owner="owner-synthetic",Source="source-synthetic",RunId="ingest-a";

    public static async Task<int> Run(JsonObject fixture,string fixturePath)
    {
        var scenario=fixture["scenarios"]![0]!;
        var run=scenario["name"]!.GetValue<string>();
        var initial=ProtectedStore.Canonical(scenario["begin"]);
        const int iterations=128;
        var revisions=Enumerable.Range(2,iterations).Select(revision=>{
            var result=scenario["begin"]!.DeepClone();
            result["state"]!["revision"]=revision;
            return result.ToJsonString();
        }).ToArray();
        var failures=new List<string>();
        foreach(string mode in new[]{"load","commit"})for(int trial=1;trial<=3;trial++){
            var root=Path.Combine(Path.GetTempPath(),"memoed-c2-"+Guid.NewGuid());
            try{
                using var store=new ProtectedStore(root,"owner-synthetic");
                using var raw=new SQLite(Path.Combine(root,"main.sqlite"));
                var journal=store.Journal(run,"source-synthetic",1);
                if(!await journal.CommitAsync(0,initial))throw new InvalidOperationException("C2 seed commit failed");
                long Scalar(string query)=>(long)raw.Rows(query).Single()[0]!;
                (long Nonces,long Bytes) Metrics(){
                    if(raw.Rows("PRAGMA main.wal_checkpoint(TRUNCATE)").Single()[0] is not 0L)
                        throw new InvalidOperationException("C2 fixture checkpoint busy");
                    return (Scalar("SELECT count(*) FROM nonces"),Scalar("PRAGMA main.page_count")*Scalar("PRAGMA main.page_size"));
                }
                var before=Metrics();
                var started=Stopwatch.GetTimestamp();
                for(int index=0;index<iterations;index++){
                    if(mode=="load"){
                        if(await journal.LoadAsync(run)!=initial)
                            throw new InvalidOperationException("C2 journal load changed the payload");
                    }else if(!await journal.CommitAsync(index+1,revisions[index]))
                        throw new InvalidOperationException("C2 measured commit lost CAS");
                }
                double elapsed=Stopwatch.GetElapsedTime(started).TotalMilliseconds;
                var after=Metrics();
                long nonces=after.Nonces-before.Nonces;
                Console.WriteLine(FormattableString.Invariant($"C2_SAMPLE host=Windows mode={mode} trial={trial} ops={iterations} sqlite={store.SQLiteVersion} elapsed_ms={elapsed} nonce_delta={nonces} main_bytes_delta={after.Bytes-before.Bytes}"));
                if(nonces!=(mode=="load"?0:iterations))failures.Add($"{mode} trial {trial}: {nonces} reservations");
            }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
        }
        if(failures.Count>0)throw new InvalidOperationException("C2 reserved unused nonces: "+string.Join(", ",failures));
        await CheckReadAndConcurrentCAS(initial,revisions[0]);
        await CheckKilledWriter(initial,revisions[0],fixturePath);
        CheckOriginalRenameFailure();
        return 9;
    }

    static void Check(bool ok,string message){if(!ok)throw new InvalidOperationException(message);}
    static HashSet<string> Nonces(SQLite db)=>db.Rows("SELECT hex(nonce) FROM nonces WHERE version=1").Select(row=>(string)row[0]!).ToHashSet();
    static string EnvelopeNonce(byte[] row)=>Convert.ToHexString(Convert.FromBase64String(JsonNode.Parse(row)!["Nonce"]!.GetValue<string>()));

    static async Task CheckReadAndConcurrentCAS(string initial,string second)
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-c2-peers-"+Guid.NewGuid());
        try{
            using var store=new ProtectedStore(root,Owner);
            using var peer=new ProtectedStore(root,Owner);
            using var raw=new SQLite(Path.Combine(root,"main.sqlite"));
            var journal=store.Journal(RunId,Source,1);
            var other=peer.Journal(RunId,Source,1);
            Check(await journal.CommitAsync(0,initial),"C2 could not seed competing journals");
            raw.Exec("INSERT INTO nonces VALUES(1,zeroblob(12))"); // Prior unused reservation from outside this write.
            var before=Nonces(raw);
            Check(await journal.LoadOutcomeAsync("ingest-a:1","stage_original") is null,"unexpected outcome");
            var lookup="""{"kind":"query_receipt","sourceId":"source-synthetic","id":"lookup:1","idempotencyKey":"lookup-key","targetKey":"missing-key","targetId":"ingest-a:1"}""";
            Check(JsonNode.Parse(store.Execute(lookup,Source,1))!["type"]!.GetValue<string>()=="receipt_absent","unexpected receipt");
            Check(Nonces(raw).SetEquals(before),"read-only queries reserved nonces");
            var results=await Task.WhenAll(Task.Run(()=>journal.CommitAsync(1,second)),Task.Run(()=>other.CommitAsync(1,second)));
            Check(results.Count(won=>won)==1,"competing journals did not elect one CAS winner");
            var after=Nonces(raw);
            Check(after.Except(before).Count()==1&&after.IsSupersetOf(before),"CAS nonce accounting changed another reservation");
            Check(await other.LoadAsync(RunId)==ProtectedStore.Canonical(JsonNode.Parse(second)),"winner unreadable from peer");
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }

    public static async Task<int> RunCrashWriter(string root,string fixturePath)
    {
        using var store=new ProtectedStore(root,Owner);
        var result=JsonNode.Parse(File.ReadAllText(fixturePath))!["scenarios"]![0]!["begin"]!.DeepClone();
        result["state"]!["revision"]=2;
        await store.Journal(RunId,Source,1).CommitAsync(1,result.ToJsonString());
        throw new InvalidOperationException("C2 crash fixture finished before the writer was killed");
    }

    static async Task CheckKilledWriter(string initial,string second,string fixturePath)
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-c2-crash-"+Guid.NewGuid());
        try{
            using var store=new ProtectedStore(root,Owner);
            using var raw=new SQLite(Path.Combine(root,"main.sqlite"));
            var journal=store.Journal(RunId,Source,1);
            Check(await journal.CommitAsync(0,initial),"C2 could not seed crash fixture");
            var before=Nonces(raw);
            // The INSERT trigger sees an already sealed row. Wait for the
            // durable reservation and the uncommitted writer transaction.
            raw.Exec("""
                CREATE TRIGGER owned_c2_pause BEFORE INSERT ON records WHEN NEW.kind='journal' BEGIN
                  SELECT CASE WHEN (WITH RECURSIVE work(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM work WHERE n<200000000)
                    SELECT max(n) FROM work)=200000000 THEN RAISE(ABORT,'C2 crash deadline') END;
                END
                """);
            var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=false};
            if(Path.GetFileNameWithoutExtension(start.FileName).Equals("dotnet",StringComparison.OrdinalIgnoreCase))
                start.ArgumentList.Add(typeof(NonceReservationChecks).Assembly.Location);
            start.ArgumentList.Add("--nonce-crash-child");
            start.ArgumentList.Add(root);
            start.ArgumentList.Add(Path.GetFullPath(fixturePath));
            using var child=Process.Start(start)??throw new InvalidOperationException("C2 fixture could not launch writer");
            string[] reservation=[];
            try{
                var started=Stopwatch.GetTimestamp();
                while(!child.HasExited&&Stopwatch.GetElapsedTime(started)<TimeSpan.FromSeconds(10)){
                    var durable=Nonces(raw).Except(before).ToArray();
                    if(durable.Length>0){
                        try{raw.Exec("BEGIN IMMEDIATE");raw.Exec("ROLLBACK");}
                        catch(InvalidOperationException error) when(error.Message=="SQLITE_STEP_5") { reservation=durable;break; }
                    }
                    await Task.Delay(10);
                }
                Check(reservation.Length>0,"C2 did not observe the reserved nonce and active writer");
            }finally{
                if(!child.HasExited)child.Kill();
                Check(child.WaitForExit(5000),"C2 killed writer did not terminate");
            }
            store.Dispose();
            using var reopened=new ProtectedStore(root,Owner);
            var resumed=reopened.Journal(RunId,Source,1);
            Check(await resumed.LoadAsync(RunId)==initial&&Nonces(raw).IsSupersetOf(reservation),"C2 reopen lost nonce or published aborted journal");
            raw.Exec("DROP TRIGGER owned_c2_pause");
            raw.Exec("CREATE TRIGGER owned_c2_abort BEFORE INSERT ON records WHEN NEW.kind='journal' BEGIN SELECT RAISE(ABORT,'C2 abort after seal'); END");
            var beforeAbort=Nonces(raw);
            bool aborted=false;
            try{await resumed.CommitAsync(1,second);}
            catch(InvalidOperationException error) when(error.Message=="SQLITE_STEP_19"){aborted=true;}
            var afterAbort=Nonces(raw);
            Check(aborted&&afterAbort.Except(beforeAbort).Count()==1&&await resumed.LoadAsync(RunId)==initial,"C2 rollback lost nonce or changed journal");
            raw.Exec("DROP TRIGGER owned_c2_abort");
            Check(await resumed.CommitAsync(1,second),"C2 retry failed");
            var row=(byte[])raw.Rows("SELECT payload FROM records WHERE kind='journal' AND id=?",RunId).Single()[0]!;
            var committedNonce=EnvelopeNonce(row);
            var afterRetry=Nonces(raw);
            Check(!afterAbort.Contains(committedNonce)&&afterRetry.Contains(committedNonce)&&afterRetry.IsSupersetOf(afterAbort),"C2 retry reused a consumed nonce");
            raw.Dispose();
            reopened.DeleteAll();
            using var erased=new SQLite(Path.Combine(root,"main.sqlite"));
            Check(Nonces(erased).IsSupersetOf(afterRetry),"C2 full erase dropped used reservations");
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }

    static void CheckOriginalRenameFailure()
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-c2-media-"+Guid.NewGuid());
        try{
            using var store=new ProtectedStore(root,Owner);
            using var raw=new SQLite(Path.Combine(root,"main.sqlite"));
            const string handle="original-c2";
            var original="C2 synthetic rename conflict"u8.ToArray();
            var media=Path.Combine(root,"Media");
            var destination=Path.Combine(media,ProtectedStore.Hash(Encoding.UTF8.GetBytes(handle))+".blob");
            Directory.CreateDirectory(destination);
            var before=Nonces(raw);
            bool failed=false;
            try{store.PutOriginal(Source,handle,original);}
            catch(Exception error) when(error is IOException or UnauthorizedAccessException){failed=true;}
            var orphan=Directory.GetFiles(media,"*.tmp").Single();
            var used=EnvelopeNonce(File.ReadAllBytes(orphan));
            var after=Nonces(raw);
            Check(failed&&after.Except(before).Count()==2&&after.Contains(used)&&store.StagedOriginal(handle) is null,"C2 rename failure lost nonce or created descriptor");
            Directory.Delete(destination);
            store.PutOriginal(Source,handle,original);
            Check(EnvelopeNonce(File.ReadAllBytes(destination))!=used&&Nonces(raw).IsSupersetOf(after),"C2 original retry reused a nonce");
            Check(store.StagedOriginal(handle)!.SequenceEqual(original),"C2 original retry unreadable");
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }
}
