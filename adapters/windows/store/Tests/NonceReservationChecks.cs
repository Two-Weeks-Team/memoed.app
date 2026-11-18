using System.Diagnostics;
using System.Runtime.Versioning;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
static class NonceReservationChecks
{
    public static async Task<int> Run(JsonObject fixture)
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
        return 6;
    }
}
