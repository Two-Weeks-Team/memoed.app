#if DEBUG
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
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
                    repeated+=mediaCalls;
                }
            }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
        }
        await RunPostCommitFault();
        CheckPrivateAclAcrossOpenAndErase();
        CheckReplacedKeyDirectoryAcl();
        Require(repeated==0,"C4 unrelated operations reapplied Media protection");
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
            Require(returned&&!fired&&error is null,"an unrelated protection pass affected journal commit");
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }

    static void CheckPrivateAclAcrossOpenAndErase()
    {
        var root=Path.Combine(Path.GetTempPath(),"memoed-c4-acl-"+Guid.NewGuid());
        using var identity=WindowsIdentity.GetCurrent();
        var owner=identity.User??throw new InvalidOperationException("missing Windows user identity");
        void Private(FileSystemSecurity rules,string name){
            Require(owner.Equals(rules.GetOwner(typeof(SecurityIdentifier))),"wrong ACL owner: "+name);
            var access=rules.GetAccessRules(true,true,typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
            Require(access.Length>0&&access.All(rule=>rule.IdentityReference.Equals(owner)&&rule.AccessControlType==AccessControlType.Allow),"unexpected ACL principal: "+name);
            Require(access.Any(rule=>(rule.FileSystemRights&FileSystemRights.FullControl)==FileSystemRights.FullControl),"owner missing full control: "+name);
        }
        void CheckDatabases(){
            foreach(var name in new[]{"main.sqlite","main.sqlite-wal","main.sqlite-shm","cache.sqlite","cache.sqlite-wal","cache.sqlite-shm"})
                Private(new FileInfo(Path.Combine(root,name)).GetAccessControl(),name);
        }
        try{
            var media=Path.Combine(root,"Media");
            string blob;
            var body="synthetic"u8.ToArray();
            using(var seed=new ProtectedStore(root,Owner)){
                seed.PutOriginal(Source,"original-c4",body);
                blob=Directory.GetFiles(media,"*.blob").Single();
                Private(new DirectoryInfo(root).GetAccessControl(),"root");
                Private(new DirectoryInfo(media).GetAccessControl(),"Media");
                Private(new FileInfo(blob).GetAccessControl(),"original");
                foreach(var file in Directory.GetFiles(Path.Combine(root,"Keys"),"*.key",SearchOption.AllDirectories))
                    Private(new FileInfo(file).GetAccessControl(),"key file");
                CheckDatabases();
            }
            var info=new FileInfo(blob);
            var prior=info.GetAccessControl();
            prior.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.WorldSid,null),FileSystemRights.ReadData,AccessControlType.Allow));
            info.SetAccessControl(prior);
            using var store=new ProtectedStore(root,Owner);
            Private(info.GetAccessControl(),"reopened original");
            Require(store.StagedOriginal("original-c4")!.SequenceEqual(body),"reopen lost original");
            store.DeleteAll();
            Require(!File.Exists(blob),"full erase retained original");
            CheckDatabases();
        }finally{if(Directory.Exists(root))Directory.Delete(root,true);}
    }

    static void CheckReplacedKeyDirectoryAcl()
    {
        var parent=Path.Combine(Path.GetTempPath(),"memoed-c4-key-acl-"+Guid.NewGuid());
        var root=Path.Combine(parent,"keys");
        var saved=Path.Combine(parent,"saved");
        var keys=new KeyStore(root,"synthetic-c4");
        try{
            CryptographicOperations.ZeroMemory(keys.Key(1,true));
            Directory.Move(root,saved);
            bool missing=false;
            try{CryptographicOperations.ZeroMemory(keys.Key(1,false));}
            catch(InvalidOperationException error) when(error.Message=="KEY_MISSING"){missing=true;}
            Require(missing,"missing key namespace was silently recreated");

            var replacement=Directory.CreateDirectory(root);
            File.Copy(Path.Combine(saved,"v1.key"),Path.Combine(root,"v1.key"));
            var world=new SecurityIdentifier(WellKnownSidType.WorldSid,null);
            var broad=replacement.GetAccessControl();
            broad.AddAccessRule(new FileSystemAccessRule(world,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
            replacement.SetAccessControl(broad);
            CryptographicOperations.ZeroMemory(keys.Key(1,false));
            using var identity=WindowsIdentity.GetCurrent();
            var owner=identity.User??throw new InvalidOperationException("missing Windows user identity");
            var acl=replacement.GetAccessControl();
            var access=acl.GetAccessRules(true,true,typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
            bool ownerOnly=owner.Equals(acl.GetOwner(typeof(SecurityIdentifier)))&&access.Length>0&&
                access.All(rule=>rule.IdentityReference.Equals(owner)&&rule.AccessControlType==AccessControlType.Allow);
            Console.WriteLine($"C4_KEY_NAMESPACE missingGuard={missing} restoredOwnerOnly={ownerOnly}");
            Require(ownerOnly,"restored key namespace retained an unexpected ACL principal");
            CryptographicOperations.ZeroMemory(keys.Key(2,true));
            var newFile=new FileInfo(Path.Combine(root,"v2.key")).GetAccessControl();
            Require(newFile.GetAccessRules(true,true,typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().All(rule=>rule.IdentityReference.Equals(owner)),"new key has an unexpected ACL principal");
        }finally{if(Directory.Exists(parent))Directory.Delete(parent,true);}
    }
}
#endif
