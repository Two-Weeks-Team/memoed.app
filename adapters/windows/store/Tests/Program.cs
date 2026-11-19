using System.Runtime.Versioning;
using System.Text;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Memoed.Store;

if(!OperatingSystem.IsWindowsVersionAtLeast(10,0,26100)) { Console.WriteLine("NOT_RUN: Windows build26100+ required for native Store/DPAPI proof");return 77; }
if(args.Length==3&&args[0]=="--nonce-crash-child")return await NonceReservationChecks.RunCrashWriter(args[1],args[2]);
return await StoreChecks.Run(args);

[SupportedOSPlatform("windows")]
static class StoreChecks
{
    static void Check(bool condition,string name){if(!condition)throw new InvalidOperationException(name);}
    static int CheckMutationAborts(JsonObject fixture)
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-m101-tx-"+Guid.NewGuid());Directory.CreateDirectory(root);
        try{
            using var store=new ProtectedStore(root,"owner-synthetic");using var raw=new SQLite(Path.Combine(root,"main.sqlite"));int faults=0;
            foreach(var scenario in fixture["scenarios"]!.AsArray()){
                var sourceId=scenario!["begin"]!["state"]!["source"]!["id"]!.GetValue<string>();
                foreach(var step in scenario["steps"]!.AsArray()){
                    var effect=step!["prepared"]!["effect"]!;
                    if(effect["kind"]!.GetValue<string>()=="commit_source"){
                        var before=store.Source(sourceId);var pending=store.Pending().ToArray();
                        raw.Exec("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='outbox' BEGIN SELECT RAISE(ABORT,'all mutation TX fault'); END");
                        bool rejected=false;try{store.Execute(effect.ToJsonString(),sourceId,1);}catch(InvalidOperationException error)when(error.Message=="SQLITE_STEP_19"){rejected=true;}
                        Check(rejected,"real TX fault "+scenario["name"]);Check(store.Source(sourceId)==before&&store.Pending().SequenceEqual(pending),"atomic rollback "+scenario["name"]);
                        raw.Exec("DROP TRIGGER owned_abort");faults++;
                    }
                    var actual=store.Execute(effect.ToJsonString(),sourceId,1,Encoding.UTF8.GetBytes(fixture["originalText"]!.GetValue<string>()));Check(JsonNode.DeepEquals(JsonNode.Parse(actual),step["event"]),"exact retried receipt");
                    foreach(var file in Directory.EnumerateFiles(root,"*",SearchOption.AllDirectories)){
                        using var input=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);using var buffer=new MemoryStream();input.CopyTo(buffer);var persisted=buffer.ToArray();
                        foreach(var canary in new[]{fixture["originalText"]!.GetValue<string>(),"수정된 합성 계획","수정된 원본 누락 합성"})Check(persisted.AsSpan().IndexOf(Encoding.UTF8.GetBytes(canary))<0,"no plaintext in owned files");
                    }
                }
            }
            Check(faults==13,"all mutation abort denominator");return faults;
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }
    static async Task<int> CheckAckGaps(JsonObject fixture)
    {
        int cases=0;var scenarios=fixture["scenarios"]!.AsArray();
        foreach(var node in fixture["ackLossCases"]!.AsArray())foreach(bool withOutcome in new[]{false,true}){
            var c=node!;var root=Path.Combine(Path.GetTempPath(),"memoed-m101-ack-"+Guid.NewGuid());Directory.CreateDirectory(root);ProtectedStore? store=null;
            try{
                store=new ProtectedStore(root,"owner-synthetic");
                foreach(var prerequisiteIndex in c["prerequisites"]!.AsArray()){
                    var prerequisite=scenarios[prerequisiteIndex!.GetValue<int>()]!;var id=prerequisite["begin"]!["state"]!["source"]!["id"]!.GetValue<string>();
                    foreach(var step in prerequisite["steps"]!.AsArray())store.Execute(step!["prepared"]!["effect"]!.ToJsonString(),id,1,Encoding.UTF8.GetBytes(fixture["originalText"]!.GetValue<string>()));
                }
                var scenario=scenarios[c["scenarioIndex"]!.GetValue<int>()]!;var sourceId=scenario["begin"]!["state"]!["source"]!["id"]!.GetValue<string>();var run=scenario["name"]!.GetValue<string>();int stop=c["stepIndex"]!.GetValue<int>();var steps=scenario["steps"]!.AsArray();var journal=store.Journal(run,sourceId,1);
                Check(await journal.CommitAsync(0,scenario["begin"]!.ToJsonString()),"ACK begin");
                for(int n=0;n<=stop;n++){
                    var step=steps[n]!;var prepared=step["prepared"]!;var effect=prepared["effect"]!;long revision=prepared["state"]!["revision"]!.GetValue<long>();var saved=JsonNode.Parse((await journal.LoadAsync(run))!)!;long prior=saved["state"]!["revision"]!.GetValue<long>();
                    if(prior!=revision)Check(await journal.CommitAsync(prior,prepared.ToJsonString()),"ACK prepared CAS");
                    Check(await journal.ClaimAsync(effect["id"]!.GetValue<string>(),revision),"ACK first claim");var ev=store.Execute(effect.ToJsonString(),sourceId,1);
                    if(n<stop||withOutcome)await journal.RecordOutcomeAsync(effect.ToJsonString(),ev);
                    if(n<stop)Check(await journal.CommitAsync(revision,step["next"]!.ToJsonString()),"ACK intermediate advance");
                }
                store.Dispose();store=new ProtectedStore(root,"owner-synthetic");const string authority="{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":0,\"tombstones\":[]}";store.Recover(authority);store.Recover(authority);journal=store.Journal(run,sourceId,1);
                var stopped=steps[stop]!;var originalEffect=stopped["prepared"]!["effect"]!;long originalRevision=stopped["prepared"]!["state"]!["revision"]!.GetValue<long>();
                Check(!await journal.ClaimAsync(originalEffect["id"]!.GetValue<string>(),originalRevision),"ACK original claim survives");var outcome=await journal.LoadOutcomeAsync(originalEffect["id"]!.GetValue<string>(),originalEffect["kind"]!.GetValue<string>());
                Check(withOutcome?outcome is not null&&JsonNode.DeepEquals(JsonNode.Parse(outcome),stopped["event"]):outcome is null,"ACK outcome lifetime");
                var restored=c["restored"]!;var query=c["prepared"]!;var queryEffect=query["effect"]!;long queryRevision=query["state"]!["revision"]!.GetValue<long>();
                Check(await journal.CommitAsync(originalRevision,restored.ToJsonString()),"Core restore CAS");Check(await journal.CommitAsync(restored["state"]!["revision"]!.GetValue<long>(),query.ToJsonString()),"Core query CAS");Check(await journal.ClaimAsync(queryEffect["id"]!.GetValue<string>(),queryRevision),"query claim");
                var actual=store.Execute(queryEffect.ToJsonString(),sourceId,1);Check(JsonNode.DeepEquals(JsonNode.Parse(actual),c["event"]),"exact deletion receipt survives repeated purge");await journal.RecordOutcomeAsync(queryEffect.ToJsonString(),actual);Check(await journal.CommitAsync(queryRevision,c["next"]!.ToJsonString()),"Core receipt reconcile advance");
                Check(store.StagedOriginal(sourceId=="source-synthetic"?"original-synthetic":"original-revoke") is null,"ACK recovery no original resurrection");cases++;
            }finally{try{store?.Dispose();}finally{if(Directory.Exists(root))Directory.Delete(root,true);}}
        }
        Check(cases==8,"ACK gap denominator");return cases;
    }
    static int CheckInvalidMetadata(){
        var root=Path.Combine(Path.GetTempPath(),"memoed-m101-invalid-"+Guid.NewGuid());Directory.CreateDirectory(root);
        try{
            using(var store=new ProtectedStore(root,"owner-synthetic")){
                store.PutOriginal("source-a","original-a",Encoding.UTF8.GetBytes("INVALID META ORIGINAL"));
                bool rejected=false;try{store.Recover("{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":3,\"tombstones\":[{\"sourceId\":\"bad\",\"sourceEpoch\":0,\"rowRevision\":1}]}");}catch(InvalidOperationException error)when(error.Message=="INVALID_REVISION"){rejected=true;}Check(rejected&&store.Meta("recoverySequence") is null,"invalid authority cannot poison high-water");
            }
            var media=Directory.GetFiles(Path.Combine(root,"Media")).ToDictionary(p=>p,p=>File.ReadAllBytes(p));var keyDirectories=Directory.GetDirectories(Path.Combine(root,"Keys")).ToHashSet();
            using(var raw=new SQLite(Path.Combine(root,"main.sqlite")))raw.Exec("UPDATE meta SET v='../outside' WHERE k='storeID'");
            bool invalid=false;try{using var store=new ProtectedStore(root,"owner-synthetic");}catch(InvalidOperationException error)when(error.Message=="INVALID_STORE_ID"){invalid=true;}Check(invalid,"invalid Store ID rejected");Check(keyDirectories.SetEquals(Directory.GetDirectories(Path.Combine(root,"Keys")))&&media.All(x=>File.ReadAllBytes(x.Key).SequenceEqual(x.Value)),"invalid metadata preserves key namespace and originals");
            var absent=Path.Combine(root,"absent");bool missing=false;try{new KeyStore(absent,"synthetic").Key(1,false);}catch(InvalidOperationException error)when(error.Message=="KEY_MISSING"){missing=true;}Check(missing&&!Directory.Exists(absent),"missing key read creates no directory");return 3;
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }
    static int CheckInvalidAuthorityRevision(JsonObject fixture){
        int cases=0;
        foreach(var invalid in new[]{"null","false","0","-1","1.5","\"1\"","9007199254740992"}){
            var root=Path.Combine(Path.GetTempPath(),"memoed-m101-authority-"+Guid.NewGuid());Directory.CreateDirectory(root);
            try{
                using var store=new ProtectedStore(root,"owner-synthetic");using var raw=new SQLite(Path.Combine(root,"main.sqlite"));using var rawCache=new SQLite(Path.Combine(root,"cache.sqlite"));
                string Authority(long sequence,string tombstones="[]")=>"{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":"+sequence+",\"tombstones\":"+tombstones+"}";
                store.Recover(Authority(2));
                foreach(var step in fixture["scenarios"]![0]!["steps"]!.AsArray())store.Execute(step!["prepared"]!["effect"]!.ToJsonString(),"source-synthetic",1,Encoding.UTF8.GetBytes(fixture["originalText"]!.GetValue<string>()));
                string Snapshot()=>System.Text.Json.JsonSerializer.Serialize(new{
                    meta=raw.Rows("SELECT k,v FROM meta ORDER BY k"),
                    records=raw.Rows("SELECT kind,id,source,revision,generation,key_version,hex(payload) FROM records ORDER BY kind,id"),
                    cache=rawCache.Rows("SELECT kind,id,source,revision,generation,key_version,hex(payload) FROM records ORDER BY kind,id"),
                    nonces=raw.Rows("SELECT version,hex(nonce) FROM nonces ORDER BY version,nonce"),
                    media=Directory.GetFiles(Path.Combine(root,"Media")).Order().Select(path=>new{path,sha256=Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(path)))})
                });
                var before=Snapshot();bool rejected=false;
                try{store.Recover(Authority(100,"[{\"sourceId\":\"source-other\",\"sourceEpoch\":1},{\"sourceId\":\"source-synthetic\",\"sourceEpoch\":999,\"rowRevision\":"+invalid+"}]"));}catch(InvalidOperationException){rejected=true;}
                Check(rejected&&Snapshot()==before,"invalid authority unchanged: "+invalid);Check(store.Projections().Count==1,"invalid input preserved ready gate");Check(Encoding.UTF8.GetString(store.Original("source-synthetic"))==fixture["originalText"]!.GetValue<string>(),"invalid authority preserved original");
                store.Recover(Authority(3));store.Recover(Authority(4,"[{\"sourceId\":\"source-unknown\",\"sourceEpoch\":1}]"));Check(JsonNode.Parse(store.Tombstone("source-unknown")!)!["rowRevision"]!.GetValue<long>()==1,"omitted revision defaults to one");cases++;
            }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
        }
        return cases;
    }
    static async Task<int> CheckAuthorityReplayAfterErase(JsonObject fixture)
    {
        const string source="source-c3";
        const string owner="owner-synthetic";
        string Snapshot(int sequence,int rowRevision) => new JsonObject{
            ["schemaVersion"]=1,["policyVersion"]=1,["ownerId"]=owner,["confirmed"]=true,["sequence"]=sequence,
            ["tombstones"]=new JsonArray(new JsonObject{["sourceId"]=source,["sourceEpoch"]=2,["rowRevision"]=rowRevision})
        }.ToJsonString();
        void Reject(Action operation,string code)
        {
            try { operation(); }
            catch(InvalidOperationException error) when(error.Message==code) { return; }
            throw new InvalidOperationException("Expected "+code);
        }
        var scenario=fixture["c3Ingest"]!;
        var run=scenario["name"]!.GetValue<string>();
        var original=Encoding.UTF8.GetBytes(fixture["originalText"]!.GetValue<string>());
        var failures=new List<Exception>();
        foreach(var (count,legacy) in new[]{(1,false),(2,false),(1,true)}){
            var root=Path.Combine(Path.GetTempPath(),"memoed-c3-"+Guid.NewGuid());
            Directory.CreateDirectory(root);
            try {
                using var store=new ProtectedStore(root,owner);
                store.Recover("{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":2,\"tombstones\":[]}");
                int revision=legacy?1:7;
                var accepted=Snapshot(3,revision);
                if(legacy){
                    // Keep the completed snapshot metadata. The real erase
                    // below writes an authenticated legacy-shaped barrier.
                    store.Recover(accepted);
                    using var db=new SQLite(Path.Combine(root,"main.sqlite"));
                    db.Exec("DELETE FROM records WHERE kind='tombstone' AND id=?",source);
                }
                Check(await store.Journal(run,source,1).CommitAsync(0,scenario["begin"]!.ToJsonString()),"persist old generation work");
                foreach(var step in scenario["steps"]!.AsArray())
                    store.Execute(step!["prepared"]!["effect"]!.ToJsonString(),source,1,original);
                Check(store.Projections().Count==1,"fixture projection is searchable");
                string? marker;
                if(legacy)marker="{\"contentRevision\":1,\"rowRevision\":2,\"serverSequence\":null,\"sourceEpoch\":3,\"sourceId\":\"source-c3\"}";
                else{
                    store.Recover(accepted);
                    marker=store.Tombstone(source);
                    var fields=JsonNode.Parse(marker!)!;
                    Check(fields["sourceEpoch"]!.GetValue<long>()==2&&fields["rowRevision"]!.GetValue<long>()==7&&fields["serverSequence"]!.GetValue<long>()==3,"server marker setup");
                }
                for(int generation=2;generation<=count+1;generation++)Check(store.DeleteAll()==generation,"erase increments generation");
                var erasedMarker=store.Tombstone(source);
                store.Dispose();
                using var reopened=new ProtectedStore(root,owner);
                Reject(()=>reopened.Projections(),"SEARCH_NOT_READY");
                Reject(()=>reopened.Recover(Snapshot(2,revision)),"STALE_AUTHORITY");
                Reject(()=>reopened.Recover(Snapshot(3,revision+1)),"AUTHORITY_SNAPSHOT_CONFLICT");
                try { reopened.Recover(accepted); }
                catch(InvalidOperationException error) { throw new InvalidOperationException($"identical snapshot rejected; before={marker} after={erasedMarker}",error); }
                Check(marker==erasedMarker&&marker==reopened.Tombstone(source),"erase or recovery changed existing tombstone");
                Check(reopened.Source(source) is null&&reopened.StagedOriginal("original-c3") is null&&reopened.Projections().Count==0,"deleted content resurfaced");
                Reject(()=>reopened.Execute(scenario["steps"]![0]!["prepared"]!["effect"]!.ToJsonString(),source,1),"STALE_WORK_GENERATION");
                long currentGeneration=count+1;
                Check(await reopened.Journal(run,source,currentGeneration).LoadAsync(run) is null,"old journal resurfaced");
                Reject(()=>reopened.PutOriginal(source,"late-original",original),"SOURCE_REMOVED");
                foreach(var step in fixture["scenarios"]![7]!["steps"]!.AsArray())
                    reopened.Execute(step!["prepared"]!["effect"]!.ToJsonString(),"source-revoke",currentGeneration,original);
                Check(reopened.Projections().Select(row=>JsonNode.Parse(row)!["sourceId"]!.GetValue<string>()).SequenceEqual(new[]{"source-revoke"}),"new source is searchable");
                if(legacy){
                    Reject(()=>reopened.Recover(Snapshot(4,revision)),"STALE_TOMBSTONE");
                    Reject(()=>reopened.Projections(),"SEARCH_NOT_READY");
                    Check(marker==reopened.Tombstone(source),"stale snapshot changed the local barrier");
                }
            } catch(Exception error) { failures.Add(new InvalidOperationException($"C3 after {count} erase(s); legacy fixture={legacy}",error)); }
            finally { Directory.Delete(root,true); }
        }
        if(failures.Count>0)throw new AggregateException(failures);
        return 3;
    }

    public static async Task<int> Run(string[] args)
    {
        var fixture=JsonNode.Parse(File.ReadAllText(args[0]))!.AsObject();var scenarios=fixture["scenarios"]!.AsArray();
        int initializationChecks=0;
#if DEBUG
        initializationChecks=await InitializationChecks.Run();
#endif
        ProjectionSearchChecks.Run(fixture);
        await ContextStoreChecks.Run(args[0]);
#if DEBUG
        await ProtectionMeasurements.Run();
#endif
        int nonceChecks=await NonceReservationChecks.Run(fixture,args[0]);
        var root=Path.Combine(Path.GetTempPath(),"memoed-m101-native-"+Guid.NewGuid());Directory.CreateDirectory(root);
        int checks=initializationChecks+nonceChecks+await CheckAuthorityReplayAfterErase(fixture)+AuthorityInputChecks.Run()+CheckInvalidAuthorityRevision(fixture)+CheckMutationAborts(fixture)+await CheckAckGaps(fixture)+CheckInvalidMetadata();
        try {
            using var store=new ProtectedStore(root,"owner-synthetic");
            store.Recover("{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":0,\"tombstones\":[]}");
            async Task RunScenario(int index) {
                var scenario=scenarios[index]!;var begin=scenario["begin"]!;var source=begin["state"]!["source"]!["id"]!.GetValue<string>();var run=scenario["name"]!.GetValue<string>();
                var journal=store.Journal(run,source,store.Generation);
                Check(await journal.CommitAsync(0,begin.ToJsonString()),"initial journal CAS");
                foreach(var step in scenario["steps"]!.AsArray()) {
                    var prepared=step!["prepared"]!;var saved=JsonNode.Parse((await journal.LoadAsync(run))!)!;var revision=prepared["state"]!["revision"]!.GetValue<long>();
                    if(saved["state"]!["revision"]!.GetValue<long>()!=revision)Check(await journal.CommitAsync(saved["state"]!["revision"]!.GetValue<long>(),prepared.ToJsonString()),"prepared CAS");
                    var effect=prepared["effect"]!;var id=effect["id"]!.GetValue<string>();
                    Check(await journal.ClaimAsync(id,revision),"first claim");Check(!await journal.ClaimAsync(id,revision),"duplicate claim");
                    var result=store.Execute(effect.ToJsonString(),source,store.Generation,Encoding.UTF8.GetBytes(fixture["originalText"]!.GetValue<string>()));
                    Check(JsonNode.DeepEquals(JsonNode.Parse(result),step["event"]),"exact Core receipt fields");
                    await journal.RecordOutcomeAsync(effect.ToJsonString(),result);
                    Check(JsonNode.DeepEquals(JsonNode.Parse((await journal.LoadOutcomeAsync(id,effect["kind"]!.GetValue<string>()))!),JsonNode.Parse(result)),"durable outcome");
                    Check(await journal.CommitAsync(revision,step["next"]!.ToJsonString()),"completion CAS");
                }
            }
            await RunScenario(0);Check(store.Projections().Count==1,"ingest projection");checks++;
            var wrong=store.Journal("ingest-a","source-b",store.Generation);
            bool rejected=false;try{await wrong.LoadAsync("ingest-a");}catch(InvalidOperationException){rejected=true;}Check(rejected,"foreign journal load");checks++;
            await RunScenario(1);var source=JsonNode.Parse(store.Source("source-synthetic")!)!;
            Check(source["content"]!["body"]!.GetValue<string>()==fixture["originalText"]!.GetValue<string>()&&source["correction"]!["body"]!.GetValue<string>()=="수정된 합성 계획","separate original/correction");checks++;
            await RunScenario(2);Check(store.Projections().Count==0,"hide");await RunScenario(3);Check(store.Projections().Count==1,"unhide");checks++;
            await RunScenario(7);await RunScenario(8);Check(store.StagedOriginal("original-revoke") is null,"revoked original purged");checks++;
            await RunScenario(9);await RunScenario(10);await RunScenario(11);await RunScenario(12);
            var missing=JsonNode.Parse(store.Source("source-missing")!)!;Check(missing["status"]!.GetValue<string>()=="origin_missing"&&missing["original"]!["availability"]!.GetValue<string>()=="missing","missing origin stays missing");checks++;
            await RunScenario(5);var b=store.Source("source-delete");await RunScenario(4);
            Check(store.Source("source-delete")==b,"independent source preserved");checks++;
            var module=Process.GetCurrentProcess().Modules.Cast<ProcessModule>().Single(m=>m.ModuleName.Equals("winsqlite3.dll",StringComparison.OrdinalIgnoreCase));
            Check(Path.GetFullPath(module.FileName).Equals(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"winsqlite3.dll"),StringComparison.OrdinalIgnoreCase),"system SQLite module required");
            Console.WriteLine($"SQLite={store.SQLiteVersion}; moduleSHA256={Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(module.FileName)))}");checks++;
            var original=store.Original("source-delete");var canonical=store.Source("source-delete");store.Dispose();
            var cache=Path.Combine(root,"cache.sqlite");File.WriteAllBytes(cache,Encoding.UTF8.GetBytes("CORRUPTED_CACHE_ONLY"));
            using(var reopened=new ProtectedStore(root,"owner-synthetic")){
                Check(reopened.Original("source-delete").SequenceEqual(original)&&reopened.Source("source-delete")==canonical,"cache repair preserved canonical");checks++;
                bool closed=false;try{reopened.Projections();}catch(InvalidOperationException error)when(error.Message=="SEARCH_NOT_READY"){closed=true;}Check(closed,"cache repair starts gated");
                reopened.Recover("{\"schemaVersion\":1,\"policyVersion\":1,\"ownerId\":\"owner-synthetic\",\"confirmed\":true,\"sequence\":0,\"tombstones\":[]}");
                Check(reopened.Projections().Count==2,"cache rebuilt");checks++;
                using(var peer=new ProtectedStore(root,"owner-synthetic")){
                    bool busy=false;try{reopened.DeleteAll();}catch(InvalidOperationException error)when(error.Message=="STORE_PEERS_STILL_OPEN"){busy=true;}Check(busy&&peer.Generation==2,"peer prevents physical erase");
                    bool fenced=false;try{peer.Source("source-delete");}catch(InvalidOperationException error)when(error.Message=="ERASE_PENDING"){fenced=true;}Check(fenced,"pending barrier fences peer");checks++;
                }
                Check(reopened.DeleteAll()==2&&reopened.Generation==2,"erase generation");Check(reopened.Source("source-delete") is null&&reopened.Tombstone("source-delete") is not null,"erase barrier");checks++;
                bool removed=false;try{reopened.PutOriginal("source-delete","late-original",original);}catch(InvalidOperationException error)when(error.Message=="SOURCE_REMOVED"){removed=true;}Check(removed,"no resurrection");checks++;
            }
            using(var after=new ProtectedStore(root,"owner-synthetic")){Check(after.Generation==2&&after.Tombstone("source-delete") is not null,"erase survives reopen");}checks++;
            var before=Directory.GetFiles(root,"*.sqlite").ToDictionary(p=>p,p=>File.ReadAllBytes(p));
            foreach(var keyfile in Directory.GetFiles(Path.Combine(root,"Keys"),"v1.key",SearchOption.AllDirectories))File.Delete(keyfile);
            bool keyMissing=false;try{using var absent=new ProtectedStore(root,"owner-synthetic");}catch(InvalidOperationException error)when(error.Message=="KEY_MISSING"){keyMissing=true;}Check(keyMissing,"key loss rejects");
            // SQLite may checkpoint metadata on close; ciphertext file must remain.
            Check(before.Keys.All(File.Exists),"key loss deleted database");checks++;
            Console.WriteLine($"Native Windows system SQLite/DPAPI: {checks} checks; OS={System.Runtime.InteropServices.RuntimeInformation.OSDescription}; physical backup recovery not established");return 0;
        } finally { if(Directory.Exists(root))Directory.Delete(root,true); }
    }
}
