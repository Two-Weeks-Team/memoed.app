#if DEBUG
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
static class ProtectionMeasurements
{
    const string Owner="owner-c4",Source="source-c4",RunId="run-c4";
    static string Journal(long revision)=>new JsonObject{
        ["state"]=new JsonObject{["revision"]=revision,["source"]=new JsonObject{["id"]=Source},
            ["spec"]=new JsonObject{["ownerId"]=Owner,["runId"]=RunId}}
    }.ToJsonString();
    static void Require(bool ok,string reason){if(!ok)throw new InvalidOperationException(reason);}

    internal static async Task Run()
    {
        int repeated=0;
        foreach(int originals in new[]{0,16,64})for(int trial=1;trial<=3;trial++){
            var root=Path.Combine(Path.GetTempPath(),"memoed-c4-"+Guid.NewGuid());
            try{
                using var store=new ProtectedStore(root,Owner);
                var media=Path.Combine(root,"Media");
                var journal=store.Journal(RunId,Source,1);
                Require(await journal.CommitAsync(0,Journal(1)),"fixture journal was not created");
                for(int n=0;n<originals;n++)store.PutOriginal("staged-source-"+n,"staged-handle-"+n,new byte[1024]);
                Require(Directory.GetFiles(media).Length==originals,"fixture media count");
                foreach(var mode in new[]{"load","commit","recover"}){
                    int calls=0,mediaCalls=0,keyRootCalls=0;
                    KeyStore.ObserveFixtureProtection=path=>{
                        calls++;
                        if(Path.GetDirectoryName(path)==media)mediaCalls++;
                        if(Path.GetFileName(Path.GetDirectoryName(path))=="Keys")keyRootCalls++;
                    };
                    var started=Stopwatch.GetTimestamp();
                    try{
                        if(mode=="load")for(int n=0;n<16;n++)Require(await journal.LoadAsync(RunId) is not null,"load lost journal");
                        if(mode=="commit")for(int n=1;n<=16;n++)Require(await journal.CommitAsync(n,Journal(n+1)),"commit did not write journal");
                        if(mode=="recover"){
                            var tombstones=new JsonArray(Enumerable.Range(0,16).Select(n=>(JsonNode)new JsonObject{["sourceId"]="deleted-"+n,["sourceEpoch"]=2,["rowRevision"]=2}).ToArray());
                            store.Recover(new JsonObject{["schemaVersion"]=1,["policyVersion"]=1,["ownerId"]=Owner,["confirmed"]=true,["sequence"]=2,["tombstones"]=tombstones}.ToJsonString());
                            Require(store.Projections().Count==0,"recovery did not open projection reads");
                        }
                    }finally{KeyStore.ObserveFixtureProtection=null;}
                    double ms=Stopwatch.GetElapsedTime(started).TotalMilliseconds;
                    Console.WriteLine(FormattableString.Invariant($"C4_SAMPLE host=Windows originals={originals} trial={trial} mode={mode} calls={calls} media_calls={mediaCalls} key_root_calls={keyRootCalls} elapsed_ms={ms}"));
                    repeated+=mediaCalls+keyRootCalls;
                }
            }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
        }
        await RunPostCommitFault();
        Require(repeated==0,"C4 unrelated operations reapplied Media or key-directory protection");
    }

    static async Task RunPostCommitFault()
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-c10-"+Guid.NewGuid());
        try{
            using var store=new ProtectedStore(root,Owner);
            var media=Path.Combine(root,"Media");
            var stale=Path.Combine(media,"owned-c10.tmp");
            File.WriteAllText(stale,"synthetic");
            var journal=store.Journal(RunId,Source,1);
            string? error=null;
            bool fired=false,returned=false;
            KeyStore.ObserveFixtureProtection=path=>{
                if(path!=stale)return;
                fired=true;File.Delete(stale);
            };
            try{returned=await journal.CommitAsync(0,Journal(1));}
            catch(Exception caught){error=caught.GetType().FullName+": "+caught.Message;}
            finally {KeyStore.ObserveFixtureProtection=null;}
            bool stored=await journal.LoadAsync(RunId) is not null;
            bool retry=await journal.CommitAsync(0,Journal(1));
            Console.WriteLine("C10_FAULT "+new JsonObject{["fired"]=fired,["returned"]=returned,["error"]=error,["stored"]=stored,["retry"]=retry}.ToJsonString());
            Require(stored&&!retry,"C10 fixture changed the durable CAS outcome");
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }
}
#endif
