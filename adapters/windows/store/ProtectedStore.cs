using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Encodings.Web;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed partial class ProtectedStore : IDisposable
{
    private const int DefaultProtectedPayloadBytes = 64 * 1024 * 1024;
    internal static readonly JsonSerializerOptions JsonOptions=new(){Encoder=JavaScriptEncoder.UnsafeRelaxedJsonEscaping};
    internal static JsonObject Object(string json)=>JsonNode.Parse(json)?.AsObject()??throw new InvalidOperationException("INVALID_JSON");
    internal static string Canonical(JsonNode? value)=>value switch {JsonObject o=>"{"+string.Join(",",o.OrderBy(x=>x.Key,StringComparer.Ordinal).Select(x=>JsonSerializer.Serialize(x.Key,JsonOptions)+":"+Canonical(x.Value)))+"}",JsonArray a=>"["+string.Join(",",a.Select(Canonical))+"]",null=>"null",_=>value.ToJsonString(JsonOptions)};
    internal static string Hash(byte[] data)=>Convert.ToHexStringLower(SHA256.HashData(data));
    internal static void Require(bool condition,string code){if(!condition)throw new InvalidOperationException(code);}
    internal static string Opaque(string value){Require(System.Text.RegularExpressions.Regex.IsMatch(value,"\\A[A-Za-z0-9._:-]{1,256}\\z"),"INVALID_OPAQUE_ID");return value;}
    internal static JsonObject? Version(JsonObject? s)=>s is null?null:new(){["rowRevision"]=s["rowRevision"]?.DeepClone(),["contentRevision"]=s["contentRevision"]?.DeepClone(),["sourceEpoch"]=s["sourceEpoch"]?.DeepClone()};
    internal static bool Removed(JsonObject s)=>s["status"]?.GetValue<string>() is "deleted" or "access_revoked";
    internal static readonly string[] PurgeScopes=["original","derived_text","evidence","index","artifacts","corrections","temporary","journal","notifications"];
    internal static bool Same(JsonNode? a,JsonNode? b)=>JsonNode.DeepEquals(a,b);
    private sealed record Row(string Kind,string Id,string Source,long Revision,long Generation,int KeyVersion,byte[] Nonce,byte[] Ciphertext,byte[] Tag);
    private readonly object serial=new();
    private SQLite db=null!;
    private StoreLease? lease;
    private readonly KeyStore keys;
    private readonly Stack<byte[]> noncePool=new();
    private int writeKey;
    private bool ready,closed;
    public string Root {get;}
    public string OwnerId {get;}
    public string SQLiteVersion=>SQLite.Version;
    public ProtectedStore(string root,string ownerId)
    {
        Require(OperatingSystem.IsWindowsVersionAtLeast(10,0,26100),"WINDOWS_BUILD_26100_REQUIRED");
        Root=Path.GetFullPath(root);OwnerId=Opaque(ownerId);Directory.CreateDirectory(Root);KeyStore.ProtectPath(Root);
        Directory.CreateDirectory(Path.Combine(Root,"Media"));KeyStore.ProtectPath(Path.Combine(Root,"Media"));
        try {
            lease=new StoreLease(Root);db=new SQLite(Path.Combine(Root,"main.sqlite"));
            db.Exec("PRAGMA journal_mode=WAL");db.Exec("PRAGMA secure_delete=ON");db.Exec("PRAGMA synchronous=FULL");db.Exec("PRAGMA temp_store=MEMORY");db.Exec("PRAGMA busy_timeout=5000");
            // Publish the canonical schema with the initial identity and sentinel.
            db.Exec("BEGIN IMMEDIATE");
            try {
                var tables=db.Rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").Select(x=>(string)x[0]!).ToHashSet();Require(tables.Count==0||tables.SetEquals(["meta","records","nonces"]),"UNSUPPORTED_STORE_SCHEMA");
                db.Exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)");
                db.Exec("CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))");
                db.Exec("CREATE TABLE IF NOT EXISTS nonces(version INTEGER NOT NULL,nonce BLOB NOT NULL,PRIMARY KEY(version,nonce))");Require(db.Rows("PRAGMA main.quick_check")[0][0] as string=="ok","CANONICAL_DATABASE_CORRUPT");
                bool initialized=Meta("schema") is not null;
                if(!initialized){Require(Count("SELECT count(*) FROM records")==0&&!Directory.EnumerateFileSystemEntries(Path.Combine(Root,"Media")).Any()&&!File.Exists(Path.Combine(Root,"cache.sqlite")),"STORE_METADATA_MISSING");foreach(var (k,v) in new Dictionary<string,string>{{"schema","1"},{"policy","1"},{"owner",OwnerId},{"storeID",Guid.NewGuid().ToString()},{"generation","1"},{"activeKey","1"},{"sequence","0"},{"ready","0"},{"deleting","0"}})SetMeta(k,v);}
                Require(Meta("schema")=="1"&&Meta("policy")=="1"&&Meta("owner")==OwnerId,"UNSUPPORTED_SCHEMA_OR_OWNER");
                Require(Guid.TryParseExact(Meta("storeID"),"D",out _),"INVALID_STORE_ID");
                keys=new KeyStore(Path.Combine(Root,"Keys",Meta("storeID")!),"co.twoweeks.memoed.store."+Meta("storeID")+"."+OwnerId);
                var key=keys.Key(ActiveKey,!initialized);CryptographicOperations.ZeroMemory(key);
                if(!initialized){writeKey=ActiveKey;var nonce=RandomNumberGenerator.GetBytes(12);db.Exec("INSERT INTO nonces VALUES(?,?)",writeKey,nonce);noncePool.Push(nonce);Put("sentinel","store","store",1,Encoding.UTF8.GetBytes("memoed-protected-store-v1"));noncePool.Clear();}
                Require(Encoding.UTF8.GetString(Read("sentinel","store")??[])=="memoed-protected-store-v1","STORE_AUTHENTICATION_FAILED");SetMeta("ready","0");db.Exec("COMMIT");
            }catch{db.Exec("ROLLBACK");throw;}
            try{PrepareCache();}
            catch(InvalidOperationException error) when(error.Message=="CACHE_CORRUPT"||error.Message is "SQLITE_PREPARE_26" or "SQLITE_PREPARE_11" or "SQLITE_STEP_26" or "SQLITE_STEP_11"){
                lease!.Exclusive();try{if(db.Rows("PRAGMA database_list").Any(x=>x[1] as string=="cache"))db.Exec("DETACH DATABASE cache");foreach(var suffix in new[]{"","-wal","-shm","-journal"})File.Delete(Path.Combine(Root,"cache.sqlite"+suffix));PrepareCache();}finally{lease.Shared();}
            }
            ProtectExistingFiles();
        } catch {try{db?.Dispose();}finally{lease?.Dispose();}throw;}
    }
    private void PrepareCache(){
        db.Exec("ATTACH DATABASE ? AS cache",Path.Combine(Root,"cache.sqlite"));Require(db.Rows("PRAGMA cache.journal_mode=WAL")[0][0] as string=="wal","WAL_UNAVAILABLE");db.Exec("PRAGMA cache.secure_delete=ON");db.Exec("PRAGMA cache.synchronous=FULL");
        var tables=db.Rows("SELECT name FROM cache.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").Select(x=>(string)x[0]!).ToHashSet();Require(tables.Count==0||tables.SetEquals(["records"]),"CACHE_CORRUPT");
        db.Exec("CREATE TABLE IF NOT EXISTS cache.records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))");
        Require(db.Rows("PRAGMA cache.table_info(records)").Select(x=>(string)x[1]!).SequenceEqual(["kind","id","source","revision","generation","key_version","payload"])&&db.Rows("PRAGMA cache.quick_check")[0][0] as string=="ok","CACHE_CORRUPT");
    }
    public void Dispose(){lock(serial){if(closed)return;ready=false;db.Dispose();lease?.Dispose();closed=true;}}
    private void ProtectExistingFiles(){foreach(var path in Directory.EnumerateFileSystemEntries(Root))KeyStore.ProtectPath(path);foreach(var path in Directory.EnumerateFiles(Path.Combine(Root,"Media")))KeyStore.ProtectPath(path);}
    private void ProtectReopenedDatabases()
    {
        foreach(string name in new[]{"main.sqlite","cache.sqlite"}){
            var database=Path.Combine(Root,name);
            KeyStore.ProtectPath(database);
            foreach(string suffix in new[]{"-wal","-shm","-journal"}){
                var sidecar=database+suffix;
                if(File.Exists(sidecar))KeyStore.ProtectPath(sidecar);
            }
        }
    }
    internal string? Meta(string key)=>db.Rows("SELECT v FROM meta WHERE k=?",key).FirstOrDefault()?[0] as string;
    private void SetMeta(string key,string value)=>db.Exec("INSERT OR REPLACE INTO meta VALUES(?,?)",key,value);
    private int ActiveKey=>int.Parse(Meta("activeKey")!);
    private long GenerationLocked=>long.Parse(Meta("generation")!);
    public long Generation{get{lock(serial){Require(!closed,"STORE_CLOSED");lease!.AssertHeld();return GenerationLocked;}}}
    private long Count(string query,params object[] args)=>(long)db.Rows(query,args)[0][0]!;
    private void CheckGeneration(long generation)=>Require(generation>0&&generation==GenerationLocked,"STALE_WORK_GENERATION");
    private T Write<T>(Func<T> action,bool allowDeleting=false,int reservationCount=0)
    {
        lock(serial){
            Require(!closed,"STORE_CLOSED");lease!.AssertHeld();db.Exec("BEGIN IMMEDIATE");
            try{
                Require(allowDeleting||Meta("deleting")!="1","ERASE_PENDING");
                writeKey=ActiveKey;
                if(reservationCount>0){
                    // Commit before sealing so a rollback or orphaned file cannot free a used nonce.
                    for(int i=0;i<reservationCount;i++){
                        var nonce=RandomNumberGenerator.GetBytes(12);
                        db.Exec("INSERT INTO nonces VALUES(?,?)",writeKey,nonce);
                        noncePool.Push(nonce);
                    }
                    db.Exec("COMMIT");db.Exec("BEGIN IMMEDIATE");
                    Require(allowDeleting||Meta("deleting")!="1","ERASE_PENDING");
                    Require(ActiveKey==writeKey,"KEY_VERSION_CONFLICT");
                }
                var result=action();
                // Seal pops before use. Only this call's unused reservations can be removed.
                foreach(var nonce in noncePool)db.Exec("DELETE FROM nonces WHERE version=? AND nonce=?",writeKey,nonce);
                db.Exec("COMMIT");return result;
            }catch{try{db.Exec("ROLLBACK");}catch{}throw;}
            finally{noncePool.Clear();}
        }
    }
    private T ReadTransaction<T>(Func<T> action){lock(serial){Require(!closed,"STORE_CLOSED");lease!.AssertHeld();db.Exec("BEGIN IMMEDIATE");try{Require(Meta("deleting")!="1","ERASE_PENDING");var result=action();db.Exec("COMMIT");return result;}catch{db.Exec("ROLLBACK");throw;}}}
    private byte[] Identity(Row r)=>Encoding.UTF8.GetBytes(Canonical(new JsonObject{["format"]=1,["ownerId"]=OwnerId,["kind"]=r.Kind,["id"]=r.Id,["sourceId"]=r.Source,["rowRevision"]=r.Revision,["generation"]=r.Generation,["keyVersion"]=r.KeyVersion}));
    private Row Seal(string kind,string id,string source,long revision,byte[] payload,int maxBytes=DefaultProtectedPayloadBytes)
    {
        Opaque(id);Opaque(source);Require(revision>0&&payload.Length<=maxBytes&&noncePool.Count>0,"INVALID_PAYLOAD_OR_NONCE_RESERVATION");
        var r=new Row(kind,id,source,revision,GenerationLocked,writeKey,noncePool.Pop(),new byte[payload.Length],new byte[16]);var key=keys.Key(r.KeyVersion,false);
        try{using var aes=new AesGcm(key,16);aes.Encrypt(r.Nonce,payload,r.Ciphertext,r.Tag,Identity(r));return r;}finally{CryptographicOperations.ZeroMemory(key);}
    }
    private byte[] Unseal(Row row){Require(row.Nonce.Length==12&&Count("SELECT count(*) FROM nonces WHERE version=? AND nonce=?",row.KeyVersion,row.Nonce)==1,"NONCE_LEDGER_MISSING");var key=keys.Key(row.KeyVersion,false);try{var plain=new byte[row.Ciphertext.Length];using var aes=new AesGcm(key,16);aes.Decrypt(row.Nonce,row.Ciphertext,row.Tag,plain,Identity(row));return plain;}finally{CryptographicOperations.ZeroMemory(key);}}
    private void Save(Row row,bool cache=false)=>db.Exec($"INSERT OR REPLACE INTO {(cache?"cache":"main")}.records VALUES(?,?,?,?,?,?,?)",row.Kind,row.Id,row.Source,row.Revision,row.Generation,row.KeyVersion,JsonSerializer.SerializeToUtf8Bytes(row));
    private void Put(string kind,string id,string source,long revision,byte[] payload,bool cache=false)=>Save(Seal(kind,id,source,revision,payload),cache);
    private void PutObject(string kind,string id,string source,long revision,JsonObject value,bool cache=false)=>Put(kind,id,source,revision,Encoding.UTF8.GetBytes(Canonical(value)),cache);
    private Row? Stored(string kind,string id,bool cache=false)
    {
        var raw=db.Rows($"SELECT source,revision,generation,key_version,payload FROM {(cache?"cache":"main")}.records WHERE kind=? AND id=?",kind,id).FirstOrDefault();if(raw is null)return null;
        var row=JsonSerializer.Deserialize<Row>((byte[])raw[4]!)!;Require(row.Kind==kind&&row.Id==id&&row.Source==(string)raw[0]!&&row.Revision==(long)raw[1]!&&row.Generation==(long)raw[2]!&&row.KeyVersion==(long)raw[3]!,"RECORD_BINDING_FAILED");return row;
    }
    private byte[]? Read(string kind,string id,bool cache=false){var row=Stored(kind,id,cache);return row is null?null:Unseal(row);}
    internal JsonObject? ReadObject(string kind,string id){var value=Read(kind,id);return value is null?null:Object(Encoding.UTF8.GetString(value));}
    internal string? RecordSource(string kind,string id)=>Stored(kind,id)?.Source;
    private (Row Envelope, JsonObject Source)? SourceMetadataLocked(string id)
    {
        Opaque(id);
        var row = Stored("source", id);
        if (row is null) return null;
        var source = Object(Encoding.UTF8.GetString(Unseal(row)));
        Require((string?)source["ownerId"] == OwnerId && (string?)source["id"] == id, "FOREIGN_SOURCE");
        Require(row.Source == id && (long?)source["rowRevision"] == row.Revision, "RECORD_BINDING_FAILED");
        return (row, source);
    }
    private JsonObject MaterializedSourceLocked((Row Envelope, JsonObject Source) metadata)
    {
        var (row, source) = metadata;
        Require(row.Generation == GenerationLocked, "RECORD_BINDING_FAILED");
        JsonObject? Layer(string kind)
        {
            var layer = Stored(kind, row.Id);
            if (layer is null) return null;
            Require(layer.Source == row.Source && layer.Revision == row.Revision &&
                layer.Generation == row.Generation, "RECORD_BINDING_FAILED");
            return Object(Encoding.UTF8.GetString(Unseal(layer)));
        }
        source["content"] = Layer("interpretation");
        source["correction"] = Layer("correction");
        return source;
    }
    internal JsonObject? SourceLocked(string id) =>
        SourceMetadataLocked(id) is { } metadata ? MaterializedSourceLocked(metadata) : null;
    private JsonObject? TombstoneLocked(string id)=>ReadObject("tombstone",id);
    public string? Tombstone(string id)=>ReadTransaction(()=>TombstoneLocked(Opaque(id))?.ToJsonString(JsonOptions));
    public string? Source(string id)=>ReadTransaction(()=>{var source=SourceLocked(id);return source is not null&&TombstoneLocked(id) is not null&&!Removed(source)?null:source?.ToJsonString(JsonOptions);});
    public string Authority(string id,long missingEpoch,long nowMs)=>ReadTransaction(()=>{var source=SourceMetadataLocked(id)?.Source;var marker=TombstoneLocked(id);return Canonical(new JsonObject{["ownerId"]=OwnerId,["sourceId"]=id,["rowRevision"]=marker?["rowRevision"]?.DeepClone()??source?["rowRevision"]?.DeepClone()??JsonValue.Create(0),["contentRevision"]=marker?["contentRevision"]?.DeepClone()??source?["contentRevision"]?.DeepClone()??JsonValue.Create(0),["sourceEpoch"]=marker?["sourceEpoch"]?.DeepClone()??source?["sourceEpoch"]?.DeepClone()??JsonValue.Create(missingEpoch),["deleted"]=marker is not null||(source is not null&&Removed(source)),["observedAtMs"]=nowMs});});
    private string MediaFile(string handle)=>Path.Combine(Root,"Media",Hash(Encoding.UTF8.GetBytes(handle))+".blob");
    private byte[]? OriginalLocked(string handle){var descriptor=Stored("media",handle);if(descriptor is null)return null;var row=JsonSerializer.Deserialize<Row>(File.ReadAllBytes(MediaFile(handle)))!;Require(row.Kind=="original"&&row.Id==handle&&row.Source==descriptor.Source,"FOREIGN_ORIGINAL");return Unseal(row);}
    private void Stage(string source,string handle,byte[] data,int maxBytes=DefaultProtectedPayloadBytes)
    {
        Opaque(source);Opaque(handle);Require(data.Length>0,"INVALID_ORIGINAL");var existing=SourceLocked(source);Require(TombstoneLocked(source) is null&&(existing is null||!Removed(existing)),"SOURCE_REMOVED");
        var prior=Stored("media",handle);if(prior is not null){Require(prior.Source==source&&OriginalLocked(handle)!.SequenceEqual(data),"ORIGINAL_CONFLICT");return;}
        var sealedRow=Seal("original",handle,source,1,data,maxBytes);var temporary=Path.Combine(Root,"Media",Guid.NewGuid()+".tmp");
        using(var stream=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)){KeyStore.ProtectPath(temporary);stream.Write(JsonSerializer.SerializeToUtf8Bytes(sealedRow));stream.Flush(true);}
        File.Move(temporary,MediaFile(handle),true);KeyStore.ProtectPath(MediaFile(handle));
        PutObject("media",handle,source,1,new(){["sha256"]=Hash(data),["bytes"]=data.Length});
    }
    public byte[]? StagedOriginal(string handle)=>ReadTransaction(()=>{Opaque(handle);var descriptor=Stored("media",handle);Require(descriptor is null||TombstoneLocked(descriptor.Source) is null,"SOURCE_REMOVED");return OriginalLocked(handle);});
    public void PutOriginal(string source,string handle,byte[] data)=>Write(()=>{Stage(source,handle,data);return true;},reservationCount:2);
    public byte[] Original(string sourceId)=>ReadTransaction(()=>{var source=SourceLocked(sourceId);Require(TombstoneLocked(sourceId) is null&&source is not null&&!Removed(source),"ORIGINAL_UNAVAILABLE");var original=source!["original"]!.AsObject();Require(original["availability"]!.GetValue<string>()=="local","ORIGINAL_UNAVAILABLE");var handle=original["handle"]!.GetValue<string>();Require(Stored("media",handle)?.Source==sourceId,"FOREIGN_ORIGINAL");var data=OriginalLocked(handle);Require(data is not null&&data.Length==original["bytes"]!.GetValue<int>()&&Hash(data)==original["sha256"]!.GetValue<string>(),"ORIGINAL_INTEGRITY_FAILED");return data!;});
    public string Execute(string effect,string sourceId,long generation,byte[]? originalBytes=null)
    {
        JsonObject? parsed=null;
        // Keep invalid-input errors inside the normal Store and generation guards.
        try{parsed=Object(effect);}
        catch(Exception error) when(error is JsonException or InvalidOperationException or ArgumentNullException){}
        var requestedKind=parsed?["kind"] is JsonValue value&&value.TryGetValue<string>(out var name)?name:null;
        string Perform()=>ExecuteLocked(parsed,effect,sourceId,generation,originalBytes);
        return requestedKind switch {
            "query_receipt"=>ReadTransaction(Perform),
            "stage_original"=>Write(Perform,reservationCount:3), // Original, descriptor, receipt.
            "commit_source"=>Write(Perform,reservationCount:6), // Source, interpretation, correction, outbox, tombstone, receipt.
            "apply_index"=>Write(Perform,reservationCount:3), // Projection seed, projection, receipt.
            _=>Write(Perform)
        };
    }
    private string ExecuteLocked(JsonObject? parsed,string effect,string sourceId,long generation,byte[]? originalBytes)
    {
        CheckGeneration(generation);Opaque(sourceId);var e=parsed??Object(effect);var kind=e["kind"]!.GetValue<string>();var key=Opaque(e["idempotencyKey"]!.GetValue<string>());var id=Opaque(e["id"]!.GetValue<string>());
        if(kind=="query_receipt"){
            var target=e["targetKey"]!.GetValue<string>();var saved=ReadObject("receipt",target);Require(RecordSource("receipt",target) is null||RecordSource("receipt",target)==sourceId,"FOREIGN_RECEIPT");
            if(saved is not null)Require(saved["attemptIds"]!.AsArray().Any(x=>x!.GetValue<string>()==e["targetId"]!.GetValue<string>()),"FOREIGN_RECEIPT_TARGET");
            return Canonical(saved is null?new JsonObject{["type"]="receipt_absent",["effectId"]=id}:new JsonObject{["type"]="receipt_found",["effectId"]=id,["receipt"]=saved["receipt"]!.DeepClone()});
        }
        var intent=e.DeepClone().AsObject();intent.Remove("id");var fingerprint=Hash(Encoding.UTF8.GetBytes(Canonical(new JsonObject{["sourceId"]=sourceId,["effect"]=intent})));
        var prior=ReadObject("receipt",key);if(prior is not null){Require(RecordSource("receipt",key)==sourceId&&prior["fingerprint"]!.GetValue<string>()==fingerprint,"IDEMPOTENCY_CONFLICT");var attempts=prior["attemptIds"]!.AsArray();if(!attempts.Any(x=>x!.GetValue<string>()==id)){attempts.Add(id);PutObject("receipt",key,sourceId,1,prior);}return Canonical(new JsonObject{["type"]="receipt",["effectId"]=id,["receipt"]=prior["receipt"]!.DeepClone()});}
        string rid="r:"+Hash(Encoding.UTF8.GetBytes(key));JsonObject receipt;
        if(kind=="stage_original"){
            var original=e["original"]!.AsObject();var handle=original["handle"]!.GetValue<string>();var data=originalBytes??OriginalLocked(handle);
            Require(data is not null&&data.Length==original["bytes"]!.GetValue<int>()&&Hash(data)==original["sha256"]!.GetValue<string>(),"ORIGINAL_INTEGRITY_FAILED");Stage(sourceId,handle,data!);
            receipt=new(){["kind"]="original_staged",["sha256"]=original["sha256"]!.DeepClone(),["bytes"]=data!.Length,["handle"]=handle,["receiptId"]=rid};
        }else if(kind=="commit_source"){
            var source=e["source"]!.AsObject();var outbox=e["outbox"]!.AsObject();Require(source["id"]!.GetValue<string>()==sourceId&&source["ownerId"]!.GetValue<string>()==OwnerId&&source["schemaVersion"]!.GetValue<int>()==1&&outbox["sourceId"]!.GetValue<string>()==sourceId,"FOREIGN_SOURCE");
            foreach(var field in new[]{"rowRevision","contentRevision","sourceEpoch"})Require(source[field]!.GetValue<long>() is >0 and <=9_007_199_254_740_991,"INVALID_REVISION");
            foreach(var field in new[]{"source","outbox"}){var exact=e[field+"Json"]!.GetValue<string>();Require(Same(JsonNode.Parse(exact),e[field])&&Hash(Encoding.UTF8.GetBytes(exact))==e[field+"Sha256"]!.GetValue<string>(),"EXACT_UTF8_HASH_MISMATCH");}
            var before=SourceMetadataLocked(sourceId)?.Source;Require(TombstoneLocked(sourceId) is null,"SOURCE_REMOVED");Require(Same(Version(before),e["baseVersion"])&&Same(Version(source),outbox["version"]),"SOURCE_CAS_CONFLICT");Require(before is null||!Removed(before),"SOURCE_REMOVED");
            if(source["original"] is JsonObject original&&original["availability"]!.GetValue<string>()=="local"){var handle=original["handle"]!.GetValue<string>();var data=OriginalLocked(handle);Require(RecordSource("media",handle)==sourceId&&data is not null&&Hash(data)==original["sha256"]!.GetValue<string>()&&data.Length==original["bytes"]!.GetValue<int>(),"ORIGINAL_MISSING");}
            long revision=source["rowRevision"]!.GetValue<long>();var metadata=source.DeepClone().AsObject();metadata["content"]=null;metadata["correction"]=null;PutObject("source",sourceId,sourceId,revision,metadata);
            foreach(var (field,type) in new[]{("content","interpretation"),("correction","correction")}){if(source[field] is JsonObject value)PutObject(type,sourceId,sourceId,revision,value);else db.Exec("DELETE FROM records WHERE kind=? AND id=?",type,sourceId);}
            Put("outbox",key,sourceId,revision,Encoding.UTF8.GetBytes(e["outboxJson"]!.GetValue<string>()));
            if(Removed(source)){
                PutObject("tombstone",sourceId,sourceId,revision,new(){["sourceId"]=sourceId,["rowRevision"]=revision,["contentRevision"]=source["contentRevision"]!.DeepClone(),["sourceEpoch"]=source["sourceEpoch"]!.DeepClone(),["serverSequence"]=null});
                PurgeQuestionRowsLocked(sourceId);
            }
            db.Exec("DELETE FROM cache.records WHERE source=?",sourceId);
            receipt=new(){["kind"]="source_committed",["sourceSha256"]=e["sourceSha256"]!.DeepClone(),["outboxSha256"]=e["outboxSha256"]!.DeepClone(),["version"]=Version(source),["receiptId"]=rid};
        }else if(kind=="apply_index"){
            var source=SourceLocked(sourceId);Require(e["sourceId"]!.GetValue<string>()==sourceId&&source is not null&&Same(Version(source),e["version"]),"STALE_PROJECTION");var projection=e["projection"]!.AsObject();var exact=e["projectionJson"]!.GetValue<string>();Require(Same(JsonNode.Parse(exact),projection)&&Hash(Encoding.UTF8.GetBytes(exact))==e["projectionSha256"]!.GetValue<string>()&&projection["sourceId"]!.GetValue<string>()==sourceId&&Same(Version(source),Version(projection)),"EXACT_UTF8_HASH_MISMATCH");
            db.Exec("DELETE FROM cache.records WHERE source=?",sourceId);
            if(Removed(source!)){Require(e["removeOriginal"]!.GetValue<bool>()&&e["purgeScopes"]!.AsArray().Select(x=>x!.GetValue<string>()).SequenceEqual(PurgeScopes),"INCOMPLETE_PURGE_SCOPE");PurgeLocked(sourceId);}else{Require(!e["removeOriginal"]!.GetValue<bool>(),"INVALID_PURGE");Put("projection_seed",sourceId,sourceId,source!["rowRevision"]!.GetValue<long>(),Encoding.UTF8.GetBytes(exact));if(projection["indexable"]!.GetValue<bool>())Put("projection",sourceId,sourceId,source["rowRevision"]!.GetValue<long>(),Encoding.UTF8.GetBytes(exact),true);}
            db.Exec("DELETE FROM records WHERE kind='outbox' AND source=?",sourceId);receipt=new(){["kind"]="index_applied",["projectionSha256"]=e["projectionSha256"]!.DeepClone(),["version"]=e["version"]!.DeepClone(),["receiptId"]=rid,["purgedScopes"]=e["purgeScopes"]!.DeepClone()};
        }else throw new InvalidOperationException("UNSUPPORTED_SOURCE_EFFECT");
        PutObject("receipt",key,sourceId,1,new(){["fingerprint"]=fingerprint,["receipt"]=receipt.DeepClone(),["attemptIds"]=new JsonArray(id)});
        return Canonical(new JsonObject{["type"]="receipt",["effectId"]=id,["receipt"]=receipt});
    }
    private List<(string Kind,string Id)> RecordKeys(string where,params object[] args)=>db.Rows("SELECT kind,id FROM records WHERE "+where,args).Select(x=>((string)x[0]!, (string)x[1]!)).ToList();
    private void PurgeLocked(string sourceId)
    {
        if(Meta("deleting")!="1")PurgeQuestionRowsLocked(sourceId);
        Require(Count("SELECT count(*) FROM records WHERE kind='notification' AND source=?",sourceId)==0,"NOTIFICATION_CANCELLATION_REQUIRED");
        var controls=RecordKeys("kind='journal' AND source=?",sourceId).Select(x=>(x.Id,Value:ReadObject(x.Kind,x.Id)!)).Where(x=>SourceJournal.TombstoneJournal(x.Value,sourceId)).ToDictionary(x=>x.Id,x=>x.Value);
        var effects=controls.Values.SelectMany(SourceJournal.Effects).GroupBy(e=>e["id"]!.GetValue<string>()).ToDictionary(g=>g.Key,g=>g.First());
        var receipts=effects.Values.Select(e=>(Effect:e,Receipt:SourceJournal.DeletionReceipt(e))).Where(x=>x.Receipt is not null).GroupBy(x=>x.Effect["idempotencyKey"]!.GetValue<string>()).ToDictionary(g=>g.Key,g=>g.First().Receipt!);
        var fingerprints=effects.Values.Where(e=>e["kind"]!.GetValue<string>() is "commit_source" or "apply_index").GroupBy(e=>e["idempotencyKey"]!.GetValue<string>()).ToDictionary(g=>g.Key,g=>{var intent=g.First().DeepClone().AsObject();intent.Remove("id");return Hash(Encoding.UTF8.GetBytes(Canonical(new JsonObject{["sourceId"]=sourceId,["effect"]=intent})));});
        var retained=new HashSet<(string,string)>();foreach(var (kind,id) in RecordKeys("source=? AND kind IN ('claim','receipt','outcome')",sourceId)){
            var saved=ReadObject(kind,id)!;bool keep=kind switch {
                "claim"=>controls.TryGetValue(saved["runId"]!.GetValue<string>(),out var journal)&&SourceJournal.Effects(journal).Any(e=>Same(e,saved["effect"])),
                "receipt"=>receipts.TryGetValue(id,out var receipt)&&Same(saved["receipt"],receipt)&&saved["fingerprint"]?.GetValue<string>()==fingerprints[id],
                "outcome"=>SourceJournal.ControlOutcome(saved,effects,receipts),_=>false};if(keep)retained.Add((kind,id));
        }
        foreach(var (kind,id) in RecordKeys("source=? AND kind NOT IN ('source','tombstone','sentinel')",sourceId)){
            if(kind=="journal"&&controls.ContainsKey(id))continue;
            if(retained.Contains((kind,id)))continue;
            if(kind=="media")File.Delete(MediaFile(id));db.Exec("DELETE FROM records WHERE kind=? AND id=?",kind,id);
        }db.Exec("DELETE FROM cache.records WHERE source=?",sourceId);
    }
    public IReadOnlyList<string> Pending()=>ReadTransaction(()=>RecordKeys("kind='outbox'").Select(x=>Encoding.UTF8.GetString(Read(x.Kind,x.Id)!)).ToArray());
    private void CheckRecovery(long sequence,string digest,string? attempt=null){
        if(attempt is not null)Require(Meta("recoveryAttempt")==attempt,"RECOVERY_SUPERSEDED");
        long completed=long.Parse(Meta("sequence")??"0"),pending=long.Parse(Meta("recoverySequence")??"0");Require(sequence>=Math.Max(completed,pending),"STALE_AUTHORITY");if(sequence==pending&&Meta("recoveryDigest") is {Length:>0} prior)Require(prior==digest,"AUTHORITY_SNAPSHOT_CONFLICT");if(sequence==completed&&Meta("authorityDigest") is {Length:>0} known)Require(known==digest,"AUTHORITY_SNAPSHOT_CONFLICT");}
    public void Recover(string authority)
    {
        lock(serial){var a=Object(authority);Require(a["schemaVersion"]?.GetValue<int>()==1&&a["policyVersion"]?.GetValue<int>()==1&&a["ownerId"]?.GetValue<string>()==OwnerId&&a["confirmed"]?.GetValue<bool>()==true&&a["tombstones"] is JsonArray,"AUTHORITY_REQUIRED");long sequence=a["sequence"]!.GetValue<long>();Require(sequence>=0&&sequence<=9_007_199_254_740_991,"INVALID_SEQUENCE");
            var normalized=a["tombstones"]!.AsArray().Select(x=>x!.AsObject()).Select(t=>new JsonObject{["sourceId"]=Opaque(t["sourceId"]!.GetValue<string>()),["sourceEpoch"]=t["sourceEpoch"]!.GetValue<long>(),["rowRevision"]=AuthorityInput.RowRevision(t)}).OrderBy(t=>t["sourceId"]!.GetValue<string>(),StringComparer.Ordinal).ToArray();Require(normalized.Select(t=>t["sourceId"]!.GetValue<string>()).Distinct().Count()==normalized.Length,"DUPLICATE_TOMBSTONE");Require(normalized.All(t=>t["sourceEpoch"]!.GetValue<long>() is >=1 and <=9_007_199_254_740_991&&t["rowRevision"]!.GetValue<long>() is >=1 and <=9_007_199_254_740_991),"INVALID_REVISION");
            var snapshotDigest=Hash(Encoding.UTF8.GetBytes(Canonical(new JsonObject{["ownerId"]=OwnerId,["sequence"]=sequence,["tombstones"]=new JsonArray(normalized.Select(t=>(JsonNode)t).ToArray()),["schemaVersion"]=1,["policyVersion"]=1})));
            CheckRecovery(sequence,snapshotDigest);ready=false;if(Meta("deleting")=="1")FinishErase();
            var attempt=Guid.NewGuid().ToString("N");
            Write(()=>{CheckRecovery(sequence,snapshotDigest);SetMeta("ready","0");SetMeta("recoveryAttempt",attempt);SetMeta("recoverySequence",sequence.ToString());SetMeta("recoveryDigest",snapshotDigest);return true;});
            foreach(var item in normalized)Write(()=>{
                CheckRecovery(sequence,snapshotDigest,attempt);var tomb=item!.AsObject();var id=Opaque(tomb["sourceId"]!.GetValue<string>());long epoch=tomb["sourceEpoch"]!.GetValue<long>();var before=SourceMetadataLocked(id)?.Source;Require(epoch>0&&(before is null||epoch>=before["sourceEpoch"]!.GetValue<long>()),"STALE_TOMBSTONE");
                var prior=TombstoneLocked(id);
                if(prior is not null&&epoch<prior["sourceEpoch"]!.GetValue<long>()){
                    // Old full erase could advance the marker and clear its server sequence.
                    // Keep the stronger barrier when replaying a completed snapshot.
                    Require(before is null&&prior.TryGetPropertyValue("serverSequence",out var serverSequence)&&serverSequence is null&&Meta("sequence")==sequence.ToString()&&Meta("authorityDigest")==snapshotDigest,"STALE_TOMBSTONE");
                    PurgeLocked(id);return true;
                }
                long rowRevision=Math.Max(before?["rowRevision"]?.GetValue<long>()??prior?["rowRevision"]?.GetValue<long>()??1,tomb["rowRevision"]!.GetValue<long>());
                PutObject("tombstone",id,id,rowRevision,new(){["sourceId"]=id,["rowRevision"]=rowRevision,["contentRevision"]=before?["contentRevision"]?.DeepClone()??prior?["contentRevision"]?.DeepClone()??JsonValue.Create(1),["sourceEpoch"]=epoch,["serverSequence"]=sequence});
                if(before is not null){var source=before.DeepClone().AsObject();source["status"]="deleted";source["uploadStatus"]="purging";source["rowRevision"]=rowRevision;source["sourceEpoch"]=epoch;foreach(var field in new[]{"original","content","correction","sourceDeclaredAt"})source[field]=null;PutObject("source",id,id,rowRevision,source);}
                db.Exec("DELETE FROM records WHERE source=? AND kind IN ('interpretation','correction')",id);PurgeLocked(id);return true;
            },reservationCount:2);
            Write(()=>{CheckRecovery(sequence,snapshotDigest,attempt);foreach(var (_,id) in RecordKeys("kind='source'"))if(Removed(SourceMetadataLocked(id)!.Value.Source))PurgeLocked(id);db.Exec("DELETE FROM cache.records");return true;});
            foreach(var (_,id) in ReadTransaction(()=>RecordKeys("kind='source'")))Write(()=>{
                CheckRecovery(sequence,snapshotDigest,attempt);var source=SearchableSource(id);if(source is null)return true;
                foreach(var (kind,candidate) in RecordKeys("source=? AND kind IN ('outbox','projection_seed')",id)){var body=ReadObject(kind,candidate)!;var projection=kind=="outbox"?body["projection"]!.AsObject():body;if(Same(Version(source),Version(projection))&&projection["indexable"]!.GetValue<bool>()){PutObject("projection",id,id,source["rowRevision"]!.GetValue<long>(),projection,true);break;}}return true;
            },reservationCount:1);
            Write(()=>{CheckRecovery(sequence,snapshotDigest,attempt);foreach(var (_,id) in RecordKeys("kind='source'"))if(Removed(SourceMetadataLocked(id)!.Value.Source))PurgeLocked(id);var registered=RecordKeys("kind='media'").Select(x=>Path.GetFileName(MediaFile(x.Id))).ToHashSet();foreach(var path in Directory.EnumerateFiles(Path.Combine(Root,"Media")))if(!registered.Contains(Path.GetFileName(path)))File.Delete(path);SetMeta("sequence",sequence.ToString());SetMeta("authorityDigest",snapshotDigest);SetMeta("recoverySequence","0");SetMeta("recoveryDigest","");SetMeta("recoveryAttempt","");SetMeta("ready","1");return true;});ready=true;
        }
    }
    private void RequireSearchReady() => Require(ready && Meta("ready") == "1", "SEARCH_NOT_READY");

    private JsonObject? SearchableSource(string id)
    {
        if (TombstoneLocked(id) is not null) return null;
        if (SourceMetadataLocked(id) is not { } metadata || Removed(metadata.Source) ||
            (string?)metadata.Source["status"] == "hidden") return null;
        return MaterializedSourceLocked(metadata);
    }

    private string? CurrentProjection(string id, JsonObject source, long generation)
    {
        var row = Stored("projection", id, true);
        if (row is null || row.Generation != generation || row.Revision != (long)source["rowRevision"]!) return null;
        var plain = Encoding.UTF8.GetString(Unseal(row));
        var projection = Object(plain);
        Require(row.Source == id && (string?)projection["sourceId"] == id, "FOREIGN_PROJECTION");
        return Same(Version(source), Version(projection)) && (bool?)projection["indexable"] == true ? plain : null;
    }

    public IReadOnlyList<string> Projections() => ReadTransaction(() =>
    {
        RequireSearchReady();
        var result = new List<string>();
        var generation = GenerationLocked;
        foreach (var row in db.Rows("SELECT id FROM cache.records WHERE kind='projection'"))
        {
            var id = (string)row[0]!;
            var source = SearchableSource(id);
            if (source is not null && CurrentProjection(id, source, generation) is { } projection)
                result.Add(projection);
        }
        return result;
    });

    internal T WithSearchSnapshot<T>(IReadOnlyList<string> scope, Func<List<JsonObject>, List<JsonObject>, long, T> evaluate) =>
        ReadTransaction(() =>
        {
            RequireSearchReady();
            CryptographicOperations.ZeroMemory(keys.Key(ActiveKey, false));
            var generation = GenerationLocked;
            var sources = new List<JsonObject>();
            var indexed = new List<JsonObject>();
            foreach (var id in scope)
            {
                var source = SearchableSource(id);
                if (source is null) continue;
                sources.Add(source);
                if (CurrentProjection(id, source, generation) is not null) indexed.Add(source);
            }
            // Both FTS and the final Core validation run under the writer lock.
            return evaluate(sources, indexed, generation);
        });

    private const int MaxTextOriginalBytes = 4 * 1024 * 1024;

    private sealed record OriginalRequest(string Owner, string Id, long ExpectedGeneration, JsonObject Card);
    private sealed record CurrentOriginal(string Request, string Response, JsonObject Source, JsonObject Result, long Generation);
    private sealed record OriginalIdentity(string Handle, long Length, string Sha256, long Revision, long Generation, int KeyVersion, string Nonce);
    private sealed record SelectedMedia(string Response, byte[]? Original = null, OriginalIdentity? Identity = null, JsonNode? Selection = null);

    /// <summary>Validates a text card and opens its original in one protected Store snapshot.</summary>
    public string ResolveTextOriginal(string accessJson, string cardJson, Func<string, string> processCore,
        Func<string, byte[], string> processOriginal) => WithVerifiedTextOriginal(accessJson, cardJson, processCore, processOriginal,
            response => response, (_, result) => result);

    private T WithVerifiedTextOriginal<T>(string accessJson, string cardJson, Func<string, string> processCore,
        Func<string, byte[], string> processOriginal, Func<string, T> unavailable, Func<CurrentOriginal, string, T> use)
    {
        ArgumentNullException.ThrowIfNull(processOriginal);
        var selection = ParseOriginalRequest(accessJson, cardJson);
        return WithCurrentOriginal(selection, processCore, unavailable, current =>
        {
            if ((string?)current.Result["status"] != "verification_required" ||
                (string?)current.Source["content"]?["anchor"]?["kind"] != "text") return unavailable(OriginalStatus("unverified_anchor"));
            var original = current.Source["original"]!.AsObject();
            var descriptor = RequireOriginalDescriptor(selection.Id, original, current.Generation);
            var raw = ReadBoundedOriginal(descriptor, original, MaxTextOriginalBytes);
            try { return use(current, processOriginal(current.Request, OriginalIntegrity.Verify(raw, (string)original["sha256"]!))); }
            finally { CryptographicOperations.ZeroMemory(raw); }
        });
    }

    /// <summary>Resolves a JPEG and rechecks Store authority after the native decoder returns.</summary>
    public (string Response, byte[]? Original) ResolvePhotoOriginal(string accessJson, string cardJson, Func<string, string> processCore) =>
        ResolvePhotoOriginal(accessJson, cardJson, processCore, WindowsImaging.JpegTarget);

    internal (string Response, byte[]? Original) ResolvePhotoOriginal(string accessJson, string cardJson, Func<string, string> processCore,
        Func<byte[], JsonNode?, JsonObject?> verify) =>
        ResolveMediaOriginal(accessJson, cardJson, processCore, ("photo_original_required", "pixelRange", WindowsImaging.MaxJpegEncodedBytes), verify);

    /// <summary>Verifies the exact video presentation time and rechecks Store authority after decoding.</summary>
    public (string Response, byte[]? Original) ResolveVideoOriginal(string accessJson, string cardJson, Func<string, string> processCore) =>
        ResolveVideoOriginal(accessJson, cardJson, processCore, WindowsVideo.Target);

    internal (string Response, byte[]? Original) ResolveVideoOriginal(string accessJson, string cardJson, Func<string, string> processCore,
        Func<byte[], JsonNode?, JsonObject?> verify) =>
        ResolveMediaOriginal(accessJson, cardJson, processCore, ("video_original_required", "atMs", WindowsMp4.MaxEncodedBytes), verify);

    private (string Response, byte[]? Original) ResolveMediaOriginal(string accessJson, string cardJson, Func<string, string> processCore,
        (string RequiredStatus, string SelectionKey, int ByteLimit) contract,
        Func<byte[], JsonNode?, JsonObject?> verify)
    {
        var selection = ParseOriginalRequest(accessJson, cardJson);
        var selected = WithCurrentOriginal(selection, processCore, response => new SelectedMedia(response),
            current => SelectMedia(selection.Id, current, contract));
        if (selected.Original is not { } raw) return (selected.Response, null);

        bool returned = false;
        try
        {
            // A peer can commit while the native decoder checks these immutable bytes.
            var target = verify(raw, selected.Selection);
            var opened = WithCurrentOriginal<(string Response, byte[]? Original)>(selection, processCore, response => (response, null), current =>
            {
                if ((string?)current.Result["status"] != contract.RequiredStatus) return (OriginalStatus("unverified_anchor"), null);
                var original = current.Source["original"]!.AsObject();
                var descriptor = RequireOriginalDescriptor(selection.Id, original, current.Generation);
                if (DescribeOriginal(descriptor, original) != selected.Identity || !Same(current.Result[contract.SelectionKey], selected.Selection))
                    return (OriginalStatus("stale"), null);
                if (!File.Exists(MediaFile(descriptor.Id))) return (OriginalStatus("missing"), null);
                if (target is null) return (OriginalStatus("unverified_anchor"), null);
                var response = new JsonObject
                {
                    ["schemaVersion"] = 1, ["ok"] = true, ["result"] = new JsonObject { ["status"] = "local", ["target"] = target }
                }.ToJsonString(JsonOptions);
                return (response, raw);
            });
            returned = opened.Original is not null;
            return opened;
        }
        finally { if (!returned) CryptographicOperations.ZeroMemory(raw); }
    }

    private static OriginalRequest ParseOriginalRequest(string accessJson, string cardJson)
    {
        Require(Encoding.UTF8.GetByteCount(accessJson) <= 65_536 && Encoding.UTF8.GetByteCount(cardJson) <= MaxTextOriginalBytes,
            "INVALID_ORIGINAL_SELECTION");
        var access = Object(accessJson);
        var card = Object(cardJson);
        var owner = Opaque((string?)access["ownerId"] ?? "");
        var id = Opaque((string?)card["sourceId"] ?? "");
        Require(access["generation"] is JsonValue value && value.TryGetValue<long>(out var generation) &&
            generation is > 0 and <= 9_007_199_254_740_991, "INVALID_ORIGINAL_SELECTION");
        return new OriginalRequest(owner, id, (long)access["generation"]!, card);
    }

    private T WithCurrentOriginal<T>(OriginalRequest selection, Func<string, string> processCore, Func<string, T> unavailable,
        Func<CurrentOriginal, T> choose)
    {
        if (selection.Owner != OwnerId) return unavailable(OriginalStatus("denied"));
        return ReadTransaction(() =>
        {
            RequireSearchReady();
            CryptographicOperations.ZeroMemory(keys.Key(ActiveKey, false));
            if (TombstoneLocked(selection.Id) is not null) return unavailable(OriginalStatus("denied"));
            var current = GenerationLocked;
            if (selection.ExpectedGeneration != current) return unavailable(OriginalStatus("stale"));
            var source = SearchableSource(selection.Id);
            if (source is null) return unavailable(OriginalStatus("denied"));
            var request = new JsonObject
            {
                ["schemaVersion"] = 1, ["operation"] = "source_original_resolve", ["ownerId"] = selection.Owner,
                ["expectedGeneration"] = selection.ExpectedGeneration, ["currentGeneration"] = current,
                ["source"] = source, ["card"] = selection.Card.DeepClone()
            }.ToJsonString(JsonOptions);
            var preflight = processCore(request);
            var envelope = Object(preflight);
            if ((bool?)envelope["ok"] != true) return unavailable(preflight);
            if (envelope["result"] is not JsonObject result) throw new InvalidOperationException("INVALID_ORIGINAL_RESULT");
            return (string?)result["status"] switch
            {
                "denied" or "stale" or "other_device" or "missing" or "unverified_anchor" => unavailable(preflight),
                "verification_required" or "photo_original_required" or "video_original_required" or "context_member_required" =>
                    choose(new CurrentOriginal(request, preflight, source, result, current)),
                _ => throw new InvalidOperationException("INVALID_ORIGINAL_RESULT")
            };
        });
    }

    private static string OriginalStatus(string status) => new JsonObject
    {
        ["schemaVersion"] = 1, ["ok"] = true, ["result"] = new JsonObject { ["status"] = status }
    }.ToJsonString(JsonOptions);

    private SelectedMedia SelectMedia(string id, CurrentOriginal current, (string RequiredStatus, string SelectionKey, int ByteLimit) contract)
    {
        if ((string?)current.Result["status"] != contract.RequiredStatus) return new SelectedMedia(OriginalStatus("unverified_anchor"));
        var original = current.Source["original"]!.AsObject();
        if ((long)original["bytes"]! > contract.ByteLimit) return new SelectedMedia(OriginalStatus("unverified_anchor"));
        var descriptor = RequireOriginalDescriptor(id, original, current.Generation);
        var identity = DescribeOriginal(descriptor, original);
        var raw = ReadBoundedOriginal(descriptor, original, contract.ByteLimit);
        if (Hash(raw) != identity.Sha256)
        {
            CryptographicOperations.ZeroMemory(raw);
            throw new InvalidOperationException("ORIGINAL_INTEGRITY_FAILED");
        }
        return new SelectedMedia(current.Response, raw, identity, current.Result[contract.SelectionKey]);
    }

    private static OriginalIdentity DescribeOriginal(Row descriptor, JsonObject original) =>
        new(descriptor.Id, (long)original["bytes"]!, (string)original["sha256"]!, descriptor.Revision, descriptor.Generation,
            descriptor.KeyVersion, Convert.ToHexString(descriptor.Nonce));

    private Row RequireOriginalDescriptor(string id, JsonObject original, long generation)
    {
        var handle = Opaque((string)original["handle"]!);
        var descriptor = Stored("media", handle);
        Require(descriptor is not null && descriptor.Source == id && descriptor.Generation == generation, "FOREIGN_ORIGINAL");
        var plaintext = Unseal(descriptor!);
        try
        {
            var metadata = JsonNode.Parse(plaintext)!.AsObject();
            Require(Same(metadata["bytes"], original["bytes"]) && Same(metadata["sha256"], original["sha256"]), "ORIGINAL_INTEGRITY_FAILED");
        }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
        return descriptor!;
    }

    private byte[] ReadBoundedOriginal(Row descriptor, JsonObject original, int byteLimit)
    {
        int length = (int)original["bytes"]!;
        Require(length > 0 && length <= byteLimit, "ORIGINAL_INTEGRITY_FAILED");
        // The stored JSON contains Base64 ciphertext and a bounded identity, nonce and tag.
        int maxSealedBytes = 4 * ((length + 2) / 3) + 4096;
        using var stream = File.OpenRead(MediaFile(descriptor.Id));
        long sealedLength = stream.Length;
        Require(sealedLength is > 0 && sealedLength <= maxSealedBytes, "ORIGINAL_INTEGRITY_FAILED");
        var sealedBytes = new byte[(int)sealedLength];
        stream.ReadExactly(sealedBytes);
        Require(stream.ReadByte() == -1, "ORIGINAL_INTEGRITY_FAILED");
        var row = JsonSerializer.Deserialize<Row>(sealedBytes);
        Require(row is not null && row.Kind == "original" && row.Id == descriptor.Id && row.Source == descriptor.Source &&
            row.Generation == descriptor.Generation && row.Revision == descriptor.Revision && row.Ciphertext.Length == length,
            "ORIGINAL_INTEGRITY_FAILED");
        return Unseal(row!);
    }
    public int RotateKey()=>Write(()=>{int next=ActiveKey+1;var key=keys.Key(next,true);CryptographicOperations.ZeroMemory(key);SetMeta("activeKey",next.ToString());return next;});
    public ProjectionIndex ProjectionIndex()=>new(this);
    public SourceJournal Journal(string runId,string sourceId,long generation)=>new(this,Opaque(runId),Opaque(sourceId),generation);
    internal object? JournalOperation(string operation,string runId,string sourceId,long generation,JsonObject input,bool collection=false)
    {
        object? Perform()=>JournalLocked(operation,runId,sourceId,generation,input,collection);
        return operation is "load" or "loadOutcome"?ReadTransaction(Perform):Write(Perform,reservationCount:1);
    }
    private object? JournalLocked(string operation,string runId,string sourceId,long generation,JsonObject input,bool collection)
    {
        CheckGeneration(generation);Require(RecordSource("journal",runId) is null||RecordSource("journal",runId)==sourceId,"FOREIGN_JOURNAL");
        var saved=collection?ReadCollectionRow("journal",runId,sourceId,generation):ReadObject("journal",runId);
        var source=SourceMetadataLocked(sourceId)?.Source;bool dead=TombstoneLocked(sourceId) is not null||(source is not null&&Removed(source));
        bool Bound(JsonNode? state) => collection ? runId == sourceId && IsCollectionState(state, runId) :
            (string?)state?["spec"]?["ownerId"] == OwnerId && (string?)state?["spec"]?["runId"] == runId && (string?)state?["source"]?["id"] == sourceId;
        if(saved is not null){Require(Bound(saved["state"]),"FOREIGN_JOURNAL");if(dead)Require(!collection&&SourceJournal.TombstoneJournal(saved,sourceId),"SOURCE_REMOVED");}
        if(operation=="load")return saved is null?null:Canonical(saved);
        if(operation=="commit"){
            var result=input["result"]!.AsObject();var state=result["state"]!;long expected=input["expected"]!.GetValue<long>(),revision=state["revision"]!.GetValue<long>();Require(expected>=0&&revision==expected+1&&Bound(state),"INVALID_JOURNAL_STATE");if(dead)Require(!collection&&SourceJournal.TombstoneJournal(result,sourceId),"SOURCE_REMOVED");if((saved?["state"]?["revision"]?.GetValue<long>()??0)!=expected)return false;PutObject("journal",runId,sourceId,revision,result);return true;
        }
        var effect=input["effect"]?.AsObject();var id=Opaque(input["effectId"]?.GetValue<string>()??effect?["id"]?.GetValue<string>()??"");Require(id.StartsWith(runId+":",StringComparison.Ordinal),"FOREIGN_EFFECT");
        JsonObject? Scoped(string kind){if(collection)return ReadCollectionRow(kind,id,sourceId,generation);Require(RecordSource(kind,id) is null||RecordSource(kind,id)==sourceId,"FOREIGN_JOURNAL");return ReadObject(kind,id);}
        if(operation=="claim"){
            long expected=input["expected"]!.GetValue<long>();if(saved?["state"]?["revision"]?.GetValue<long>()!=expected||saved["state"]?["pending"]?["id"]?.GetValue<string>()!=id)return false;if(Scoped("claim") is not null)return false;PutObject("claim",id,sourceId,expected,new(){["runId"]=runId,["effect"]=saved["state"]!["pending"]!.DeepClone()});return true;
        }
        if(operation=="recordOutcome"){
            var ev=input["event"]!.AsObject();var claim=Scoped("claim");Require(saved is not null&&effect is not null&&ev["effectId"]!.GetValue<string>()==id&&claim?["runId"]?.GetValue<string>()==runId&&Same(claim?["effect"],effect),"UNCLAIMED_OR_DIFFERENT_EFFECT");var record=new JsonObject{["effect"]=effect!.DeepClone(),["event"]=ev.DeepClone()};var old=Scoped("outcome");
            if(collection&&(string?)effect!["kind"]=="store_context"&&(string?)ev["type"]=="command_completed"&&(bool?)ev["success"]==true)
                Require(old is not null,"CONTEXT_OUTCOME_NOT_COMMITTED");
            if(old is not null)Require(Same(old,record),"OUTCOME_CONFLICT");else PutObject("outcome",id,sourceId,1,record);return null;
        }
        if(operation=="loadOutcome"){
            var record=Scoped("outcome");if(record is null)return null;Require(saved is not null&&record["effect"]?["id"]?.GetValue<string>()==id&&record["event"]?["effectId"]?.GetValue<string>()==id,"FOREIGN_OUTCOME");return record["effect"]?["kind"]?.GetValue<string>()==input["kind"]!.GetValue<string>()?Canonical(record["event"]):null;
        }throw new InvalidOperationException("UNSUPPORTED_JOURNAL_OPERATION");
    }
    public long DeleteAll(){lock(serial){ready=false;Write(()=>{SetMeta("recoveryAttempt","");if(Meta("deleting")!="1"){long next=GenerationLocked+1;Require(next<=9_007_199_254_740_991,"GENERATION_EXHAUSTED");SetMeta("generation",next.ToString());SetMeta("deleting","1");SetMeta("ready","0");}return true;},true);return FinishErase();}}
    private long FinishErase(){
        long generation=GenerationLocked;var owner=lease??throw new InvalidOperationException("STORE_CLOSED");owner.Exclusive();
        try{
            var ids=db.Rows("SELECT DISTINCT source FROM records WHERE kind<>'sentinel'").Select(x=>(string)x[0]!).ToArray();
            foreach(var id in ids)Write(()=>{
                if(TombstoneLocked(id) is null){
                    // Erase has advanced the generation before opening this metadata.
                    var source=SourceMetadataLocked(id)?.Source;
                    long revision=(source?["rowRevision"]?.GetValue<long>()??0)+1,epoch=(source?["sourceEpoch"]?.GetValue<long>()??0)+1;
                    Require(revision<=9_007_199_254_740_991&&epoch<=9_007_199_254_740_991,"REVISION_EXHAUSTED");
                    PutObject("tombstone",id,id,revision,new(){["sourceId"]=id,["rowRevision"]=revision,["contentRevision"]=source?["contentRevision"]?.DeepClone()??JsonValue.Create(1),["sourceEpoch"]=epoch,["serverSequence"]=null});
                }
                PurgeLocked(id);db.Exec("DELETE FROM records WHERE source=? AND kind NOT IN ('tombstone','sentinel')",id);return true;
            },true,reservationCount:1);
            Write(()=>{foreach(var path in Directory.EnumerateFiles(Path.Combine(Root,"Media")))File.Delete(path);db.Exec("DELETE FROM cache.records");db.Exec("DELETE FROM records WHERE kind NOT IN ('sentinel','tombstone')");db.Exec("DELETE FROM meta WHERE k LIKE 'retiredQuestion:%'");return true;},true);
            foreach(var schema in new[]{"main","cache"}){Require(db.Rows($"PRAGMA {schema}.wal_checkpoint(TRUNCATE)")[0][0] is long busy&&busy==0,"CHECKPOINT_BUSY");db.Exec($"VACUUM {schema}");}
            db.Dispose();foreach(var file in new[]{"main.sqlite-wal","main.sqlite-shm","cache.sqlite-wal","cache.sqlite-shm","cache.sqlite-journal","cache.sqlite"}){var path=Path.Combine(Root,file);File.Delete(path);Require(!File.Exists(path),"SIDECAR_PURGE_FAILED");}
            Require(File.Exists(Path.Combine(Root,"main.sqlite")),"CANONICAL_DATABASE_MISSING");db=new SQLite(Path.Combine(Root,"main.sqlite"));db.Exec("PRAGMA journal_mode=WAL");db.Exec("PRAGMA secure_delete=ON");db.Exec("PRAGMA synchronous=FULL");db.Exec("PRAGMA temp_store=MEMORY");db.Exec("PRAGMA busy_timeout=5000");PrepareCache();
            Write(()=>{ProtectReopenedDatabases();SetMeta("deleting","0");SetMeta("ready","0");return true;},true);return generation;
        }finally{owner.Shared();}
    }

}
