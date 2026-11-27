package co.twoweeks.memoed.store

import android.content.Context
import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import android.system.ErrnoException
import android.system.Os
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.DataInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.withLock

internal fun opaque(value: String): String {
    requireStore(value.matches(Regex("[A-Za-z0-9._:-]{1,256}")),"INVALID_OPAQUE_ID"); return value
}
internal fun canonical(value: Any?): String = when(value) {
    null,JSONObject.NULL -> "null"
    is JSONObject -> value.keys().asSequence().toList().sorted().joinToString(",","{","}") { JSONObject.quote(it)+":"+canonical(value.get(it)) }
    is JSONArray -> (0 until value.length()).joinToString(",","[","]") { canonical(value.get(it)) }
    is String -> JSONObject.quote(value).replace("\\/","/")
    is Boolean -> value.toString()
    is Number -> { requireStore(value.toDouble().isFinite(),"INVALID_NUMBER"); value.toString() }
    else -> throw StoreException("INVALID_JSON")
}
internal fun obj(vararg values: Pair<String,Any?>) = JSONObject().apply { values.forEach { put(it.first,it.second ?: JSONObject.NULL) } }
internal fun hash(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }
internal fun version(s: JSONObject?) = s?.let { obj("rowRevision" to it.getLong("rowRevision"),"contentRevision" to it.getLong("contentRevision"),"sourceEpoch" to it.getLong("sourceEpoch")) }
internal fun same(a: Any?,b: Any?) = canonical(a)==canonical(b)
internal fun removed(s: JSONObject) = s.optString("status") in listOf("deleted","access_revoked")
internal val purgeScopes = listOf("original","derived_text","evidence","index","artifacts","corrections","temporary","journal","notifications")
private const val MaxContextManifestBytes = 256 * 1024
private const val MaxContextWavBytes = 1024 * 1024
// Publication holds every member and several copies of the largest one in the 48 MiB API 26 heap. Measured on API 26:
// one 8 MiB image and 6+4 or 5+5 MiB pass, while 10 MiB alone and 8+2 MiB run out of memory. The Windows image
// limit is 100 MiB.
internal const val MaxContextImageBytes = 8 * 1024 * 1024

/** The summed bytes of every audio and image member the Android Store publishes for one ContextSet. Pass it as the
 * Collection spec's `memberBytesLimit` so Core omits a member past it and still saves the events and the members
 * already admitted. The Store rejects a larger ContextSet from a spec without it. */
const val AndroidContextMemberBytesLimit = 8 * 1024 * 1024
private val ContextAudioTypes = setOf("audio/wav")
private val ContextImageTypes = setOf("image/png", "image/jpeg", "image/webp")
private const val GcmChunkBytes = 32 * 1024
private val CiphertextMember = "\"ciphertext\":\"".toByteArray()
internal const val MaxTextOriginalBytes = 4 * 1024 * 1024
private const val MaxCaptureBytes = 16 * 1024 * 1024
private const val CaptureChunkBytes = 64 * 1024
private const val RECORDING_PCM_LIMIT = 16 * 1024 * 1024 - 44
private const val ContextWavInspect = """{"schemaVersion":1,"operation":"audio_gate","wav":[]}"""

private class ContextMemberFormat(val anchorKind: String, val targetKind: String, val mimeType: String, val maxBytes: Int)
private val ContextWavFormat = ContextMemberFormat("audio", "context_audio", "audio/wav", MaxContextWavBytes)
// Windows reads a PNG up to 32 MiB. Android opens up to the 8 MiB image limit, which opened an exact 8 MiB PNG on API 26.
private val ContextPngFormat = ContextMemberFormat("frame", "context_screen", "image/png", MaxContextImageBytes)

/** The acquired WAV bytes are returned only with a verified `context_audio` target. */
data class ContextWavResolution(val response: String, val original: ByteArray? = null)

/** App-private system SQLite + Android Keystore payload AES-GCM. The separate
 * no-backup nonce ledger records an IV before encryption and survives a rolled
 * back main transaction. Source + outbox still share main.sqlite's transaction. */
class ProtectedStore(context: Context, val ownerId: String,private val keyProviderFactory: (String) -> StoreKeyProvider = { KeyStore(it) }) : Closeable {
    private val lock = ReentrantLock(true)
    val root = File(context.filesDir,"MemoedStore")
    private val privateRoot = File(context.noBackupFilesDir,"MemoedStore")
    private val media = File(root,"Media")
    private lateinit var db: SQLiteDatabase
    private lateinit var cache: SQLiteDatabase
    private lateinit var nonces: SQLiteDatabase
    internal lateinit var keyStore: StoreKeyProvider
        private set
    private var lease: StoreLease? = null
    private var closed = false
    private var ready = false
    private val recordSchema="CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))"
    init {
        opaque(ownerId)
        for (directory in listOf(root,privateRoot,media)) {
            requireStore(directory.isDirectory || (!directory.exists() && directory.mkdirs()),"STORE_PATH_NOT_DIRECTORY")
            protect(directory)
        }
        try {
            lease=StoreLease.acquire(root)
            db = database(File(root,"main.sqlite"))
            // Publish the canonical schema with the initial identity and sentinel.
            transaction(allowDeleting=true) {
                val mainTables=tables(db)
                requireStore(mainTables.isEmpty()||mainTables==setOf("meta","records"),"UNSUPPORTED_MAIN_SCHEMA")
                verifyIntegrity(db)
                db.execSQL("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)")
                db.execSQL(recordSchema)
                val initialized=meta("schema")!=null
                if(!initialized) {
                    requireStore(count("SELECT count(*) FROM records")==0L&&(media.listFiles()?.isEmpty() ?: true),"STORE_METADATA_MISSING")
                    requireStore(!File(privateRoot,"cache.sqlite").exists(),"STORE_METADATA_MISSING")
                    mapOf("schema" to "1","policy" to "1","owner" to ownerId,"storeID" to UUID.randomUUID().toString(),"generation" to "1","activeKey" to "1","sequence" to "0","ready" to "0","deleting" to "0").forEach { (k,v) -> setMeta(k,v) }
                }
                requireStore(meta("schema")=="1"&&meta("policy")=="1"&&meta("owner")==ownerId,"UNSUPPORTED_STORE_SCHEMA_OR_OWNER")
                val storeId=meta("storeID")!!
                requireStore(storeId.matches(Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")),"INVALID_STORE_ID")
                keyStore=keyProviderFactory("co.twoweeks.memoed.store."+storeId+"."+hash(ownerId.toByteArray()))
                keyStore.key(activeKey(),!initialized)
                val nonceFile=File(privateRoot,"nonce.sqlite")
                requireStore(!initialized||nonceFile.isFile,"NONCE_LEDGER_MISSING")
                nonces=database(nonceFile)
                requireStore(!initialized||tables(nonces)==setOf("nonces"),"NONCE_LEDGER_MISSING")
                nonces.execSQL("CREATE TABLE IF NOT EXISTS nonces(version INTEGER NOT NULL,nonce BLOB NOT NULL,PRIMARY KEY(version,nonce))")
                verifyIntegrity(nonces)
                if(!initialized) put("sentinel","store","store",1,"memoed-protected-store-v1".toByteArray())
                requireStore(read("sentinel","store")?.toString(Charsets.UTF_8)=="memoed-protected-store-v1","STORE_AUTHENTICATION_FAILED")
                setMeta("ready","0")
            }
            prepareCache();protectExistingFiles()
        } catch (e: Exception) {
            for(connection in listOfNotNull(if(this::db.isInitialized) db else null,if(this::cache.isInitialized) cache else null,if(this::nonces.isInitialized) nonces else null)) try { connection.close() } catch(close:Exception) { e.addSuppressed(close) }
            try { lease?.close() } catch(close:Exception) { e.addSuppressed(close) };throw e
        }
    }
    private fun tables(connection: SQLiteDatabase) = connection.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'android_metadata'",null).use { c -> buildSet { while(c.moveToNext()) add(c.getString(0)) } }
    private fun verifyIntegrity(connection: SQLiteDatabase) = connection.rawQuery("PRAGMA quick_check",null).use { requireStore(it.moveToFirst()&&it.getString(0)=="ok","DATABASE_CORRUPT") }
    private fun openCache() {
        val file=File(privateRoot,"cache.sqlite")
        // An interrupted legacy chmod can leave existing cache files unreadable.
        if(file.exists()) protect(file)
        protectExistingSidecars(file)
        cache=database(file)
        val existing=tables(cache)
        requireStore(existing.isEmpty()||existing==setOf("records"),"CACHE_CORRUPT")
        // A peer can create the cache table after the empty-schema observation.
        if(existing.isEmpty()) cache.execSQL(recordSchema)
        // API 26 may return no table_info rows. Prepared SELECT metadata
        // still exposes the exact ordered columns without reading any records.
        val columns = cache.rawQuery("SELECT * FROM records LIMIT 0", null).use { it.columnNames.toList() }
        requireStore(columns == listOf("kind","id","source","revision","generation","key_version","payload"), "CACHE_CORRUPT")
        verifyIntegrity(cache)
    }
    private fun prepareCache() {
        try { openCache() } catch(error:Exception) {
            val corrupt=error is android.database.sqlite.SQLiteDatabaseCorruptException || error is StoreException && error.code in setOf("CACHE_CORRUPT","DATABASE_CORRUPT")
            if(!corrupt) throw error
            if(this::cache.isInitialized&&cache.isOpen) cache.close()
            val current=lease ?: throw StoreException("STORE_CLOSED");current.exclusive()
            try {
                for(suffix in listOf("","-wal","-shm","-journal")) { val file=File(privateRoot,"cache.sqlite"+suffix);requireStore(!file.exists()||file.delete(),"CACHE_PURGE_FAILED") }
                openCache()
            } finally { current.shared() }
        }
    }
    private fun database(file: File): SQLiteDatabase {
        // Android's default corruption handler deletes databases. Canonical
        // corruption must preserve the input and surface a recoverable error.
        val connection=SQLiteDatabase.openDatabase(file.path,null,SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.CREATE_IF_NECESSARY,android.database.DatabaseErrorHandler { throw StoreException("DATABASE_CORRUPT") })
        try {
            requireStore(connection.enableWriteAheadLogging(),"WAL_UNAVAILABLE")
            for(pragma in listOf("secure_delete=ON","synchronous=FULL","temp_store=MEMORY","busy_timeout=5000")) connection.rawQuery("PRAGMA $pragma",null).use { it.moveToFirst() }
            for((name,value) in listOf("secure_delete" to 1,"synchronous" to 2,"temp_store" to 2)) connection.rawQuery("PRAGMA $name",null).use { requireStore(it.moveToFirst()&&it.getInt(0)==value,"SQLITE_PROTECTION_UNAVAILABLE") }
            return connection
        } catch(e: Exception) { connection.close();throw e }
    }
    private fun protect(file: File) {
        val mode=if(file.isDirectory) 0x1c0 else 0x180 // 0700 for directories, 0600 for files.
        try { Os.chmod(file.path,mode) }
        catch(error: ErrnoException) { throw StoreException("FILE_PROTECTION_FAILED").apply { initCause(error) } }
    }
    private fun protectExistingFiles() {
        for(directory in listOf(root,privateRoot,media)) directory.listFiles()?.forEach(::protect)
    }
    private fun protectReopenedDatabases() {
        // A live WAL connection retains its sidecars. Erase closes the
        // databases and may recreate them before opening the read gate.
        for(file in listOf(File(root,"main.sqlite"),File(privateRoot,"cache.sqlite"),File(privateRoot,"nonce.sqlite"))) {
            protect(file)
            protectExistingSidecars(file)
        }
    }
    private fun protectExistingSidecars(file: File) {
        for(suffix in listOf("-wal","-shm","-journal")) {
            val sidecar=File(file.path+suffix)
            if(sidecar.exists()) protect(sidecar)
        }
    }
    private fun meta(key: String): String? = db.rawQuery("SELECT v FROM meta WHERE k=?",arrayOf(key)).use { if(it.moveToFirst()) it.getString(0) else null }
    private fun setMeta(key: String,value: String) { db.execSQL("INSERT OR REPLACE INTO meta VALUES(?,?)",arrayOf(key,value)) }
    private fun activeKey() = meta("activeKey")!!.toInt()
    private fun generationLocked() = meta("generation")!!.toLong()
    fun generation(): Long = lock.withLock { requireStore(!closed,"STORE_CLOSED");generationLocked() }
    private fun checkGeneration(generation: Long) { requireStore(generation>0&&generationLocked()==generation,"STALE_WORK_GENERATION") }
    private fun count(query: String,args: Array<String> = emptyArray()): Long = db.rawQuery(query,args).use { it.moveToFirst();it.getLong(0) }
    private fun <T> transaction(allowDeleting: Boolean=false,action: () -> T): T = lock.withLock {
        requireStore(!closed,"STORE_CLOSED");lease?.assertHeld();db.beginTransactionNonExclusive()
        try { requireStore(allowDeleting||meta("deleting")!="1","ERASE_PENDING");val result=action();db.setTransactionSuccessful();result } finally { db.endTransaction() }
    }
    override fun close() = lock.withLock { if(!closed) { ready=false;if(db.isOpen)db.close();if(cache.isOpen)cache.close();if(nonces.isOpen)nonces.close();lease?.close();closed=true } }
    // Copy only the small members; re-serializing a sealed original would duplicate its ciphertext.
    private fun identity(row: JSONObject) = JSONObject().also { copy -> for (key in row.keys()) if (key != "nonce" && key != "ciphertext") copy.put(key, row.get(key)) }
    private fun seal(kind: String,id: String,source: String,revision: Long,payload: ByteArray): JSONObject =
        encrypt(kind,id,source,revision,payload).let { (row,ciphertext) -> row.put("ciphertext",Base64.encodeToString(ciphertext,Base64.NO_WRAP)) }
    private fun encrypt(kind: String,id: String,source: String,revision: Long,payload: ByteArray): Pair<JSONObject,ByteArray> {
        opaque(id);opaque(source);requireStore(revision>0&&payload.size<=64*1024*1024,"INVALID_PAYLOAD")
        val keyVersion=activeKey();val cipher=Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE,keyStore.key(keyVersion,false)) }
        requireStore(cipher.iv.size==12,"INVALID_GCM_NONCE")
        // This independent database commit is intentionally outside main's TX.
        nonces.execSQL("INSERT INTO nonces VALUES(?,?)",arrayOf(keyVersion,cipher.iv))
        val row=obj("format" to 1,"keyVersion" to keyVersion,"ownerId" to ownerId,"kind" to kind,"id" to id,"sourceId" to source,"rowRevision" to revision,"generation" to generationLocked())
        cipher.updateAAD(canonical(row).toByteArray())
        row.put("nonce",Base64.encodeToString(cipher.iv,Base64.NO_WRAP));return row to gcm(cipher,payload)
    }
    // Android 8.0 Keystore truncates one-shot AES-GCM decryption above 64 KiB and
    // mis-tags large one-shot encryption. Bounded updates produce the same GCM stream.
    private fun gcm(cipher: Cipher,input: ByteArray): ByteArray {
        val parts=ArrayList<ByteArray>();var offset=0
        while(offset<input.size) { val n=minOf(GcmChunkBytes,input.size-offset);cipher.update(input,offset,n)?.takeIf { it.isNotEmpty() }?.let(parts::add);offset+=n }
        val last=cipher.doFinal()
        // Keystore decryption withholds plaintext until doFinal; avoid copying it again.
        if(parts.isEmpty()) return last
        val output=ByteArray(parts.sumOf { it.size }+last.size);var at=0
        for(part in parts+listOf(last)) { part.copyInto(output,at);at+=part.size }
        return output
    }
    private fun unseal(row: JSONObject): ByteArray = unseal(row) { Base64.decode(row.getString("ciphertext"),Base64.NO_WRAP) }
    private fun unseal(row: JSONObject,ciphertext: () -> ByteArray): ByteArray {
        requireStore(row.getInt("format")==1&&row.getString("ownerId")==ownerId,"FOREIGN_RECORD")
        val nonce=Base64.decode(row.getString("nonce"),Base64.NO_WRAP)
        requireStore(nonce.size==12,"INVALID_GCM_NONCE")
        val keyVersion=row.getInt("keyVersion")
        nonces.compileStatement("SELECT EXISTS(SELECT 1 FROM nonces WHERE version=? AND nonce=?)").use { lookup ->
            lookup.bindLong(1,keyVersion.toLong())
            lookup.bindBlob(2,nonce)
            requireStore(lookup.simpleQueryForLong()==1L,"NONCE_LEDGER_MISSING")
        }
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE,keyStore.key(keyVersion,false),GCMParameterSpec(128,nonce))
        cipher.updateAAD(canonical(identity(row)).toByteArray())
        try { return gcm(cipher,ciphertext()) } catch (_: Exception) { throw StoreException("PAYLOAD_AUTHENTICATION_FAILED") }
    }
    private fun save(row: JSONObject,connection: SQLiteDatabase=db) {
        val values=ContentValues().apply { put("kind",row.getString("kind"));put("id",row.getString("id"));put("source",row.getString("sourceId"));put("revision",row.getLong("rowRevision"));put("generation",row.getLong("generation"));put("key_version",row.getInt("keyVersion"));put("payload",row.toString().toByteArray()) }
        requireStore(connection.insertWithOnConflict("records",null,values,SQLiteDatabase.CONFLICT_REPLACE)!=-1L,"STORE_WRITE_FAILED")
    }
    internal fun stored(kind: String,id: String,connection: SQLiteDatabase=db): JSONObject? = connection.rawQuery("SELECT source,revision,generation,key_version,payload FROM records WHERE kind=? AND id=?",arrayOf(kind,id)).use {
        if(!it.moveToFirst()) return@use null
        val row=JSONObject(it.getBlob(4).toString(Charsets.UTF_8))
        requireStore(row.getString("kind")==kind&&row.getString("id")==id&&row.getString("sourceId")==it.getString(0)&&row.getLong("rowRevision")==it.getLong(1)&&row.getLong("generation")==it.getLong(2)&&row.getInt("keyVersion")==it.getInt(3),"RECORD_BINDING_FAILED");row
    }
    private fun read(kind: String,id: String) = stored(kind,id)?.let(::unseal)
    internal fun readObject(kind: String,id: String) = read(kind,id)?.let { JSONObject(it.toString(Charsets.UTF_8)) }
    private fun put(kind: String,id: String,source: String,revision: Long,payload: ByteArray,connection: SQLiteDatabase=db) { save(seal(kind,id,source,revision,payload),connection) }
    private data class SourceMetadata(val row: JSONObject, val value: JSONObject)

    private fun sourceMetadataLocked(id: String): SourceMetadata? {
        opaque(id)
        val row=stored("source",id) ?: return null
        val source=JSONObject(unseal(row).decodeToString())
        requireStore(source.getString("ownerId")==ownerId&&source.getString("id")==id,"FOREIGN_SOURCE")
        requireStore(row.getString("sourceId")==id&&row.getLong("rowRevision")==source.getLong("rowRevision"),"RECORD_BINDING_FAILED")
        return SourceMetadata(row,source)
    }
    private fun materializedSourceLocked(metadata: SourceMetadata): JSONObject {
        val row=metadata.row
        val id=row.getString("id")
        val generation=row.getLong("generation")
        val revision=row.getLong("rowRevision")
        requireStore(generation==generationLocked(),"RECORD_BINDING_FAILED")
        for((field,kind) in listOf("content" to "interpretation","correction" to "correction")){
            val layer=stored(kind,id)
            if(layer==null){
                metadata.value.put(field,JSONObject.NULL)
                continue
            }
            requireStore(layer.getString("sourceId")==id&&layer.getLong("rowRevision")==revision&&
                layer.getLong("generation")==generation,"RECORD_BINDING_FAILED")
            metadata.value.put(field,JSONObject(unseal(layer).decodeToString()))
        }
        return metadata.value
    }
    internal fun sourceLocked(id: String): JSONObject? = sourceMetadataLocked(id)?.let(::materializedSourceLocked)
    private fun tombstoneLocked(id: String) = readObject("tombstone",id)
    fun tombstone(id: String): String? = transaction { tombstoneLocked(opaque(id))?.let(::canonical) }
    fun source(id: String): String? = transaction { val source=sourceLocked(id);if(source!=null&&tombstoneLocked(id)!=null&&!removed(source)) null else source?.let(::canonical) }
    fun authority(sourceId: String,missingEpoch: Long,nowMs: Long): String = transaction {
        val source=sourceMetadataLocked(sourceId)?.value;val marker=tombstoneLocked(sourceId)
        canonical(obj("ownerId" to ownerId,"sourceId" to sourceId,"rowRevision" to (marker?.getLong("rowRevision") ?: source?.getLong("rowRevision") ?: 0),"contentRevision" to (marker?.getLong("contentRevision") ?: source?.getLong("contentRevision") ?: 0),"sourceEpoch" to (marker?.getLong("sourceEpoch") ?: source?.getLong("sourceEpoch") ?: missingEpoch),"deleted" to (marker!=null||(source?.let(::removed) ?: false)),"observedAtMs" to nowMs))
    }
    private fun mediaFile(handle: String) = File(media,hash(handle.toByteArray())+".blob")
    private class SealedEnvelope(val row: JSONObject,private val bytes: ByteArray,private val offset: Int,private val length: Int,private val valid: Boolean) {
        /** Decoded only after the caller checked the identity members. */
        fun ciphertext(): ByteArray {
            requireStore(valid,"PAYLOAD_AUTHENTICATION_FAILED")
            return try { Base64.decode(bytes,offset,length,Base64.NO_WRAP) } catch(_: IllegalArgumentException) { throw StoreException("PAYLOAD_AUTHENTICATION_FAILED") }
        }
    }
    /** Original files are org.json envelopes whose last member is the Base64 ciphertext, with
     * optional escaped slashes. That member is unescaped in place and decoded from bytes, so a
     * large original never becomes a JSON string, and the remaining small members still parse as
     * JSON. The member must directly follow a comma and end the file. Opaque IDs cannot contain
     * quotes, so the key occurs only once. */
    private fun envelope(bytes: ByteArray): SealedEnvelope {
        val start=indexOf(bytes,CiphertextMember,0)
        requireStore(start>0&&bytes[start-1].toInt()==','.code&&indexOf(bytes,CiphertextMember,start+1)<0,"ORIGINAL_INTEGRITY_FAILED")
        val valueStart=start+CiphertextMember.size;var length=0;var i=valueStart;var valid=true
        while(true) {
            requireStore(i<bytes.size,"ORIGINAL_INTEGRITY_FAILED")
            val b=bytes[i].toInt()
            if(b=='"'.code) break
            // The write index never passes the read index, so unescaping in place is safe.
            if(b=='\\'.code&&i+1<bytes.size&&bytes[i+1].toInt()=='/'.code) { bytes[valueStart+length++]='/'.code.toByte();i+=2;continue }
            valid=valid&&(b in 'A'.code..'Z'.code||b in 'a'.code..'z'.code||b in '0'.code..'9'.code||b=='+'.code||b=='/'.code||b=='='.code)
            bytes[valueStart+length++]=b.toByte();i++
        }
        requireStore(i==bytes.size-2&&bytes[i+1].toInt()=='}'.code,"ORIGINAL_INTEGRITY_FAILED")
        val members=ByteArray(valueStart+2);bytes.copyInto(members,0,0,valueStart);members[valueStart]='"'.code.toByte();members[valueStart+1]='}'.code.toByte()
        val row=try { JSONObject(members.decodeToString(throwOnInvalidSequence=true)) } catch(_: Exception) { throw StoreException("ORIGINAL_INTEGRITY_FAILED") }
        requireStore(row.opt("ciphertext")=="","ORIGINAL_INTEGRITY_FAILED")
        return SealedEnvelope(row,bytes,valueStart,length,valid)
    }
    private fun indexOf(bytes: ByteArray,needle: ByteArray,from: Int): Int {
        outer@ for(i in from..bytes.size-needle.size) { for(j in needle.indices) if(bytes[i+j]!=needle[j]) continue@outer;return i }
        return -1
    }
    /** Writes the same envelope layout as `row.toString()` with the ciphertext member last. */
    private fun envelopeBytes(row: JSONObject,ciphertext: ByteArray): ByteArray {
        val head=row.toString().toByteArray();requireStore(head.size>2&&head.last()=='}'.code.toByte(),"INVALID_JSON")
        val encoded=Base64.encode(ciphertext,Base64.NO_WRAP);val output=ByteArray(head.size+CiphertextMember.size+encoded.size+2)
        head.copyInto(output,0,0,head.size-1);output[head.size-1]=','.code.toByte()
        CiphertextMember.copyInto(output,head.size);encoded.copyInto(output,head.size+CiphertextMember.size)
        output[output.size-2]='"'.code.toByte();output[output.size-1]='}'.code.toByte();return output
    }
    private fun originalLocked(handle: String): ByteArray? {
        val descriptor=stored("media",handle) ?: return null
        val manifest = JSONObject(unseal(descriptor).decodeToString())
        capturedMedia(descriptor, manifest)?.let { captured ->
            val bytes = ByteArray(captured.bytes)
            try {
                verifyCaptured(captured) { chunk, offset -> chunk.copyInto(bytes, offset) }
                return bytes
            } catch (error: Exception) {
                bytes.fill(0)
                throw error
            }
        }
        val sealed=envelope(mediaFile(handle).readBytes());val row=sealed.row
        requireStore(row.getString("kind")=="original"&&row.getString("id")==handle&&row.getString("sourceId")==descriptor.getString("sourceId"),"FOREIGN_ORIGINAL");return unseal(row,sealed::ciphertext)
    }
    private fun stage(sourceId: String,handle: String,bytes: ByteArray) {
        opaque(sourceId);opaque(handle);requireStore(bytes.isNotEmpty(),"INVALID_ORIGINAL")
        requireStore(tombstoneLocked(sourceId)==null,"SOURCE_REMOVED")
        sourceLocked(sourceId)?.let { requireStore(!removed(it),"SOURCE_REMOVED") }
        stored("media",handle)?.let { requireStore(it.getString("sourceId")==sourceId&&originalLocked(handle)!!.contentEquals(bytes),"ORIGINAL_CONFLICT");return }
        val (row,ciphertext)=encrypt("original",handle,sourceId,1,bytes);val temporary=File(privateRoot,UUID.randomUUID().toString()+".tmp")
        FileOutputStream(temporary).use { protect(temporary);it.write(envelopeBytes(row,ciphertext));it.fd.sync() }
        Files.move(temporary.toPath(),mediaFile(handle).toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);protect(mediaFile(handle))
        // Android's private parent directories remain on one data filesystem.
        val directory=android.system.Os.open(media.path,android.system.OsConstants.O_RDONLY,0)
        try { android.system.Os.fsync(directory) } finally { android.system.Os.close(directory) }
        put("media",handle,sourceId,1,canonical(obj("sha256" to hash(bytes),"bytes" to bytes.size)).toByteArray())
    }
    fun putOriginal(sourceId: String,handle: String,bytes: ByteArray) = transaction { stage(sourceId,handle,bytes) }

    data class CapturedMedia internal constructor(val id: String, val generation: Long, val kind: String,
        val time: Long, val bytes: Int, val digest: String, val ownCapture: Boolean)

    private fun capturedMedia(row: JSONObject, manifest: JSONObject): CapturedMedia? {
        if (!manifest.has("captureKind")) return null
        val id = row.getString("id")
        val kind = manifest.getString("captureKind")
        val size = manifest.getInt("bytes")
        requireStore(row.getString("sourceId") == id && kind in setOf("audio", "photo", "video") &&
            size in 1..MaxCaptureBytes, "RECORD_BINDING_FAILED")
        return CapturedMedia(id, row.getLong("generation"), kind, manifest.getLong("captureTime"),
            size, manifest.getString("sha256"), manifest.optBoolean("ownCapture"))
    }

    fun stageCapturedMedia(id: String, kind: String, time: Long, write: (OutputStream) -> Unit): CapturedMedia =
        stageCapturedMedia(id, kind, time, false, write)

    fun stageCapturedMedia(id: String, kind: String, time: Long, ownCapture: Boolean, write: (OutputStream) -> Unit): CapturedMedia =
        transaction { stageCapturedMediaLocked(id, kind, time, ownCapture, write) }

    private fun stageCapturedMediaLocked(id: String, kind: String, time: Long, ownCapture: Boolean = false, write: (OutputStream) -> Unit): CapturedMedia {
        opaque(id)
        requireStore(ready && id.length <= 240 && kind in setOf("audio", "photo", "video") && time >= 0 &&
            tombstoneLocked(id) == null && sourceLocked(id) == null && stored("media", id) == null, "INVALID_CAPTURE")
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(CaptureChunkBytes)
        var used = 0
        var size = 0
        var index = 0
        fun flushChunk() {
            val chunk = if (used == buffer.size) buffer else buffer.copyOf(used)
            try {
                put("capture_chunk", "$id:$index", id, index + 1L, chunk)
                digest.update(chunk)
            } finally { if (chunk !== buffer) chunk.fill(0) }
            index++
            used = 0
        }
        val output = object : OutputStream() {
            override fun write(value: Int) = write(byteArrayOf(value.toByte()), 0, 1)
            override fun write(bytes: ByteArray, offset: Int, length: Int) {
                require(offset >= 0 && length >= 0 && offset <= bytes.size - length)
                requireStore(length <= MaxCaptureBytes - size, "MEDIA_TOO_LARGE")
                size += length
                var at = offset
                while (at < offset + length) {
                    val count = minOf(buffer.size - used, offset + length - at)
                    bytes.copyInto(buffer, used, at, at + count)
                    used += count
                    at += count
                    if (used == buffer.size) flushChunk()
                }
            }
        }
        try {
            write(output)
            requireStore(size > 0, "EMPTY_MEDIA")
            if (used > 0) flushChunk()
            val sha = digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
            put("media", id, id, 1, canonical(obj("sha256" to sha, "bytes" to size,
                "captureKind" to kind, "captureTime" to time).apply {
                if (ownCapture) put("ownCapture", true)
            }).encodeToByteArray())
            return CapturedMedia(id, generationLocked(), kind, time, size, sha, ownCapture)
        } finally { buffer.fill(0) }
    }

    fun pendingCapturedMedia(): List<CapturedMedia> = transaction {
        recordKeys("kind='media' AND generation=? AND source NOT IN (SELECT id FROM records WHERE kind='source')",
            arrayOf(generationLocked().toString())).mapNotNull { (_, id) ->
            val row = stored("media", id) ?: return@mapNotNull null
            if (tombstoneLocked(row.getString("sourceId")) != null) null
            else capturedMedia(row, JSONObject(unseal(row).decodeToString()))
        }
    }

    private fun readCaptureChunk(media: CapturedMedia, index: Int): ByteArray {
        val row = stored("capture_chunk", "${media.id}:$index") ?: throw StoreException("ORIGINAL_MISSING")
        requireStore(row.getString("sourceId") == media.id && row.getLong("generation") == media.generation &&
            row.getLong("rowRevision") == index + 1L, "RECORD_BINDING_FAILED")
        val chunk = unseal(row)
        if (chunk.size != minOf(CaptureChunkBytes, media.bytes - index * CaptureChunkBytes)) {
            chunk.fill(0)
            throw StoreException("ORIGINAL_INTEGRITY_FAILED")
        }
        return chunk
    }

    private fun verifyCaptured(media: CapturedMedia, consume: (ByteArray, Int) -> Unit = { _, _ -> }) {
        val digest = MessageDigest.getInstance("SHA-256")
        for (offset in 0 until media.bytes step CaptureChunkBytes) {
            val chunk = readCaptureChunk(media, offset / CaptureChunkBytes)
            try {
                digest.update(chunk)
                consume(chunk, offset)
            } finally { chunk.fill(0) }
        }
        requireStore(digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) } == media.digest,
            "ORIGINAL_INTEGRITY_FAILED")
    }

    private fun verifyOriginal(sourceId: String, original: JSONObject, bytes: ByteArray? = null): Int {
        val handle = opaque(original.getString("handle"))
        val row = stored("media", handle)
        val size = original.getInt("bytes")
        val digest = original.getString("sha256")
        if (row != null) {
            requireStore(row.getString("sourceId") == sourceId, "FOREIGN_ORIGINAL")
            capturedMedia(row, JSONObject(unseal(row).decodeToString()))?.let { media ->
                requireStore(media.generation == generationLocked() && media.bytes == size && media.digest == digest &&
                    (bytes == null || bytes.size == size && hash(bytes) == digest), "ORIGINAL_INTEGRITY_FAILED")
                verifyCaptured(media)
                return size
            }
        }
        val raw = if (row == null) bytes else originalLocked(handle)
        try {
            requireStore(raw != null && raw.size == size && hash(raw) == digest, "ORIGINAL_INTEGRITY_FAILED")
            if (bytes != null && row != null) requireStore(raw!!.contentEquals(bytes), "ORIGINAL_CONFLICT")
        } finally { if (row != null) raw?.fill(0) }
        return size
    }

    private fun localOriginal(sourceId: String, expectedVersion: JSONObject? = null): JSONObject {
        val source = sourceLocked(sourceId)
        requireStore(tombstoneLocked(sourceId) == null && source != null && !removed(source), "ORIGINAL_UNAVAILABLE")
        if (expectedVersion != null) {
            requireStore(source!!.getString("status") == "active" && !source.getBoolean("isSample") &&
                source.getString("origin") != "shared" && same(version(source), expectedVersion), "STALE_ORIGINAL")
        }
        val original = source!!.getJSONObject("original")
        requireStore(original.getString("availability") == "local", "ORIGINAL_UNAVAILABLE")
        return original
    }

    interface MediaReader : Closeable {
        val size: Int
        fun readAt(position: Long, buffer: ByteArray, offset: Int, length: Int): Int
    }

    fun openCapturedMedia(sourceId: String, generation: Long, digest: String): MediaReader =
        openCapturedMedia(sourceId, generation, digest, null)

    fun openCapturedMedia(sourceId: String, generation: Long, digest: String, expectedVersion: JSONObject?): MediaReader = transaction {
        checkGeneration(generation)
        val original = localOriginal(sourceId, expectedVersion)
        requireStore(original.getString("sha256") == digest, "STALE_ORIGINAL")
        val row = stored("media", original.getString("handle")) ?: throw StoreException("ORIGINAL_MISSING")
        requireStore(row.getString("sourceId") == sourceId && row.getLong("generation") == generation, "FOREIGN_ORIGINAL")
        val media = capturedMedia(row, JSONObject(unseal(row).decodeToString()))
        val legacy = if (media == null) {
            val raw = originalLocked(original.getString("handle")) ?: throw StoreException("ORIGINAL_MISSING")
            if (raw.size != original.getInt("bytes") || hash(raw) != digest) {
                raw.fill(0)
                throw StoreException("ORIGINAL_INTEGRITY_FAILED")
            }
            raw
        } else {
            requireStore(media.bytes == original.getInt("bytes") && media.digest == digest, "ORIGINAL_INTEGRITY_FAILED")
            verifyCaptured(media)
            null
        }
        object : MediaReader {
            override val size = original.getInt("bytes")
            private var closed = false
            private var chunkIndex = -1
            private var cachedChunk: ByteArray? = null

            @Synchronized
            override fun readAt(position: Long, buffer: ByteArray, offset: Int, length: Int): Int {
                require(position >= 0 && offset >= 0 && length >= 0 && offset <= buffer.size - length)
                requireStore(!closed, "ORIGINAL_UNAVAILABLE")
                if (length == 0) return 0
                if (position >= size) return -1
                return transaction {
                    checkGeneration(generation)
                    requireStore(same(localOriginal(sourceId, expectedVersion), original), "STALE_ORIGINAL")
                    val count = minOf(length, size - position.toInt())
                    val start = position.toInt()
                    if (media == null) {
                        checkNotNull(legacy).copyInto(buffer, offset, start, start + count)
                    } else {
                        var copied = 0
                        while (copied < count) {
                            val at = start + copied
                            val index = at / CaptureChunkBytes
                            if (index != chunkIndex) {
                                val chunk = readCaptureChunk(media, index)
                                cachedChunk?.fill(0)
                                cachedChunk = chunk
                                chunkIndex = index
                            }
                            val chunk = checkNotNull(cachedChunk)
                            val inside = at % CaptureChunkBytes
                            val step = minOf(count - copied, chunk.size - inside)
                            chunk.copyInto(buffer, offset + copied, inside, inside + step)
                            copied += step
                        }
                    }
                    count
                }
            }

            @Synchronized
            override fun close() {
                closed = true
                legacy?.fill(0)
                cachedChunk?.fill(0)
                cachedChunk = null
            }
        }
    }
    fun stagedOriginal(handle: String): ByteArray? = transaction { opaque(handle);stored("media",handle)?.let { requireStore(tombstoneLocked(it.getString("sourceId"))==null,"SOURCE_REMOVED") };originalLocked(handle) }
    fun original(sourceId: String): ByteArray = transaction {
        readOriginalLocked(sourceId, localOriginal(sourceId))
    }

    fun openLocalTextOriginal(sourceId: String, generation: Long, expectedVersion: JSONObject): ByteArray = transaction {
        checkGeneration(generation)
        val original = localOriginal(sourceId, expectedVersion)
        val media = originalMediaLocked(sourceId, original, generation, MaxTextOriginalBytes)
        readOriginalLocked(sourceId, media)
    }

    private fun readOriginalLocked(sourceId: String, o: JSONObject): ByteArray {
        val row=stored("media",o.getString("handle"));requireStore(row?.getString("sourceId")==sourceId,"FOREIGN_ORIGINAL")
        val bytes=originalLocked(o.getString("handle"));requireStore(bytes!=null&&hash(bytes)==o.getString("sha256")&&bytes.size==o.getInt("bytes"),"ORIGINAL_INTEGRITY_FAILED");return bytes!!
    }
    fun execute(effect: String,sourceId: String,generation: Long,originalBytes: ByteArray?=null,
        expectedCloudConsentRevision: Long? = null): String = transaction {
        if (expectedCloudConsentRevision != null && JSONObject(effect).optString("kind") == "commit_source") {
            val consent = purposeConsentLocked()
            requireStore(consent.cloudAi && consent.revision == expectedCloudConsentRevision, "ANALYSIS_SCOPE_DENIED")
        }
        checkGeneration(generation);opaque(sourceId)
        val e=JSONObject(effect);val kind=e.getString("kind");val key=opaque(e.getString("idempotencyKey"));val id=opaque(e.getString("id"))
        if(kind=="query_receipt") {
            val target=e.getString("targetKey");val row=stored("receipt",target)
            requireStore(row==null||row.getString("sourceId")==sourceId,"FOREIGN_RECEIPT")
            val saved=readObject("receipt",target)
            if(saved!=null) requireStore((0 until saved.getJSONArray("attemptIds").length()).any { saved.getJSONArray("attemptIds").getString(it)==e.getString("targetId") },"FOREIGN_RECEIPT_TARGET")
            return@transaction canonical(if(saved==null) obj("type" to "receipt_absent","effectId" to id) else obj("type" to "receipt_found","effectId" to id,"receipt" to saved.getJSONObject("receipt")))
        }
        val intent=JSONObject(e.toString()).apply { remove("id") };val fingerprint=hash(canonical(obj("sourceId" to sourceId,"effect" to intent)).toByteArray())
        readObject("receipt",key)?.let { saved ->
            requireStore(stored("receipt",key)!!.getString("sourceId")==sourceId&&saved.getString("fingerprint")==fingerprint,"IDEMPOTENCY_CONFLICT")
            val attempts=saved.getJSONArray("attemptIds");if(!(0 until attempts.length()).any { attempts.getString(it)==id }) { attempts.put(id);put("receipt",key,sourceId,1,canonical(saved).toByteArray()) }
            return@transaction canonical(obj("type" to "receipt","effectId" to id,"receipt" to saved.getJSONObject("receipt")))
        }
        val receiptId="r:"+hash(key.toByteArray());val receipt: JSONObject
        when(kind) {
            "stage_original" -> {
                val o=e.getJSONObject("original");val handle=o.getString("handle")
                val size=verifyOriginal(sourceId,o,originalBytes)
                if(stored("media",handle)==null) stage(sourceId,handle,checkNotNull(originalBytes))
                receipt=obj("kind" to "original_staged","sha256" to o.getString("sha256"),"bytes" to size,"handle" to handle,"receiptId" to receiptId)
            }
            "commit_source" -> {
                val source=e.getJSONObject("source");val outbox=e.getJSONObject("outbox")
                requireStore(source.getString("id")==sourceId&&source.getString("ownerId")==ownerId&&source.getInt("schemaVersion")==1&&outbox.getString("sourceId")==sourceId,"FOREIGN_SOURCE")
                for(field in listOf("rowRevision","contentRevision","sourceEpoch")) requireStore(source.getLong(field) in 1..9_007_199_254_740_991,"INVALID_REVISION")
                for((name,value) in listOf("source" to source,"outbox" to outbox)) { val exact=e.getString(name+"Json");requireStore(same(JSONObject(exact),value)&&hash(exact.toByteArray())==e.getString(name+"Sha256"),"EXACT_UTF8_HASH_MISMATCH") }
                val before=sourceMetadataLocked(sourceId)?.value;requireStore(tombstoneLocked(sourceId)==null,"SOURCE_REMOVED");requireStore(same(version(before),e.opt("baseVersion"))&&same(version(source),outbox.getJSONObject("version")),"SOURCE_CAS_CONFLICT");requireStore(before==null||!removed(before),"SOURCE_REMOVED")
                source.optJSONObject("original")?.let { o -> if(o.getString("availability")=="local") {
                    requireStore(stored("media",o.getString("handle"))?.getString("sourceId")==sourceId,"ORIGINAL_MISSING")
                    verifyOriginal(sourceId,o)
                } }
                val metadata=JSONObject(source.toString()).put("content",JSONObject.NULL).put("correction",JSONObject.NULL);val revision=source.getLong("rowRevision")
                put("source",sourceId,sourceId,revision,canonical(metadata).toByteArray())
                for((field,type) in listOf("content" to "interpretation","correction" to "correction")) { val value=source.optJSONObject(field);if(value!=null) put(type,sourceId,sourceId,revision,canonical(value).toByteArray()) else db.delete("records","kind=? AND id=?",arrayOf(type,sourceId)) }
                put("outbox",key,sourceId,revision,e.getString("outboxJson").toByteArray())
                if(removed(source)) put("tombstone",sourceId,sourceId,revision,canonical(obj("sourceId" to sourceId,"rowRevision" to revision,"contentRevision" to source.getLong("contentRevision"),"sourceEpoch" to source.getLong("sourceEpoch"),"serverSequence" to null)).toByteArray())
                cache.delete("records","source=?",arrayOf(sourceId))
                receipt=obj("kind" to "source_committed","sourceSha256" to e.getString("sourceSha256"),"outboxSha256" to e.getString("outboxSha256"),"version" to version(source),"receiptId" to receiptId)
            }
            "apply_index" -> {
                val source=sourceLocked(sourceId);requireStore(e.getString("sourceId")==sourceId&&source!=null&&same(version(source),e.getJSONObject("version")),"STALE_PROJECTION")
                val exact=e.getString("projectionJson");val projection=e.getJSONObject("projection")
                requireStore(same(JSONObject(exact),projection)&&hash(exact.toByteArray())==e.getString("projectionSha256")&&projection.getString("sourceId")==sourceId&&same(version(source),version(projection)),"EXACT_UTF8_HASH_MISMATCH")
                cache.delete("records","source=?",arrayOf(sourceId))
                if(removed(source!!)) { requireStore(e.getBoolean("removeOriginal")&&same(e.getJSONArray("purgeScopes"),JSONArray(purgeScopes)),"INCOMPLETE_PURGE_SCOPE");purgeLocked(sourceId) }
                else { requireStore(!e.getBoolean("removeOriginal"),"INVALID_PURGE");put("projection_seed",sourceId,sourceId,source.getLong("rowRevision"),exact.toByteArray());if(projection.getBoolean("indexable")) put("projection",sourceId,sourceId,source.getLong("rowRevision"),exact.toByteArray(),cache) }
                db.delete("records","kind='outbox' AND source=?",arrayOf(sourceId))
                receipt=obj("kind" to "index_applied","projectionSha256" to e.getString("projectionSha256"),"version" to e.getJSONObject("version"),"receiptId" to receiptId,"purgedScopes" to e.getJSONArray("purgeScopes"))
            }
            else -> throw StoreException("UNSUPPORTED_SOURCE_EFFECT")
        }
        put("receipt",key,sourceId,1,canonical(obj("fingerprint" to fingerprint,"receipt" to receipt,"attemptIds" to JSONArray().put(id))).toByteArray())
        canonical(obj("type" to "receipt","effectId" to id,"receipt" to receipt))
    }
    private fun recordKeys(selection: String,args: Array<String> = emptyArray()): List<Pair<String,String>> = db.rawQuery("SELECT kind,id FROM records WHERE $selection",args).use { c -> buildList { while(c.moveToNext()) add(c.getString(0) to c.getString(1)) } }
    private fun purgeLocked(sourceId: String) {
        requireStore(count("SELECT count(*) FROM records WHERE kind='notification' AND source=?",arrayOf(sourceId))==0L,"NOTIFICATION_CANCELLATION_REQUIRED")
        val controls=recordKeys("kind='journal' AND source=?",arrayOf(sourceId)).mapNotNull { (_,id) -> readObject("journal",id)?.takeIf { tombstoneJournal(it,sourceId) }?.let { id to it } }.toMap()
        val effects=controls.values.flatMap(::journalEffects).associateBy { it.getString("id") }
        val receipts=effects.values.mapNotNull { e -> deletionReceipt(e)?.let { e.getString("idempotencyKey") to it } }.toMap()
        val fingerprints=effects.values.filter { it.getString("kind") in listOf("commit_source","apply_index") }.associate { e ->
            val intent=JSONObject(e.toString()).apply { remove("id") };e.getString("idempotencyKey") to hash(canonical(obj("sourceId" to sourceId,"effect" to intent)).toByteArray())
        }
        val retained=mutableSetOf<Pair<String,String>>()
        for((kind,id) in recordKeys("source=? AND kind IN ('claim','receipt','outcome')",arrayOf(sourceId))) {
            val saved=readObject(kind,id) ?: continue
            val keep=when(kind) {
                "claim" -> controls[saved.optString("runId")]?.let { journalEffects(it).any { e -> same(e,saved.optJSONObject("effect")) } } ?: false
                "receipt" -> receipts[id]?.let { same(saved.optJSONObject("receipt"),it)&&saved.optString("fingerprint")==fingerprints[id] } ?: false
                "outcome" -> controlOutcome(saved,effects,receipts)
                else -> false
            };if(keep) retained.add(kind to id)
        }
        for((kind,id) in recordKeys("source=? AND kind NOT IN ('source','tombstone','sentinel')",arrayOf(sourceId))) {
            if(kind=="journal"&&id in controls) continue
            if((kind to id) in retained) continue
            if(kind=="media") { val file=mediaFile(id);requireStore(!file.exists()||file.delete(),"MEDIA_PURGE_FAILED") }
            db.delete("records","kind=? AND id=?",arrayOf(kind,id))
        };cache.delete("records","source=?",arrayOf(sourceId))
    }
    fun pending(): List<String> = transaction { recordKeys("kind='outbox'").map { (_,id) -> read("outbox",id)!!.toString(Charsets.UTF_8) } }
    // JSONObject typed getters coerce strings and truncate fractional numbers.
    // Authority is an external control boundary: validate raw values before any
    // recovery metadata, tombstone or cache mutation, then use only this form.
    private fun authorityInteger(value: JSONObject,key: String,zero: Boolean=false): Long {
        val raw=value.opt(key) as? Number ?: throw StoreException("INVALID_REVISION")
        val number=raw.toDouble();val integer=raw.toLong();val minimum=if(zero) 0L else 1L
        requireStore(number.isFinite()&&integer in minimum..9_007_199_254_740_991&&number==integer.toDouble(),"INVALID_REVISION")
        return integer
    }
    private fun authorityString(value: JSONObject,key: String) = value.opt(key) as? String ?: throw StoreException("AUTHORITY_REQUIRED")
    private fun checkRecovery(sequence: Long,digest: String,attempt: String? = null) {
        val completed=meta("sequence")!!.toLong();val pending=(meta("recoverySequence") ?: "0").toLong()
        requireStore(sequence>=maxOf(completed,pending),"STALE_AUTHORITY")
        if(sequence==pending) meta("recoveryDigest")?.takeIf { it.isNotEmpty() }?.let { requireStore(it==digest,"AUTHORITY_SNAPSHOT_CONFLICT") }
        if(sequence==completed) meta("authorityDigest")?.takeIf { it.isNotEmpty() }?.let { requireStore(it==digest,"AUTHORITY_SNAPSHOT_CONFLICT") }
        // The authority digest identifies a snapshot. Each rebuild has its own
        // attempt so an overlapping rebuild cannot reset a published index.
        if (attempt != null) requireStore(meta("recoveryAttempt") == attempt, "RECOVERY_SUPERSEDED")
    }
    fun recover(authority: String) = lock.withLock {
        requireStore(!closed,"STORE_CLOSED");ready=false;val a=JSONObject(authority)
        val schema=authorityInteger(a,"schemaVersion");val policy=authorityInteger(a,"policyVersion")
        val confirmed=a.opt("confirmed");val suppliedOwner=authorityString(a,"ownerId")
        requireStore(schema==1L&&policy==1L&&suppliedOwner==ownerId&&confirmed is Boolean&&confirmed,"AUTHORITY_REQUIRED")
        val sequence=authorityInteger(a,"sequence",zero=true)
        val tombstones=a.opt("tombstones") as? JSONArray ?: throw StoreException("AUTHORITY_REQUIRED")
        val normalized=(0 until tombstones.length()).map { index ->
            val item=tombstones.opt(index) as? JSONObject ?: throw StoreException("AUTHORITY_REQUIRED")
            val epoch=authorityInteger(item,"sourceEpoch")
            val row=if(item.has("rowRevision")) authorityInteger(item,"rowRevision") else 1L
            obj("sourceId" to opaque(authorityString(item,"sourceId")),"sourceEpoch" to epoch,"rowRevision" to row)
        }.sortedBy { it.getString("sourceId") }
        requireStore(normalized.map { it.getString("sourceId") }.toSet().size==normalized.size,"DUPLICATE_TOMBSTONE")
        val snapshotDigest=hash(canonical(obj("ownerId" to ownerId,"sequence" to sequence,"tombstones" to JSONArray(normalized),"schemaVersion" to 1,"policyVersion" to 1)).toByteArray())
        if(meta("deleting")=="1") finishErase()
        val attempt = UUID.randomUUID().toString()
        transaction {
            checkRecovery(sequence,snapshotDigest)
            setMeta("ready","0")
            setMeta("recoverySequence",sequence.toString())
            setMeta("recoveryAttempt",attempt)
            setMeta("recoveryDigest",snapshotDigest)
        }
        for(tombstone in normalized) transaction {
            checkRecovery(sequence,snapshotDigest,attempt)
            val id=opaque(tombstone.getString("sourceId"));val epoch=tombstone.getLong("sourceEpoch");val before=sourceMetadataLocked(id)?.value
            requireStore(epoch>0&&(before==null||epoch>=before.getLong("sourceEpoch")),"STALE_TOMBSTONE")
            val prior=tombstoneLocked(id)
            if(prior!=null&&epoch<prior.getLong("sourceEpoch")) {
                // Old full erase could inflate the local marker and clear its server sequence.
                // Only an exact completed snapshot may replay while retaining that marker.
                requireStore(before==null&&prior.opt("serverSequence")===JSONObject.NULL&&meta("sequence")==sequence.toString()&&meta("authorityDigest")==snapshotDigest,"STALE_TOMBSTONE")
                purgeLocked(id)
                return@transaction
            }
            val rowRevision=maxOf(before?.getLong("rowRevision") ?: prior?.getLong("rowRevision") ?: 1,tombstone.getLong("rowRevision"))
            val marker=obj("sourceId" to id,"rowRevision" to rowRevision,"contentRevision" to (before?.getLong("contentRevision") ?: prior?.getLong("contentRevision") ?: 1),"sourceEpoch" to epoch,"serverSequence" to sequence)
            put("tombstone",id,id,rowRevision,canonical(marker).toByteArray())
            if(before!=null) { val source=JSONObject(before.toString()).put("status","deleted").put("uploadStatus","purging").put("sourceEpoch",epoch).put("rowRevision",rowRevision);for(k in listOf("original","content","correction","sourceDeclaredAt")) source.put(k,JSONObject.NULL);put("source",id,id,rowRevision,canonical(source).toByteArray()) }
            db.delete("records","source=? AND kind IN ('interpretation','correction')",arrayOf(id));purgeLocked(id)
        }
        transaction { checkRecovery(sequence,snapshotDigest,attempt);for((_,id) in recordKeys("kind='source'")) { sourceMetadataLocked(id)?.value?.let { if(removed(it)) purgeLocked(id) } };cache.delete("records",null,null) }
        val ids = transaction {
            checkRecovery(sequence,snapshotDigest,attempt)
            recordKeys("kind='source'").map { it.second }
        }
        for(id in ids) transaction {
            checkRecovery(sequence,snapshotDigest,attempt)
            val source=searchableSourceLocked(id) ?: return@transaction
            for((kind,candidate) in recordKeys("source=? AND kind IN ('outbox','projection_seed')",arrayOf(id))) {
                val body=readObject(kind,candidate)!!;val projection=if(kind=="outbox") body.getJSONObject("projection") else body
                if(same(version(source),version(projection))&&projection.getBoolean("indexable")) { put("projection",id,id,source.getLong("rowRevision"),canonical(projection).toByteArray(),cache);break }
            }
        }
        transaction {
            checkRecovery(sequence,snapshotDigest,attempt)
            for((_,id) in recordKeys("kind='source'")) sourceMetadataLocked(id)?.value?.let { if(removed(it)) purgeLocked(id) }
            val registered=recordKeys("kind='media'").map { hash(it.second.toByteArray())+".blob" }.toSet()
            media.listFiles()?.filter { it.name !in registered }?.forEach { requireStore(it.delete(),"ORPHAN_PURGE_FAILED") }
            privateRoot.listFiles()?.filter { it.extension=="tmp" }?.forEach { requireStore(it.delete(),"TEMP_PURGE_FAILED") }
            setMeta("sequence",sequence.toString());setMeta("authorityDigest",snapshotDigest);setMeta("recoverySequence","0");setMeta("recoveryDigest","");setMeta("recoveryAttempt","");setMeta("ready","1");ready=true
        }
    }
    private fun searchableSourceLocked(id: String): JSONObject? {
        if(tombstoneLocked(id)!=null) return null
        val metadata=sourceMetadataLocked(id) ?: return null
        if(removed(metadata.value)||metadata.value.optString("status")=="hidden") return null
        return materializedSourceLocked(metadata)
    }
    private fun currentProjection(id: String, source: JSONObject, generation: Long): String? {
        val row = stored("projection", id, cache) ?: return null
        if (row.getLong("generation") != generation || row.getLong("rowRevision") != source.getLong("rowRevision")) return null
        val plain = unseal(row).decodeToString()
        val projection = JSONObject(plain)
        requireStore(projection.getString("sourceId") == id, "FOREIGN_PROJECTION")
        return plain.takeIf { same(version(source), version(projection)) && projection.getBoolean("indexable") }
    }

    fun projections(): List<String> = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        cache.rawQuery("SELECT id FROM records WHERE kind='projection'", null).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    val id = rows.getString(0)
                    val source = searchableSourceLocked(id) ?: continue
                    currentProjection(id, source, generation)?.let(::add)
                }
            }
        }
    }

    data class StagedIngest(
        val runId: String,
        val sourceId: String,
        val generation: Long,
        val sourceEpoch: Long,
        val handle: String,
        val kind: String,
        val startedAtMs: Long,
        val stopAtMs: Long,
        val descriptor: String,
    )

    /** Local captures whose original was durably staged before the Source transaction. */
    fun stagedIngests(): List<StagedIngest> = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        recordKeys("kind='journal' AND source NOT IN (SELECT id FROM records WHERE kind='source')").mapNotNull { (_, id) ->
            val journal = stored("journal", id) ?: return@mapNotNull null
            val sourceId = journal.getString("sourceId")
            if (journal.getLong("generation") != generation || tombstoneLocked(sourceId) != null) return@mapNotNull null
            val state = JSONObject(unseal(journal).decodeToString()).getJSONObject("state")
            if (!state.isNull("baseVersion")) return@mapNotNull null
            val source = state.getJSONObject("source")
            val kind = source.getString("kind")
            if (kind !in setOf("note", "web", "audio", "photo", "video") ||
                source.getBoolean("isSample") || source.getString("origin") == "shared") {
                return@mapNotNull null
            }
            val original = source.optJSONObject("original") ?: return@mapNotNull null
            val handle = original.getString("handle")
            val media = stored("media", handle) ?: return@mapNotNull null
            val manifest = JSONObject(unseal(media).decodeToString())
            val spec = state.getJSONObject("spec")
            requireStore(source.getString("ownerId") == ownerId && spec.getString("ownerId") == ownerId &&
                spec.getString("runId") == id && source.getString("id") == sourceId &&
                media.getString("sourceId") == sourceId && media.getLong("generation") == generation &&
                manifest.getString("sha256") == original.getString("sha256") && manifest.getInt("bytes") == original.getInt("bytes"),
                "RECORD_BINDING_FAILED")
            StagedIngest(id, sourceId, generation, source.getLong("sourceEpoch"), handle, kind,
                spec.getLong("startedAtMs"), spec.getLong("stopAtMs"), canonical(source))
        }
    }

    data class RecordingDraft(val id: String, val generation: Long, val startedAtMs: Long)

    fun beginRecording(id: String, generation: Long, startedAtMs: Long): RecordingDraft = transaction {
        opaque(id)
        checkGeneration(generation)
        requireStore(ready && tombstoneLocked(id) == null && sourceLocked(id) == null &&
            stored("recording", id) == null && startedAtMs >= 0, "INVALID_RECORDING")
        put("recording", id, id, 1, canonical(obj("startedAtMs" to startedAtMs, "chunks" to 0, "bytes" to 0)).encodeToByteArray())
        RecordingDraft(id, generation, startedAtMs)
    }

    private fun recording(draft: RecordingDraft): JSONObject {
        checkGeneration(draft.generation)
        requireStore(tombstoneLocked(draft.id) == null, "SOURCE_REMOVED")
        val value = readObject("recording", opaque(draft.id)) ?: throw StoreException("RECORDING_UNAVAILABLE")
        requireStore(value.getLong("startedAtMs") == draft.startedAtMs, "RECORD_BINDING_FAILED")
        return value
    }

    fun appendRecording(draft: RecordingDraft, pcm: ByteArray) = transaction {
        val value = recording(draft)
        val count = value.getInt("chunks")
        val size = value.getInt("bytes")
        requireStore(pcm.size in 2..32_000 && pcm.size % 2 == 0 && size + pcm.size <= RECORDING_PCM_LIMIT,
            "INVALID_RECORDING_CHUNK")
        put("recording_chunk", "${draft.id}:$count", draft.id, count + 1L, pcm)
        put("recording", draft.id, draft.id, count + 2L,
            canonical(value.put("chunks", count + 1).put("bytes", size + pcm.size)).encodeToByteArray())
    }

    fun pendingRecordings(): List<RecordingDraft> = transaction {
        val generation = generationLocked()
        recordKeys("kind='recording' AND generation=?", arrayOf(generation.toString())).mapNotNull { (_, id) ->
            if (tombstoneLocked(id) != null) null
            else readObject("recording", id)?.let { RecordingDraft(id, generation, it.getLong("startedAtMs")) }
        }
    }

    private fun writeRecordingPcm(draft: RecordingDraft, output: (ByteArray) -> Unit): Int {
        val value = recording(draft)
        val size = value.getInt("bytes")
        requireStore(size in 0..RECORDING_PCM_LIMIT, "INVALID_RECORDING")
        var readBytes = 0
        repeat(value.getInt("chunks")) { index ->
            val chunk = read("recording_chunk", "${draft.id}:$index") ?: throw StoreException("RECORDING_UNAVAILABLE")
            try {
                requireStore(chunk.size in 2..32_000 && chunk.size % 2 == 0 && readBytes + chunk.size <= size,
                    "INVALID_RECORDING_CHUNK")
                output(chunk)
                readBytes += chunk.size
            } finally { chunk.fill(0) }
        }
        requireStore(readBytes == size, "RECORD_BINDING_FAILED")
        return size
    }

    fun stageRecording(draft: RecordingDraft, header: (Int) -> ByteArray): CapturedMedia? = transaction {
        val size = recording(draft).getInt("bytes")
        if (size == 0) return@transaction null
        stored("media", draft.id)?.let { row ->
            val media = capturedMedia(row, JSONObject(unseal(row).decodeToString()))
            requireStore(media != null && media.generation == draft.generation && media.kind == "audio" &&
                media.time == draft.startedAtMs, "RECORD_BINDING_FAILED")
            return@transaction media
        }
        stageCapturedMediaLocked(draft.id, "audio", draft.startedAtMs) { output ->
            output.write(header(size))
            writeRecordingPcm(draft, output::write)
        }
    }

    fun finishRecording(draft: RecordingDraft) = transaction {
        val value = recording(draft)
        requireStore(value.getInt("bytes") == 0 || sourceLocked(draft.id) != null, "RECORDING_NOT_SAVED")
        db.delete("records", "source=? AND kind IN ('recording','recording_chunk')", arrayOf(draft.id))
        Unit
    }

    enum class LocalSourceScope { ALL, MINE, SAVED }

    data class LocalSourceWindow(val ids: List<String>, val generation: Long, val hasMore: Boolean)

    class LocalSourceCursor internal constructor(
        internal val generation: Long, internal val time: Long, internal val id: String,
        internal val prefixSize: Int, internal val prefixHash: String,
        internal val scope: LocalSourceScope = LocalSourceScope.ALL,
    )

    data class LocalSourcePage(
        val sources: List<JSONObject>, val generation: Long, val next: LocalSourceCursor?, val restarted: Boolean,
    )

    /** Recent personal sources, including originals that have not been analyzed. */
    fun localSourceWindow(): LocalSourceWindow = localSourceWindow(LocalSourceScope.ALL)

    fun localSourceWindow(scope: LocalSourceScope): LocalSourceWindow = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        val recent = localSourcesLocked(generation, scope)
        LocalSourceWindow(recent.take(128).map { it.getString("id") }, generation, recent.size > 128)
    }

    fun localSourcePage(after: LocalSourceCursor? = null): LocalSourcePage =
        localSourcePage(after, LocalSourceScope.ALL)

    fun localSourcePage(after: LocalSourceCursor?, scope: LocalSourceScope): LocalSourcePage = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        val ordered = localSourcesLocked(generation, scope)
        val anchor = after?.takeIf { it.generation == generation && it.scope == scope }?.let { cursor ->
            ordered.indexOfFirst { it.getLong("recordedAtMs") == cursor.time && it.getString("id") == cursor.id }
        } ?: -1
        val start = if (after != null && anchor >= 0 && anchor + 1 == after.prefixSize &&
            localSourcePrefixHash(ordered, anchor + 1) == after.prefixHash) anchor + 1 else 0
        val end = minOf(start + 128, ordered.size)
        val next = if (end < ordered.size) {
            val last = ordered[end - 1]
            LocalSourceCursor(generation, last.getLong("recordedAtMs"), last.getString("id"), end,
                localSourcePrefixHash(ordered, end), scope)
        } else null
        val page = ordered.subList(start, end).map { source ->
            if (source.getString("kind") in setOf("note", "web")) {
                val current = checkNotNull(sourceMetadataLocked(source.getString("id")))
                materializedSourceLocked(current)
            } else source
        }
        LocalSourcePage(page, generation, next, after != null && start == 0)
    }

    private fun localSourcesLocked(generation: Long, scope: LocalSourceScope = LocalSourceScope.ALL) =
        personalSourcesLocked(generation) { source ->
            if (source.getString("status") !in setOf("active", "origin_missing")) return@personalSourcesLocked false
            if (scope == LocalSourceScope.ALL) return@personalSourcesLocked true
            val isReading = if (source.getString("kind") == "web") {
                true
            } else {
                val meta = sourceMetadataLocked(source.getString("id")) ?: return@personalSourcesLocked false
                materializedSourceLocked(meta).optJSONObject("content")?.optString("purpose") == "reference"
            }
            (scope == LocalSourceScope.SAVED) == isReading
        }

    private fun localSourcePrefixHash(ordered: List<JSONObject>, size: Int): String {
        val prefix = JSONArray()
        for (index in 0 until size) {
            val source = ordered[index]
            prefix.put(JSONArray().put(source.getString("id")).put(source.getLong("recordedAtMs")).put(version(source)))
        }
        return hash(canonical(prefix).encodeToByteArray())
    }

    data class LocalMediaSources(val ids: List<String>, val generation: Long)

    fun localMediaSources(): LocalMediaSources = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        val ids = personalSourcesLocked(generation) {
            it.getString("status") == "active" && it.getString("kind") in setOf("photo", "video", "audio") &&
                it.getJSONObject("original").getString("availability") == "local"
        }
        LocalMediaSources(ids.map { it.getString("id") }, generation)
    }

    private fun personalSourcesLocked(generation: Long, include: (JSONObject) -> Boolean): List<JSONObject> =
        db.rawQuery("SELECT id FROM records WHERE kind='source'", null).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    val id = rows.getString(0)
                    val entry = sourceMetadataLocked(id) ?: continue
                    val source = entry.value
                    if (entry.row.getLong("generation") != generation || tombstoneLocked(id) != null) continue
                    if (source.getBoolean("isSample") || source.getString("origin") == "shared") continue
                    if (include(source)) {
                        add(source)
                    }
                }
            }
        }.sortedWith(compareByDescending<JSONObject> { it.getLong("recordedAtMs") }.thenBy { it.getString("id") })

    private fun activeLocalSourceLocked(id: String): JSONObject? = searchableSourceLocked(id)?.takeIf {
        it.getString("status") == "active" && !it.getBoolean("isSample") && it.getString("origin") != "shared"
    }

    fun hasCurrentLocalProjection(id: String, generation: Long): Boolean = transaction {
        checkGeneration(generation)
        if (!ready || meta("ready") != "1") return@transaction false
        val source = activeLocalSourceLocked(id) ?: return@transaction false
        currentProjection(id, source, generation) != null
    }

    /** The preparation retains the selection's exact Source version, with its text stored only in the Source. */
    fun recordLocalPreparation(id: String, generation: Long, expectedVersion: String) = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val source = activeLocalSourceLocked(id)
        val expected = JSONObject(expectedVersion)
        requireStore(source != null && same(version(source), expected), "STALE_PREPARATION")
        put("local_preparation", id, id, expected.getLong("rowRevision"), canonical(expected).encodeToByteArray())
    }

    fun localPreparationSources(): List<String> = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        recordKeys("kind='local_preparation' ORDER BY id").mapNotNull { (_, id) ->
            val saved = stored("local_preparation", id) ?: return@mapNotNull null
            requireStore(saved.getString("sourceId") == id && saved.getLong("generation") == generation, "RECORD_BINDING_FAILED")
            val expected = JSONObject(unseal(saved).decodeToString())
            requireStore(saved.getLong("rowRevision") == expected.getLong("rowRevision"), "RECORD_BINDING_FAILED")
            val source = activeLocalSourceLocked(id) ?: return@mapNotNull null
            if (same(version(source), expected)) canonical(source) else null
        }
    }

    data class PreparationSourceSelection(
        val sourceId: String,
        val expectedVersion: String,
    )

    data class LocalPreparationPlan(
        val id: String,
        val title: String,
        val goal: String,
        val createdAtMs: Long,
        val sourceIds: List<String>,
        val changedSourceIds: List<String>,
        val missingCount: Int,
    ) {
        val needsReviewCount: Int
            get() = changedSourceIds.size + missingCount
    }

    private data class PreparationSourceVersion(
        val rowRevision: Long,
        val contentRevision: Long,
        val sourceEpoch: Long,
    ) {
        fun toJson(): JSONObject = obj(
            "rowRevision" to rowRevision,
            "contentRevision" to contentRevision,
            "sourceEpoch" to sourceEpoch,
        )
    }

    private data class PreparationSourceEntry(
        val sourceId: String,
        val version: PreparationSourceVersion,
    ) {
        fun toJson(): JSONObject = obj("sourceId" to sourceId, "version" to version.toJson())
    }

    private data class StoredPreparationPlan(
        val id: String,
        val title: String,
        val goal: String,
        val createdAtMs: Long,
        val revision: Long,
        val entries: List<PreparationSourceEntry>,
    )

    private fun planRecordSource(planId: String): String =
        "local_preparation_plan:" + hash(planId.encodeToByteArray())

    private fun normalizedPreparationText(value: String, required: Boolean, maxBytes: Int): String {
        val utf8 = value.encodeToByteArray()
        requireStore(utf8.size <= maxBytes, "INVALID_PREPARATION_PLAN")
        requireStore(value.none { it.isISOControl() && it !in "\t\n\r" }, "INVALID_PREPARATION_PLAN")
        val trimmed = value.trim()
        if (required) requireStore(trimmed.isNotEmpty(), "INVALID_PREPARATION_PLAN")
        return trimmed
    }

    private fun parsePreparationVersion(obj: JSONObject, errorCode: String = "INVALID_PREPARATION_PLAN"): PreparationSourceVersion {
        requireStore(obj.length() == 3, errorCode)
        fun positiveLong(key: String): Long {
            val raw = obj.opt(key) as? Number ?: throw StoreException(errorCode)
            val d = raw.toDouble()
            val v = raw.toLong()
            requireStore(d.isFinite() && d == v.toDouble() && v in 1L..9_007_199_254_740_991L, errorCode)
            return v
        }
        return PreparationSourceVersion(
            rowRevision = positiveLong("rowRevision"),
            contentRevision = positiveLong("contentRevision"),
            sourceEpoch = positiveLong("sourceEpoch"),
        )
    }

    private fun sourcePreparationVersion(metadata: JSONObject): PreparationSourceVersion? = runCatching {
        PreparationSourceVersion(
            rowRevision = metadata.getLong("rowRevision"),
            contentRevision = metadata.getLong("contentRevision"),
            sourceEpoch = metadata.getLong("sourceEpoch"),
        )
    }.getOrNull()

    private fun validatePreparationSelections(sources: List<PreparationSourceSelection>): List<PreparationSourceEntry> {
        requireStore(sources.size <= 1_024, "INVALID_PREPARATION_PLAN")
        val entries = mutableListOf<PreparationSourceEntry>()
        val seen = mutableMapOf<String, PreparationSourceVersion>()
        for (selection in sources) {
            opaque(selection.sourceId)
            requireStore(selection.expectedVersion.encodeToByteArray().size <= 4_096, "INVALID_PREPARATION_PLAN")
            val versionObj = try { JSONObject(selection.expectedVersion) } catch (_: Exception) {
                throw StoreException("INVALID_PREPARATION_PLAN")
            }
            val expected = parsePreparationVersion(versionObj)
            val existing = seen[selection.sourceId]
            if (existing != null) {
                requireStore(existing == expected, "STALE_PREPARATION")
                continue
            }
            seen[selection.sourceId] = expected
            entries.add(PreparationSourceEntry(selection.sourceId, expected))
        }
        return entries
    }

    private enum class PlanSourceState { CURRENT, CHANGED, UNAVAILABLE }

    private fun classifyLocalPreparationSourceLocked(
        sourceId: String,
        expectedVersion: PreparationSourceVersion,
        generation: Long,
    ): PlanSourceState {
        if (tombstoneLocked(sourceId) != null) return PlanSourceState.UNAVAILABLE
        val meta = sourceMetadataLocked(sourceId) ?: return PlanSourceState.UNAVAILABLE
        if (meta.row.getLong("generation") != generation) return PlanSourceState.UNAVAILABLE
        val value = meta.value
        if (value.optString("status") != "active") return PlanSourceState.UNAVAILABLE
        if (value.opt("isSample") != false) return PlanSourceState.UNAVAILABLE
        val origin = value.optString("origin")
        if (origin !in setOf("own_capture", "attested_own_import", "unknown_import")) return PlanSourceState.UNAVAILABLE
        val currentVersion = sourcePreparationVersion(value) ?: return PlanSourceState.UNAVAILABLE
        return if (currentVersion == expectedVersion) PlanSourceState.CURRENT else PlanSourceState.CHANGED
    }

    private fun localPreparationPlanRecordLocked(planId: String, generation: Long): StoredPreparationPlan? {
        val saved = stored("local_preparation_plan", planId) ?: return null
        requireStore(
            saved.getString("sourceId") == planRecordSource(planId) && saved.getLong("generation") == generation,
            "RECORD_BINDING_FAILED",
        )
        val payload = try { JSONObject(unseal(saved).decodeToString(throwOnInvalidSequence = true)) } catch (e: StoreException) {
            throw e
        } catch (_: Exception) {
            throw StoreException("RECORD_BINDING_FAILED")
        }
        requireStore(
            payload.optInt("schemaVersion", -1) == 1 &&
                payload.optString("ownerId") == ownerId &&
                payload.optString("id") == planId &&
                payload.optLong("revision", -1L) == saved.getLong("rowRevision"),
            "RECORD_BINDING_FAILED",
        )
        val rawTitle = payload.opt("title") as? String ?: throw StoreException("RECORD_BINDING_FAILED")
        val rawGoal = payload.opt("goal") as? String ?: throw StoreException("RECORD_BINDING_FAILED")
        val title = try { normalizedPreparationText(rawTitle, required = true, maxBytes = 1_024) } catch (_: Exception) {
            throw StoreException("RECORD_BINDING_FAILED")
        }
        val goal = try { normalizedPreparationText(rawGoal, required = false, maxBytes = 4_096) } catch (_: Exception) {
            throw StoreException("RECORD_BINDING_FAILED")
        }
        requireStore(title == rawTitle && goal == rawGoal, "RECORD_BINDING_FAILED")
        val createdRaw = payload.opt("createdAtMs") as? Number ?: throw StoreException("RECORD_BINDING_FAILED")
        val createdAtMs = createdRaw.toLong()
        requireStore(createdRaw.toDouble().isFinite() && createdRaw.toDouble() == createdAtMs.toDouble() &&
            createdAtMs in 0L..9_007_199_254_740_991L, "RECORD_BINDING_FAILED")
        val rawSources = payload.optJSONArray("sources") ?: throw StoreException("RECORD_BINDING_FAILED")
        requireStore(rawSources.length() <= 1_024, "RECORD_BINDING_FAILED")
        val entries = mutableListOf<PreparationSourceEntry>()
        val seen = mutableSetOf<String>()
        for (i in 0 until rawSources.length()) {
            val item = rawSources.optJSONObject(i) ?: throw StoreException("RECORD_BINDING_FAILED")
            requireStore(item.length() == 2, "RECORD_BINDING_FAILED")
            val sourceId = item.opt("sourceId") as? String ?: throw StoreException("RECORD_BINDING_FAILED")
            val verObj = item.optJSONObject("version") ?: throw StoreException("RECORD_BINDING_FAILED")
            opaque(sourceId)
            requireStore(seen.add(sourceId), "RECORD_BINDING_FAILED")
            entries.add(PreparationSourceEntry(sourceId, parsePreparationVersion(verObj, "RECORD_BINDING_FAILED")))
        }
        return StoredPreparationPlan(planId, title, goal, createdAtMs, saved.getLong("rowRevision"), entries)
    }

    private fun saveLocalPreparationPlanLocked(plan: StoredPreparationPlan) {
        val sourcesArray = JSONArray().apply { plan.entries.forEach { put(it.toJson()) } }
        val payload = obj(
            "schemaVersion" to 1,
            "ownerId" to ownerId,
            "id" to plan.id,
            "title" to plan.title,
            "goal" to plan.goal,
            "createdAtMs" to plan.createdAtMs,
            "revision" to plan.revision,
            "sources" to sourcesArray,
        )
        put("local_preparation_plan", plan.id, planRecordSource(plan.id), plan.revision, canonical(payload).encodeToByteArray())
    }

    /** Returns durable owner-local preparation plans ordered by ascending createdAtMs (id tie-breaker). */
    fun localPreparationPlans(): List<LocalPreparationPlan> = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        val plans = recordKeys("kind='local_preparation_plan' ORDER BY id").mapNotNull { (_, id) ->
            opaque(id)
            val record = localPreparationPlanRecordLocked(id, generation) ?: return@mapNotNull null
            val currentIds = mutableListOf<String>()
            val changedIds = mutableListOf<String>()
            var missing = 0
            for (entry in record.entries) {
                when (classifyLocalPreparationSourceLocked(entry.sourceId, entry.version, generation)) {
                    PlanSourceState.CURRENT -> currentIds.add(entry.sourceId)
                    PlanSourceState.CHANGED -> changedIds.add(entry.sourceId)
                    PlanSourceState.UNAVAILABLE -> missing++
                }
            }
            LocalPreparationPlan(
                id = record.id,
                title = record.title,
                goal = record.goal,
                createdAtMs = record.createdAtMs,
                sourceIds = currentIds,
                changedSourceIds = changedIds,
                missingCount = missing,
            )
        }
        plans.sortedWith(compareBy<LocalPreparationPlan> { it.createdAtMs }.thenBy { it.id })
    }

    fun createLocalPreparationPlan(
        id: String,
        title: String,
        goal: String,
        createdAtMs: Long,
        sources: List<PreparationSourceSelection>,
        generation: Long,
    ) = transaction {
        opaque(id)
        val normalizedTitle = normalizedPreparationText(title, required = true, maxBytes = 1_024)
        val normalizedGoal = normalizedPreparationText(goal, required = false, maxBytes = 4_096)
        requireStore(createdAtMs in 0L..9_007_199_254_740_991L, "INVALID_PREPARATION_PLAN")
        val entries = validatePreparationSelections(sources)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        localPreparationPlanRecordLocked(id, generation)?.let { existing ->
            requireStore(
                existing.revision == 1L &&
                    existing.title == normalizedTitle &&
                    existing.goal == normalizedGoal &&
                    existing.createdAtMs == createdAtMs &&
                    existing.entries == entries,
                "STALE_PREPARATION",
            )
            return@transaction
        }
        for (entry in entries) {
            requireStore(
                classifyLocalPreparationSourceLocked(entry.sourceId, entry.version, generation) == PlanSourceState.CURRENT,
                "STALE_PREPARATION",
            )
        }
        saveLocalPreparationPlanLocked(
            StoredPreparationPlan(id, normalizedTitle, normalizedGoal, createdAtMs, 1L, entries)
        )
    }

    fun updateLocalPreparationPlan(id: String, title: String, goal: String, generation: Long) = transaction {
        opaque(id)
        val normalizedTitle = normalizedPreparationText(title, required = true, maxBytes = 1_024)
        val normalizedGoal = normalizedPreparationText(goal, required = false, maxBytes = 4_096)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(id, generation) ?: throw StoreException("STALE_PREPARATION")
        if (existing.title == normalizedTitle && existing.goal == normalizedGoal) return@transaction
        val nextRevision = existing.revision + 1L
        requireStore(nextRevision <= 9_007_199_254_740_991L, "REVISION_EXHAUSTED")
        saveLocalPreparationPlanLocked(existing.copy(title = normalizedTitle, goal = normalizedGoal, revision = nextRevision))
    }

    fun addLocalPreparationSources(
        sources: List<PreparationSourceSelection>,
        planId: String,
        generation: Long,
    ) = transaction {
        opaque(planId)
        val entries = validatePreparationSelections(sources)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(planId, generation) ?: throw StoreException("STALE_PREPARATION")
        for (entry in entries) {
            requireStore(
                classifyLocalPreparationSourceLocked(entry.sourceId, entry.version, generation) == PlanSourceState.CURRENT,
                "STALE_PREPARATION",
            )
        }
        val merged = existing.entries.toMutableList()
        val indexById = merged.mapIndexed { idx, e -> e.sourceId to idx }.toMap().toMutableMap()
        var changed = false
        for (entry in entries) {
            val idx = indexById[entry.sourceId]
            if (idx != null) {
                if (merged[idx].version != entry.version) {
                    merged[idx] = entry
                    changed = true
                }
            } else {
                indexById[entry.sourceId] = merged.size
                merged.add(entry)
                changed = true
            }
        }
        requireStore(merged.size <= 1_024, "INVALID_PREPARATION_PLAN")
        if (!changed) return@transaction
        val nextRevision = existing.revision + 1L
        requireStore(nextRevision <= 9_007_199_254_740_991L, "REVISION_EXHAUSTED")
        saveLocalPreparationPlanLocked(existing.copy(revision = nextRevision, entries = merged))
    }

    /** Acknowledge ONE changed source in ONE plan without touching any other entry or plan. */
    fun acknowledgeLocalPreparationSource(
        planId: String,
        sourceId: String,
        expectedCurrentVersion: String,
        generation: Long,
    ) = transaction {
        opaque(planId)
        opaque(sourceId)
        val versionObj = try { JSONObject(expectedCurrentVersion) } catch (_: Exception) {
            throw StoreException("INVALID_PREPARATION_PLAN")
        }
        val targetVersion = parsePreparationVersion(versionObj)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(planId, generation) ?: throw StoreException("STALE_PREPARATION")
        val idx = existing.entries.indexOfFirst { it.sourceId == sourceId }
        requireStore(idx >= 0, "STALE_PREPARATION")
        requireStore(
            classifyLocalPreparationSourceLocked(sourceId, targetVersion, generation) == PlanSourceState.CURRENT,
            "STALE_PREPARATION",
        )
        if (existing.entries[idx].version == targetVersion) return@transaction
        val updated = existing.entries.toMutableList().apply {
            this[idx] = PreparationSourceEntry(sourceId, targetVersion)
        }
        val nextRevision = existing.revision + 1L
        requireStore(nextRevision <= 9_007_199_254_740_991L, "REVISION_EXHAUSTED")
        saveLocalPreparationPlanLocked(existing.copy(revision = nextRevision, entries = updated))
    }

    /** Prune ONLY deleted/revoked source references from one plan, keeping active (current + changed) links. */
    fun pruneUnavailableLocalPreparationSources(planId: String, generation: Long) = transaction {
        opaque(planId)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(planId, generation) ?: throw StoreException("STALE_PREPARATION")
        val remaining = existing.entries.filter { entry ->
            classifyLocalPreparationSourceLocked(entry.sourceId, entry.version, generation) != PlanSourceState.UNAVAILABLE
        }
        if (remaining.size == existing.entries.size) return@transaction
        val nextRevision = existing.revision + 1L
        requireStore(nextRevision <= 9_007_199_254_740_991L, "REVISION_EXHAUSTED")
        saveLocalPreparationPlanLocked(existing.copy(revision = nextRevision, entries = remaining))
    }

    fun removeLocalPreparationSource(sourceId: String, planId: String, generation: Long) = transaction {
        opaque(sourceId)
        opaque(planId)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(planId, generation) ?: throw StoreException("STALE_PREPARATION")
        val remaining = existing.entries.filterNot { it.sourceId == sourceId }
        if (remaining.size == existing.entries.size) return@transaction
        val nextRevision = existing.revision + 1L
        requireStore(nextRevision <= 9_007_199_254_740_991L, "REVISION_EXHAUSTED")
        saveLocalPreparationPlanLocked(existing.copy(revision = nextRevision, entries = remaining))
    }

    fun deleteLocalPreparationPlan(id: String, generation: Long) = transaction {
        opaque(id)
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        checkGeneration(generation)
        val existing = localPreparationPlanRecordLocked(id, generation) ?: return@transaction
        db.delete(
            "records",
            "kind='local_preparation_plan' AND id=? AND source=? AND revision=? AND generation=?",
            arrayOf(existing.id, planRecordSource(existing.id), existing.revision.toString(), generation.toString()),
        )
        Unit
    }

    internal fun <T> withSearchSnapshot(
        scope: List<String>, evaluate: (List<JSONObject>, List<JSONObject>, Long) -> T
    ): T = transaction {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        val generation = generationLocked()
        val sources = mutableListOf<JSONObject>()
        val indexed = mutableListOf<JSONObject>()
        for (id in scope) {
            val source = searchableSourceLocked(id) ?: continue
            sources.add(source)
            if (currentProjection(id, source, generation) != null) indexed.add(source)
        }
        // Source and cache mutations use the same main DB writer transaction,
        // including mutations from another connection to this Store.
        evaluate(sources, indexed, generation)
    }

    /** Returns search cards and their original-access generation from the same snapshot. */
    fun searchSources(spec: String, processCore: (String) -> String): String = projectionIndex().search(spec, true, processCore)

    private enum class OriginalKind(val status: String, val anchor: String, val maxBytes: Int) {
        PHOTO("photo_original_required", "pixelRange", MaxPhotoOriginalBytes),
        AUDIO("audio_original_required", "endMs", MaxAudioOriginalBytes),
        VIDEO("video_original_required", "atMs", MaxVideoOriginalBytes)
    }
    private data class OriginalRequest(val owner: String, val id: String, val generation: Long, val card: JSONObject)
    private data class CurrentOriginal(val source: JSONObject, val request: JSONObject, val preflight: JSONObject)
    private data class OriginalMedia(val handle: String, val bytes: Int, val sha: String, val generation: Long,
        val revision: Long, val keyVersion: Int, val nonce: String, val captured: CapturedMedia?)
    private data class SelectedOriginal(val response: String, val media: OriginalMedia? = null, val anchor: Any? = null,
        val bytes: ByteArray? = null)
    private data class OpenedOriginal(val response: String, val original: ByteArray? = null)

    fun openPhotoOriginal(access: String, card: String, processCore: (String) -> String): PhotoOriginalResolution =
        openPhotoOriginal(access, card, processCore, ::photoTarget)

    fun openAudioOriginal(access: String, card: String, processCore: (String) -> String): AudioOriginalResolution =
        openSelectedOriginal(access, card, processCore, OriginalKind.AUDIO, ::audioTarget).let { AudioOriginalResolution(it.response, it.original) }

    internal fun openPhotoOriginal(access: String, card: String, processCore: (String) -> String,
        verify: (ByteArray, Any?) -> JSONObject?): PhotoOriginalResolution =
        openSelectedOriginal(access, card, processCore, OriginalKind.PHOTO, verify).let { PhotoOriginalResolution(it.response, it.original) }

    fun openVideoOriginal(access: String, card: String, processCore: (String) -> String): VideoOriginalResolution =
        openVideoOriginal(access, card, processCore, ::videoTarget)

    internal fun openVideoOriginal(access: String, card: String, processCore: (String) -> String,
        verify: (ByteArray, Any?) -> JSONObject?): VideoOriginalResolution =
        openSelectedOriginal(access, card, processCore, OriginalKind.VIDEO, verify).let { VideoOriginalResolution(it.response, it.original) }

    private fun parseOriginalRequest(access: String, card: String): OriginalRequest {
        requireStore(access.toByteArray().size <= 65_536 && card.toByteArray().size <= 4 * 1024 * 1024, "INVALID_ORIGINAL_SELECTION")
        val json = JSONObject(access)
        val originalCard = JSONObject(card)
        val value = json.opt("generation")
        requireStore(value is Int || value is Long, "INVALID_ORIGINAL_SELECTION")
        val generation = (value as Number).toLong()
        requireStore(generation in 1..9_007_199_254_740_991L, "INVALID_ORIGINAL_SELECTION")
        return OriginalRequest(opaque(json.getString("ownerId")), opaque(originalCard.getString("sourceId")), generation, originalCard)
    }

    private fun openSelectedOriginal(access: String, card: String, processCore: (String) -> String, kind: OriginalKind,
        verify: (ByteArray, Any?) -> JSONObject?): OpenedOriginal {
        val selection = parseOriginalRequest(access, card)
        val generation = selection.generation
        val selected = withSelectedOriginal(selection, kind, processCore, { SelectedOriginal(it) }) { original, anchor ->
            val size = original.getLong("bytes")
            if (size !in 1..kind.maxBytes.toLong()) return@withSelectedOriginal SelectedOriginal(originalStatus("unverified_anchor"))
            val descriptor = originalMediaLocked(selection.id, original, generation, kind.maxBytes)
            if (!originalExists(descriptor)) return@withSelectedOriginal SelectedOriginal(originalStatus("missing"))
            SelectedOriginal("", descriptor, anchor, readOriginalLocked(selection.id, descriptor))
        }
        val raw = selected.bytes ?: return OpenedOriginal(selected.response)
        var returned = false
        try {
            val target = verify(raw, selected.anchor)
            val opened = withSelectedOriginal(selection, kind, processCore, { OpenedOriginal(it) }) { original, anchor ->
                val descriptor = originalMediaLocked(selection.id, original, generation, kind.maxBytes)
                when {
                    descriptor != selected.media || !same(anchor, selected.anchor) -> OpenedOriginal(originalStatus("stale"))
                    !originalExists(descriptor) -> OpenedOriginal(originalStatus("missing"))
                    target == null -> OpenedOriginal(originalStatus("unverified_anchor"))
                    else -> OpenedOriginal(obj("schemaVersion" to 1, "ok" to true,
                        "result" to obj("status" to "local", "target" to target)).toString(), raw)
                }
            }
            returned = opened.original != null
            return opened
        } finally { if (!returned) raw.fill(0) }
    }

    /** Verifies the card's text anchor against the exact protected bytes. Both callbacks are
     * synchronous, pure Core calls inside the Store transaction that fenced the selection. */
    fun resolveTextOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String): String =
        withVerifiedTextOriginal(access, card, processCore, processOriginal, { it }) { _, result -> result }

    class QuestionTextSource internal constructor(val record: String, val sourceVersion: String)

    /** The historical name includes derived text: raw media is verified separately, then Core
     * projects the current content/correction and its exact digest in the same selection fence. */
    fun questionTextSource(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String): QuestionTextSource? {
        fun project(source: JSONObject): QuestionTextSource? {
            if (source.getString("status") != "active" || source.getBoolean("isSample") ||
                source.getString("origin") == "shared" || source.isNull("content") ||
                source.getJSONObject("original").getString("availability") != "local") return null
            val envelope = JSONObject(processCore(obj("schemaVersion" to 1, "operation" to "source_inference_snapshot",
                "ownerId" to ownerId, "sources" to JSONArray().put(source)).toString()))
            if (!envelope.optBoolean("ok")) return null
            val result = envelope.getJSONObject("result")
            val records = result.getJSONArray("records")
            val versions = result.getJSONArray("sourceVersions")
            requireStore(records.length() == 1 && versions.length() == 1 &&
                records.getJSONObject(0).getJSONObject("original").getString("id") == source.getString("id") &&
                versions.getJSONObject(0).getString("sourceId") == source.getString("id"), "FOREIGN_QUESTION_SOURCE")
            return QuestionTextSource(canonical(records.getJSONObject(0)), canonical(versions.getJSONObject(0)))
        }
        val kind = when (JSONObject(card).getString("sourceKind")) {
            "note", "web" -> return withVerifiedTextOriginal(access, card, processCore, processOriginal, { null }) { source, response ->
                if (JSONObject(response).optJSONObject("result")?.optString("status") == "local") project(source) else null
            }
            "photo" -> OriginalKind.PHOTO
            "audio" -> OriginalKind.AUDIO
            "video" -> OriginalKind.VIDEO
            else -> return null
        }
        val verify: (ByteArray, Any?) -> JSONObject? = when (kind) {
            OriginalKind.PHOTO -> ::photoTarget
            OriginalKind.AUDIO -> ::audioTarget
            OriginalKind.VIDEO -> ::videoTarget
        }
        val opened = openSelectedOriginal(access, card, processCore, kind, verify)
        try {
            if (opened.original == null || JSONObject(opened.response).getJSONObject("result").getString("status") != "local")
                return null
            // Verification ran outside the writer TX. Recheck the same card/version before
            // projecting a snapshot; a concurrent correction, deletion or erase stays closed.
            return withCurrentOriginal(parseOriginalRequest(access, card), processCore, { null }) { project(it.source) }
        } finally { opened.original?.fill(0) }
    }

    fun questionSourcesCurrent(generation: Long, versions: JSONArray): Boolean = transaction {
        generation == generationLocked() && questionSourceVersionsCurrentLocked(versions)
    }

    private fun questionSourceVersionsCurrentLocked(versions: JSONArray): Boolean = (0 until versions.length()).all {
        val expected = versions.getJSONObject(it)
        val id = expected.getString("sourceId")
        if (tombstoneLocked(id) != null) return@all false
        val metadata = sourceMetadataLocked(id) ?: return@all false
        val source = metadata.value
        metadata.row.getLong("generation") == generationLocked() &&
            source.getString("status") == "active" && !source.getBoolean("isSample") &&
            source.getString("origin") != "shared" &&
            source.optJSONObject("original")?.optString("availability") == "local" &&
            source.getLong("rowRevision") == expected.getLong("rowRevision") &&
            source.getLong("contentRevision") == expected.getLong("contentRevision") &&
            source.getLong("sourceEpoch") == expected.getLong("accessEpoch")
    }

    private fun <T> withVerifiedTextOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String, unavailable: (String) -> T,
        current: (JSONObject, String) -> T): T {
        val selection = parseOriginalRequest(access, card)
        return withCurrentOriginal(selection, processCore, unavailable) { selected ->
            val anchor = selected.source.optJSONObject("content")?.optJSONObject("anchor")
            if (selected.preflight.opt("status") != "verification_required" || anchor?.optString("kind") != "text")
                return@withCurrentOriginal unavailable(originalStatus("unverified_anchor"))
            val descriptor = originalMediaLocked(selection.id, selected.source.getJSONObject("original"), selection.generation,
                MaxTextOriginalBytes)
            if (!mediaFile(descriptor.handle).isFile) return@withCurrentOriginal unavailable(originalStatus("missing"))
            val raw = readOriginalLocked(selection.id, descriptor)
            try { current(selected.source, processOriginal(selected.request.toString(), raw)) } finally { raw.fill(0) }
        }
    }

    private fun originalStatus(status: String): String = obj("schemaVersion" to 1, "ok" to true, "result" to obj("status" to status)).toString()

    private fun <T> withSelectedOriginal(selection: OriginalRequest, kind: OriginalKind, processCore: (String) -> String,
        unavailable: (String) -> T, current: (JSONObject, Any?) -> T): T =
        withCurrentOriginal(selection, processCore, unavailable) { selected ->
            if (selected.preflight.opt("status") == kind.status)
                current(selected.source.getJSONObject("original"), selected.preflight.opt(kind.anchor))
            else unavailable(originalStatus("unverified_anchor"))
        }

    private fun <T> withCurrentOriginal(selection: OriginalRequest, processCore: (String) -> String,
        unavailable: (String) -> T, current: (CurrentOriginal) -> T): T {
        if (selection.owner != ownerId) return unavailable(originalStatus("denied"))
        return transaction {
            requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
            keyStore.key(activeKey(), false)
            if (tombstoneLocked(selection.id) != null) return@transaction unavailable(originalStatus("denied"))
            val generation = generationLocked()
            if (selection.generation != generation) return@transaction unavailable(originalStatus("stale"))
            val source = searchableSourceLocked(selection.id) ?: return@transaction unavailable(originalStatus("denied"))
            val request = obj("schemaVersion" to 1, "operation" to "source_original_resolve", "ownerId" to ownerId,
                "expectedGeneration" to selection.generation, "currentGeneration" to generation,
                "source" to source, "card" to selection.card)
            val response = processCore(request.toString())
            val envelope = JSONObject(response)
            if (envelope.opt("ok") != true) return@transaction unavailable(response)
            val result = envelope.getJSONObject("result")
            when (result.getString("status")) {
                "denied", "stale", "missing", "other_device", "unverified_anchor" -> unavailable(response)
                else -> current(CurrentOriginal(source, request, result))
            }
        }
    }

    private fun originalMediaLocked(sourceId: String, original: JSONObject, generation: Long, maxBytes: Int): OriginalMedia {
        val handle = opaque(original.getString("handle"))
        val row = stored("media", handle) ?: throw StoreException("FOREIGN_ORIGINAL")
        requireStore(row.getString("sourceId") == sourceId && row.getLong("generation") == generation, "FOREIGN_ORIGINAL")
        val metadata = JSONObject(unseal(row).decodeToString())
        val size = original.getLong("bytes")
        val sha = original.getString("sha256")
        requireStore(size in 1..maxBytes.toLong() && metadata.getLong("bytes") == size && metadata.getString("sha256") == sha,
            "ORIGINAL_INTEGRITY_FAILED")
        return OriginalMedia(handle, size.toInt(), sha, generation, row.getLong("rowRevision"), row.getInt("keyVersion"),
            row.getString("nonce"), capturedMedia(row, metadata))
    }

    private fun originalExists(media: OriginalMedia): Boolean = media.captured != null || mediaFile(media.handle).isFile

    private fun readOriginalLocked(sourceId: String, media: OriginalMedia): ByteArray {
        if (media.captured != null) return checkNotNull(originalLocked(media.handle))
        val file = mediaFile(media.handle)
        // The legacy JSON envelope may escape slashes in Base64 ciphertext.
        val maxSealedBytes = 8L * ((media.bytes + 16L + 2L) / 3L) + 4096L
        val length = file.length()
        requireStore(length in 1..maxSealedBytes, "ORIGINAL_INTEGRITY_FAILED")
        val sealed = ByteArray(length.toInt())
        DataInputStream(file.inputStream()).use { input ->
            input.readFully(sealed)
            requireStore(input.read() == -1, "ORIGINAL_INTEGRITY_FAILED")
        }
        val opened = envelope(sealed)
        val row = opened.row
        requireStore(row.getString("kind") == "original" && row.getString("id") == media.handle && row.getString("sourceId") == sourceId &&
            row.getLong("generation") == media.generation && row.getLong("rowRevision") == media.revision, "FOREIGN_ORIGINAL")
        val raw = unseal(row, opened::ciphertext)
        if (raw.size != media.bytes || hash(raw) != media.sha) {
            raw.fill(0)
            throw StoreException("ORIGINAL_INTEGRITY_FAILED")
        }
        return raw
    }
    fun rotateKey(): Int = transaction { val next=activeKey()+1;keyStore.key(next,true);setMeta("activeKey",next.toString());next }
    fun projectionIndex() = ProjectionIndex(this)
    fun journal(runId: String,sourceId: String,generation: Long) = SourceJournal(this,opaque(runId),opaque(sourceId),generation)
    fun collectionJournal(contextId: String, generation: Long) =
        SourceJournal(this, opaque(contextId), contextId, generation, collection = true)

    fun latestQuestion(generation: Long): String? = transaction {
        checkGeneration(generation)
        readObject("question_pointer", ownerId)?.getString("runId")
    }

    data class PendingQuestionAudio(val createdAtMs: Long, val durationMs: Long)

    fun stageQuestionAudio(runId: String, generation: Long, audio: ByteArray, createdAtMs: Long) = transaction {
        opaque(runId)
        checkGeneration(generation)
        requireStore(createdAtMs >= 0 && audio.size in 46..960_044 && (audio.size - 44) % 2 == 0, "INVALID_QUESTION_AUDIO")
        requireStore(stored("question_journal", runId) == null && stored("question_audio", "$runId:0") == null,
            "QUESTION_AUDIO_ALREADY_STAGED")
        saveQuestionAudio(runId, audio)
        val pending = obj("createdAtMs" to createdAtMs, "durationMs" to ((audio.size - 44L + 31) / 32),
            "sha256" to hash(audio), "bytes" to audio.size)
        put("question_audio_draft", runId, runId, 1, canonical(pending).encodeToByteArray())
        put("question_pointer", ownerId, ownerId, 1, canonical(obj("runId" to runId)).encodeToByteArray())
    }

    fun pendingQuestionAudio(runId: String, generation: Long): PendingQuestionAudio? = transaction {
        opaque(runId)
        checkGeneration(generation)
        readObject("question_audio_draft", runId)?.let { PendingQuestionAudio(it.getLong("createdAtMs"), it.getLong("durationMs")) }
    }

    data class QuestionRestoreBinding(val cloudAiRevision: Long, val registrationDigest: String)

    fun questionRestoreBinding(runId: String, generation: Long): QuestionRestoreBinding? = transaction {
        opaque(runId)
        checkGeneration(generation)
        val row = stored("question_cloud_consent", runId) ?: return@transaction null
        requireStore(row.getLong("generation") == generation && row.getString("sourceId") == runId, "FOREIGN_JOURNAL")
        val binding = JSONObject(unseal(row).decodeToString())
        val digest = binding.optString("registrationDigest")
        val revision = binding.optLong("cloudAiRevision", -1)
        if (revision >= 0 && digest.matches(Regex("[0-9a-f]{64}"))) QuestionRestoreBinding(revision, digest)
        else null
    }

    private fun saveQuestionAudio(runId: String, audio: ByteArray) {
        requireStore(audio.size in 46..960_044, "INVALID_QUESTION_AUDIO")
        for (offset in audio.indices step CaptureChunkBytes) {
            val index = offset / CaptureChunkBytes
            val chunk = audio.copyOfRange(offset, minOf(offset + CaptureChunkBytes, audio.size))
            try { put("question_audio", "$runId:$index", runId, index + 1L, chunk) } finally { chunk.fill(0) }
        }
    }

    /** Reads encrypted voice-question WAV bytes for in-memory playback; caller must zero the returned array. */
    fun openQuestionAudio(runId: String, generation: Long): ByteArray? = transaction {
        opaque(runId)
        checkGeneration(generation)
        val chunks = mutableListOf<ByteArray>()
        var total = 0
        var index = 0
        try {
            while (true) {
                val row = stored("question_audio", "$runId:$index") ?: break
                requireStore(
                    row.getString("sourceId") == runId &&
                        row.getLong("generation") == generation &&
                        row.getLong("rowRevision") == index + 1L,
                    "RECORD_BINDING_FAILED",
                )
                val part = unseal(row)
                if (total + part.size > 960_044) {
                    part.fill(0)
                    throw StoreException("INVALID_QUESTION_AUDIO")
                }
                chunks.add(part)
                total += part.size
                index++
            }
            if (chunks.isEmpty()) return@transaction null
            val out = ByteArray(total)
            var at = 0
            for (part in chunks) {
                part.copyInto(out, at)
                at += part.size
            }
            out
        } finally {
            chunks.forEach { it.fill(0) }
        }
    }

    data class QuestionAuthority(
        val ownerId: String,
        val leaseGeneration: Long,
        val leaseExpiresAtMs: Long,
        val deadlineMs: Long,
        val scopeDigest: String,
    ) {
        init {
            require(ownerId.matches(Regex("[A-Za-z0-9._:-]{1,128}")))
            require(leaseGeneration in 1..9_007_199_254_740_991L)
            require(leaseExpiresAtMs in 1..deadlineMs && deadlineMs <= 9_007_199_254_740_991L)
            require(scopeDigest.matches(Regex("[0-9a-f]{64}")))
        }

        internal fun matches(spec: JSONObject): Boolean {
            val lease = spec.getJSONObject("lease")
            val scope = spec.getJSONObject("scope")
            return spec.opt("ownerId") == ownerId && lease.optLong("generation") == leaseGeneration &&
                lease.optLong("expiresAtMs") == leaseExpiresAtMs && spec.optLong("deadlineMs") == deadlineMs &&
                scope.opt("digest") == scopeDigest && scope.opt("cloudAi") == true
        }
    }

    inner class QuestionJournal internal constructor(
        private val runId: String,
        private val generation: Long,
        private val authority: QuestionAuthority?,
        private val sourceId: String = runId,
        private val latestQuestion: Boolean = true,
        private val analysisRetry: MediaAnalysisRetry? = null,
    ) {
        private fun operation(kind: String, input: JSONObject) = journalOperation(kind, runId, sourceId, generation, input,
            false, true, questionAuthority = authority)
        fun commit(expectedRevision: Long, result: String, initialAudio: ByteArray? = null, consentRevision: Long? = null,
            registrationDigest: String? = null) =
            journalOperation("commit", runId, sourceId, generation, obj("expected" to expectedRevision,
                "result" to JSONObject(result)), false, true, initialAudio, consentRevision, authority,
                registrationDigest, publishQuestionPointer = latestQuestion, analysisRetry = analysisRetry) as Boolean
        fun load() = operation("load", JSONObject()) as String?
        fun matchesPending(effect: String): Boolean =
            load()?.let { same(JSONObject(it).getJSONObject("state").optJSONObject("pending"), JSONObject(effect)) } == true
        fun claim(effectId: String, expectedRevision: Long) =
            operation("claim", obj("effectId" to effectId, "expected" to expectedRevision)) as Boolean
        fun recordOutcome(effect: String, event: String, consentRevision: Long? = null) {
            journalOperation("recordOutcome", runId, sourceId, generation,
                obj("effect" to JSONObject(effect), "event" to JSONObject(event)), false, true,
                questionConsentRevision = consentRevision, questionAuthority = authority)
        }
        fun loadOutcome(effectId: String, kind: String) =
            operation("loadOutcome", obj("effectId" to effectId, "kind" to kind)) as String?
    }

    fun questionJournal(runId: String, generation: Long, authority: QuestionAuthority? = null) =
        QuestionJournal(opaque(runId), generation, authority)

    /** Source-bound analysis rows purge with their media and never replace the latest question. */
    fun mediaAnalysisJournal(runId: String, sourceId: String, generation: Long, authority: QuestionAuthority? = null,
        retry: MediaAnalysisRetry? = null) =
        QuestionJournal(opaque(runId), generation, authority, opaque(sourceId), false, retry)

    /** A new explicit request may replace only a settled run with no unknown dispatch. */
    class MediaAnalysisRetry internal constructor(internal val runId: String, internal val revision: Long)

    private fun mediaAnalysisResultLocked(runId: String, sourceId: String, generation: Long): JSONObject? {
        val row = stored("question_journal", opaque(runId)) ?: return null
        requireStore(row.getString("sourceId") == sourceId && row.getLong("generation") == generation, "FOREIGN_JOURNAL")
        val result = JSONObject(unseal(row).decodeToString())
        val spec = result.getJSONObject("state").getJSONObject("spec")
        requireStore(spec.getString("runId") == runId && spec.getString("kind") == "capture" && spec.getBoolean("analysisOnly"),
            "FOREIGN_JOURNAL")
        return result
    }

    private fun mediaAnalysisRetryable(result: JSONObject): Boolean {
        val state = result.getJSONObject("state")
        val view = result.getJSONObject("view")
        val ledger = state.getJSONObject("ledger")
        val reservations = state.getJSONArray("reservations")
        return state.getString("status") in setOf("failed", "deferred", "cancelled", "expired", "invalidated") &&
            view.getString("status") == state.getString("status") && view.isNull("artifact") &&
            !view.getBoolean("cleanupRequired") && !view.getBoolean("canReconcile") &&
            state.isNull("pending") && state.isNull("cleanupTarget") && state.isNull("interruptedHostEffectId") &&
            result.isNull("effect") && (result.optJSONArray("recoverableEffects")?.length() ?: 0) == 0 &&
            ledger.getInt("unknown") == 0 && ledger.getInt("reserved") == 0 && ledger.getInt("cloudReserved") == 0 &&
            (0 until reservations.length()).all { index -> reservations.getJSONObject(index).let {
                it.getInt("unknown") == 0 && it.getInt("reserved") == 0
            } }
    }

    fun mediaAnalysisRetry(runId: String, sourceId: String, generation: Long): MediaAnalysisRetry? = transaction {
        checkGeneration(generation)
        val result = mediaAnalysisResultLocked(runId, opaque(sourceId), generation) ?: return@transaction null
        if (mediaAnalysisRetryable(result)) MediaAnalysisRetry(runId, result.getJSONObject("state").getLong("revision")) else null
    }

    fun mediaAnalysisRun(sourceId: String, generation: Long): String? = transaction {
        checkGeneration(generation)
        val row = stored("analysis_pointer", opaque(sourceId)) ?: return@transaction null
        requireStore(row.getString("sourceId") == sourceId && row.getLong("generation") == generation, "FOREIGN_JOURNAL")
        opaque(JSONObject(unseal(row).decodeToString()).getString("runId"))
    }

    data class PurposeConsent(
        val revision: Long,
        val sync: Boolean,
        val cloudAi: Boolean,
        val share: Boolean,
        val cloudAiRevision: Long = revision,
    )

    private fun purposeConsentLocked(): PurposeConsent {
        val record = readObject("purpose_consent", ownerId) ?: return PurposeConsent(0, false, false, false)
        val revision = record.getLong("revision")
        return PurposeConsent(revision, record.getBoolean("sync"), record.getBoolean("cloudAi"),
            record.getBoolean("share"), record.optLong("cloudAiRevision", revision))
    }

    fun purposeConsent(): PurposeConsent = transaction { purposeConsentLocked() }

    /** Evaluate a local excerpt against the selected version and Share consent in one transaction. */
    fun <T> withLocalShareSource(
        sourceId: String,
        generation: Long,
        expectedVersion: JSONObject,
        expectedConsentRevision: Long? = null,
        evaluate: (JSONObject, Long) -> T,
    ): T = transaction {
        requireCollectionReady()
        checkGeneration(generation)
        val consent = purposeConsentLocked()
        requireStore(consent.share, "SHARE_CONSENT_REQUIRED")
        requireStore(expectedConsentRevision == null || consent.revision == expectedConsentRevision, "STALE_SHARE")
        val source = searchableSourceLocked(opaque(sourceId))
        requireStore(source != null && source.getString("status") in setOf("active", "origin_missing") &&
            !source.getBoolean("isSample") && source.getString("origin") != "shared" &&
            same(version(source), expectedVersion), "STALE_SHARE")
        evaluate(checkNotNull(source), consent.revision)
    }

    fun setPurposeConsent(purpose: String, allowed: Boolean): PurposeConsent = transaction {
        val current = purposeConsentLocked()
        val updated = when (purpose) {
            "sync" -> current.copy(sync = allowed)
            "cloudAi" -> current.copy(cloudAi = allowed)
            "share" -> current.copy(share = allowed)
            else -> throw StoreException("INVALID_PURPOSE")
        }
        if (updated == current) return@transaction current
        val revision = current.revision + 1
        val cloudAiRevision = if (purpose == "cloudAi") revision else current.cloudAiRevision
        put("purpose_consent", ownerId, ownerId, revision, canonical(obj("revision" to revision,
            "sync" to updated.sync, "cloudAi" to updated.cloudAi, "share" to updated.share,
            "cloudAiRevision" to cloudAiRevision)).encodeToByteArray())
        updated.copy(revision = revision, cloudAiRevision = cloudAiRevision)
    }

    private fun requireCollectionReady() {
        requireStore(ready && meta("ready") == "1", "SEARCH_NOT_READY")
        keyStore.key(activeKey(), false)
    }

    private fun collectionRow(kind: String, id: String, contextId: String, generation: Long): JSONObject? {
        val row = stored(kind, id) ?: return null
        requireStore(row.getString("sourceId") == contextId && row.getLong("generation") == generation, "FOREIGN_JOURNAL")
        return JSONObject(unseal(row).decodeToString())
    }

    /** Core binds the spec's memberBytesLimit into StartAcquisition. A Collection journal is committed only with the
     * Android limit, so Core omits a member before the Store would have to reject the whole ContextSet. */
    private fun hasAndroidMemberLimit(state: JSONObject): Boolean {
        val limit = state.optJSONObject("spec")?.opt("memberBytesLimit")
        return (limit is Int || limit is Long) && (limit as Number).toLong() in 1..AndroidContextMemberBytesLimit.toLong()
    }

    private fun matchesCollection(state: JSONObject?, contextId: String): Boolean {
        val spec = state?.optJSONObject("spec") ?: return false
        return !state.has("source") && spec.opt("runId") == contextId && spec.opt("ownerId") == ownerId && spec.opt("audioAllowed") is Boolean
    }

    private fun contextRemoved(contextId: String) =
        tombstoneLocked(contextId) != null || sourceMetadataLocked(contextId)?.value?.let(::removed) == true

    private fun contextOriginalLocked(contextId: String, generation: Long): JSONObject? {
        val descriptor = collectionRow("context_manifest", contextId, contextId, generation) ?: return null
        val media = contextMediaLocked(contextId, descriptor, generation)
        requireStore(mediaFile(media.handle).isFile, "CONTEXT_ORIGINAL_MISSING")
        // A reused success still has to point to the same authenticated original bytes.
        readOriginalLocked(contextId, media).fill(0)
        return descriptor
    }

    private fun contextMediaLocked(contextId: String, descriptor: JSONObject, generation: Long): OriginalMedia {
        val media = originalMediaLocked(contextId, descriptor, generation, MaxContextManifestBytes)
        requireStore(descriptor.opt("availability") == "local" && media.handle == "context-${media.sha}", "CONTEXT_BINDING_FAILED")
        return media
    }

    fun contextOriginal(contextId: String): String? = transaction {
        opaque(contextId)
        requireCollectionReady()
        if (contextRemoved(contextId)) null else contextOriginalLocked(contextId, generationLocked())?.let(::canonical)
    }

    /** Return the observed event selected within the current protected manifest. */
    fun openContextEventOriginal(access: String, card: String, processCore: (String) -> String): String {
        val selection = parseOriginalRequest(access, card)
        return withCurrentOriginal(selection, processCore, { it }) { current ->
            val content = current.source.optJSONObject("content")
            if (current.preflight.opt("status") != "verification_required" || current.source.opt("kind") != "capture" ||
                content?.opt("method") != "observed_input" || content.optJSONObject("anchor")?.opt("kind") != "context_event")
                return@withCurrentOriginal originalStatus("unverified_anchor")
            val marker = collectionRow("context_manifest", selection.id, selection.id, selection.generation)
                ?: return@withCurrentOriginal originalStatus("unverified_anchor")
            requireStore(same(marker, current.source.getJSONObject("original")), "CONTEXT_BINDING_FAILED")
            val media = contextMediaLocked(selection.id, marker, selection.generation)
            if (!mediaFile(media.handle).isFile) return@withCurrentOriginal originalStatus("missing")
            val raw = readOriginalLocked(selection.id, media)
            try {
                current.request.put("originalText", raw.decodeToString(throwOnInvalidSequence = true))
                val response = processCore(current.request.toString())
                val envelope = JSONObject(response)
                if (envelope.opt("ok") != true) return@withCurrentOriginal response
                val result = envelope.getJSONObject("result")
                if (result.opt("status") == "local" && result.optJSONObject("target")?.opt("kind") == "context_event")
                    response
                else originalStatus("unverified_anchor")
            } finally { raw.fill(0) }
        }
    }

    private data class SelectedContextMember(val manifest: OriginalMedia, val descriptor: JSONObject, val member: OriginalMedia,
        val target: JSONObject, val bytes: ByteArray)

    /** Open the acquired WAV selected by [searchSources] and its half-open ContextSet interval. Core selects the
     * member from the authenticated manifest; the PCM sample count is checked between two protected snapshots so
     * the SQLite writer lock is not held during audio validation. */
    fun openContextWavOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String): ContextWavResolution =
        openContextMemberOriginal(access, card, processCore, processOriginal, ContextWavFormat) { bytes, target ->
            val audio = JSONObject(processOriginal(ContextWavInspect, bytes))
            val duration = target.getLong("endMs") - target.getLong("startMs")
            target.takeIf { audio.opt("ok") == true && audio.optJSONObject("result")?.optLong("sampleCount", -1L) == duration * 16 }
        }.let { ContextWavResolution(it.first, it.second) }

    /** Open the acquired PNG selected by [searchSources] with Core's screen selection and the decoded raster rectangle.
     * The PNG container and `BitmapFactory` decode are checked between the same two protected snapshots. */
    fun openContextPngOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String): ContextPngResolution =
        openContextPngOriginal(access, card, processCore, processOriginal, ::contextPngTarget)

    internal fun openContextPngOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String, verify: (ByteArray, JSONObject) -> JSONObject?): ContextPngResolution =
        openContextMemberOriginal(access, card, processCore, processOriginal, ContextPngFormat, verify)
            .let { ContextPngResolution(it.first, it.second) }

    private fun openContextMemberOriginal(access: String, card: String, processCore: (String) -> String,
        processOriginal: (String, ByteArray) -> String, format: ContextMemberFormat,
        verify: (ByteArray, JSONObject) -> JSONObject?): Pair<String, ByteArray?> {
        val selection = parseOriginalRequest(access, card)
        var selected: SelectedContextMember? = null
        val first = try {
            withCurrentOriginal(selection, processCore, { it }) { current ->
                selectContextMemberLocked(selection, current, processOriginal, format).also { selected = it.second }.first
            }
        } catch (error: Throwable) { selected?.bytes?.fill(0); throw error }
        val chosen = selected ?: return first to null
        var returned = false
        try {
            val target = verify(chosen.bytes, chosen.target)
            var original: ByteArray? = null
            val response = withCurrentOriginal(selection, processCore, { it }) { current ->
                val marker = contextMarkerLocked(selection, current, format.anchorKind)
                    ?: return@withCurrentOriginal originalStatus("unverified_anchor")
                val manifest = contextMediaLocked(selection.id, marker, selection.generation)
                val member = originalMediaLocked(selection.id, chosen.descriptor, selection.generation, format.maxBytes)
                when {
                    manifest != chosen.manifest || member != chosen.member -> originalStatus("stale")
                    !mediaFile(manifest.handle).isFile || !mediaFile(member.handle).isFile -> originalStatus("missing")
                    target == null -> originalStatus("unverified_anchor")
                    else -> {
                        original = chosen.bytes
                        obj("schemaVersion" to 1, "ok" to true, "result" to obj("status" to "local", "target" to target)).toString()
                    }
                }
            }
            returned = original != null
            return response to original
        } finally { if (!returned) chosen.bytes.fill(0) }
    }

    private fun contextMarkerLocked(selection: OriginalRequest, current: CurrentOriginal, anchorKind: String): JSONObject? {
        val content = current.source.optJSONObject("content")
        if (current.preflight.opt("status") != "verification_required" || current.source.opt("kind") != "capture" ||
            content?.optJSONObject("anchor")?.opt("kind") != anchorKind) return null
        val marker = collectionRow("context_manifest", selection.id, selection.id, selection.generation) ?: return null
        requireStore(same(marker, current.source.getJSONObject("original")), "CONTEXT_BINDING_FAILED")
        return marker
    }

    private fun selectContextMemberLocked(selection: OriginalRequest, current: CurrentOriginal,
        processOriginal: (String, ByteArray) -> String, format: ContextMemberFormat): Pair<String, SelectedContextMember?> {
        val unverified = originalStatus("unverified_anchor") to null
        val marker = contextMarkerLocked(selection, current, format.anchorKind) ?: return unverified
        val manifest = contextMediaLocked(selection.id, marker, selection.generation)
        if (!mediaFile(manifest.handle).isFile) return originalStatus("missing") to null
        val raw = readOriginalLocked(selection.id, manifest)
        val response = try { processOriginal(current.request.toString(), raw) } finally { raw.fill(0) }
        val envelope = JSONObject(response)
        if (envelope.opt("ok") != true) return response to null
        val result = envelope.getJSONObject("result")
        val target = result.optJSONObject("pendingTarget")
        val length = result.optLong("bytes", -1L)
        if (result.opt("status") != "context_member_required" || result.opt("mimeType") != format.mimeType ||
            target?.opt("kind") != format.targetKind || length !in 1..format.maxBytes.toLong()) return unverified
        // Core admits either hex case; the Store records lowercase digests.
        val descriptor = obj("handle" to opaque(result.getString("handle")), "bytes" to length,
            "sha256" to result.getString("sha256").lowercase())
        val member = originalMediaLocked(selection.id, descriptor, selection.generation, format.maxBytes)
        if (!mediaFile(member.handle).isFile) return originalStatus("missing") to null
        return "" to SelectedContextMember(manifest, descriptor, member, target, readOriginalLocked(selection.id, member))
    }

    private data class ContextMember(val handle: String, val bytes: Int, val sha: String, val limit: Int)
    private data class ContextPublication(val contextId: String, val generation: Long, val id: String, val effect: JSONObject,
        val manifestBytes: ByteArray, val descriptor: JSONObject, val members: List<ContextMember>)

    /** Publish a claimed event-only Collection using the existing synchronous Store API. */
    fun storeContext(effectJson: String, contextId: String, generation: Long, processCore: (String) -> String,
        checkActive: () -> Unit = {}): String = withContextPublication(effectJson, contextId, generation) { publication ->
        requireStore(publication.members.isEmpty(), "CONTEXT_MEDIA_UNSUPPORTED")
        checkNotNull(publishContext(publication, processCore, checkActive))
    }

    /** Load admitted WAV and image members outside the Store transaction, then recheck the claim before publishing. */
    suspend fun storeContext(effectJson: String, contextId: String, generation: Long, processCore: (String) -> String,
        checkActive: () -> Unit, loadOriginal: suspend (String) -> ByteArray?): String =
        withContextPublication(effectJson, contextId, generation) { publication ->
            publishContext(publication, processCore, checkActive)?.let { return@withContextPublication it }
            val files = mutableMapOf<String, ByteArray>()
            try {
                for (member in publication.members) {
                    checkActive()
                    val supplied = loadOriginal(member.handle) ?: throw StoreException("CONTEXT_MEMBER_MISSING")
                    checkActive()
                    requireStore(supplied.size == member.bytes, "CONTEXT_MEMBER_MISMATCH")
                    val owned = supplied.copyOf()
                    files[member.handle] = owned
                    requireStore(hash(owned) == member.sha, "CONTEXT_MEMBER_MISMATCH")
                }
                checkNotNull(publishContext(publication, processCore, checkActive, files))
            } finally { files.values.forEach { it.fill(0) } }
        }

    private fun contextMembers(manifest: JSONObject, manifestHandle: String): List<ContextMember> {
        val audio = manifest.getJSONArray("audio")
        val images = manifest.getJSONArray("images")
        requireStore(audio.length() <= 12 && images.length() <= 20, "CONTEXT_MEDIA_UNSUPPORTED")
        val assets = (0 until audio.length()).map { Triple(audio.getJSONObject(it), ContextAudioTypes, MaxContextWavBytes) } +
            (0 until images.length()).map { Triple(images.getJSONObject(it).getJSONObject("asset"), ContextImageTypes, MaxContextImageBytes) }
        val members = mutableMapOf<String, ContextMember>()
        for ((asset, types, limit) in assets) {
            val handle = opaque(asset.getString("handle"))
            val length = asset.getLong("bytes")
            requireStore(asset.opt("mimeType") in types, "CONTEXT_MEDIA_UNSUPPORTED")
            requireStore(length in 1..limit.toLong(), "CONTEXT_MEMBER_SIZE_UNSUPPORTED")
            // Match the Store digest without changing the exact Core manifest or claim.
            val member = ContextMember(handle, length.toInt(), asset.getString("sha256").lowercase(), limit)
            val existing = members.putIfAbsent(handle, member)
            requireStore(handle != manifestHandle && (existing == null || existing == member), "CONTEXT_ORIGINAL_CONFLICT")
        }
        requireStore(members.values.sumOf { it.bytes.toLong() } <= AndroidContextMemberBytesLimit, "CONTEXT_MEMBER_SIZE_UNSUPPORTED")
        return members.values.toList()
    }

    private inline fun <T> withContextPublication(effectJson: String, contextId: String, generation: Long,
        usePublication: (ContextPublication) -> T): T {
        opaque(contextId)
        requireStore(effectJson.toByteArray().size <= 4 * 1024 * 1024, "INVALID_CONTEXT_EFFECT")
        val effect = JSONObject(effectJson)
        val id = opaque(effect.getString("id"))
        requireStore(effect.opt("kind") == "store_context" && id.startsWith("$contextId:"), "INVALID_CONTEXT_EFFECT")
        val manifest = effect.getJSONObject("manifest")
        val manifestBytes = effect.getString("manifestJson").encodeToByteArray()
        try {
            requireStore(manifestBytes.size in 1..MaxContextManifestBytes, "INVALID_CONTEXT_EFFECT")
            val digest = hash(manifestBytes)
            requireStore(effect.opt("manifestSha256") == digest && manifest.opt("contextId") == contextId &&
                manifest.opt("ownerId") == ownerId && same(JSONObject(manifestBytes.decodeToString()), manifest), "CONTEXT_BINDING_FAILED")
            val handle = "context-$digest"
            val descriptor = obj("sha256" to digest, "bytes" to manifestBytes.size, "availability" to "local", "handle" to handle)
            return usePublication(ContextPublication(contextId, generation, id, effect, manifestBytes, descriptor,
                contextMembers(manifest, handle)))
        } finally { manifestBytes.fill(0) }
    }

    private fun requireContextMemberLocked(contextId: String, generation: Long, member: ContextMember) {
        val descriptor = obj("handle" to member.handle, "bytes" to member.bytes, "sha256" to member.sha)
        val media = originalMediaLocked(contextId, descriptor, generation, member.limit)
        requireStore(mediaFile(media.handle).isFile, "CONTEXT_MEMBER_MISSING")
        readOriginalLocked(contextId, media).fill(0)
    }

    private fun publishContext(publication: ContextPublication, processCore: (String) -> String, checkActive: () -> Unit,
        files: Map<String, ByteArray>? = null): String? = transaction {
        val (contextId, generation, id, effect, manifestBytes, descriptor, members) = publication
        checkActive()
        checkGeneration(generation)
        requireCollectionReady()
        requireStore(!contextRemoved(contextId), "SOURCE_REMOVED")
        val saved = collectionRow("journal", contextId, contextId, generation)?.optJSONObject("state")
        val claim = collectionRow("claim", id, contextId, generation)
        requireStore(matchesCollection(saved, contextId) && claim?.opt("runId") == contextId &&
            same(claim.optJSONObject("effect"), effect) && same(saved?.optJSONObject("pending"), effect), "UNCLAIMED_CONTEXT")
        val validation = processCore(obj("schemaVersion" to 1, "operation" to "collection_withhold_view", "state" to saved).toString())
        requireStore(JSONObject(validation).opt("ok") == true, "INVALID_CONTEXT_STATE")

        val handle = descriptor.getString("handle")
        val event = obj("type" to "command_completed", "effectId" to id, "success" to true, "receiptId" to handle)
        val outcome = obj("effect" to effect, "event" to event)
        val previous = collectionRow("outcome", id, contextId, generation)
        val published = contextOriginalLocked(contextId, generation)
        if (previous != null) requireStore(same(previous, outcome) && same(published, descriptor), "CONTEXT_OUTCOME_CONFLICT")
        if (published == null) {
            requireStore(sourceMetadataLocked(contextId) == null, "CONTEXT_SOURCE_ALREADY_EXISTS")
            if (files == null && members.isNotEmpty()) return@transaction null
            for (member in members) {
                checkActive()
                val staged = stored("media", member.handle)
                if (staged == null) stage(contextId, member.handle, checkNotNull(files).getValue(member.handle))
                else {
                    requireStore(staged.getString("sourceId") == contextId, "ORIGINAL_CONFLICT")
                    requireContextMemberLocked(contextId, generation, member)
                }
            }
            stage(contextId, handle, manifestBytes)
            put("context_manifest", contextId, contextId, 1, canonical(descriptor).encodeToByteArray())
        } else {
            requireStore(same(published, descriptor), "CONTEXT_ORIGINAL_CONFLICT")
            for (member in members) requireContextMemberLocked(contextId, generation, member)
        }
        if (previous == null) put("outcome", id, contextId, 1, canonical(outcome).encodeToByteArray())
        checkActive()
        canonical(event)
    }

    internal fun journalOperation(operation: String,runId: String,sourceId: String,generation: Long,input: JSONObject,
        collection: Boolean, question: Boolean = false, initialAudio: ByteArray? = null,
        questionConsentRevision: Long? = null, questionAuthority: QuestionAuthority? = null,
        questionRegistrationDigest: String? = null, publishQuestionPointer: Boolean = true,
        analysisRetry: MediaAnalysisRetry? = null): Any? = transaction {
        checkGeneration(generation)
        if (collection) requireCollectionReady()
        fun requireCurrentQuestionConsent() {
            if (questionConsentRevision == null) return
            val current = purposeConsentLocked()
            requireStore(current.cloudAi && current.revision == questionConsentRevision, "QUESTION_SCOPE_DENIED")
        }
        fun scoped(kind: String, id: String): JSONObject? {
            if (collection) return collectionRow(kind, id, sourceId, generation)
            val recordKind = if (question) "question_$kind" else kind
            val row = stored(recordKind,id) ?: return null
            requireStore(row.getString("sourceId")==sourceId && (!question || row.getLong("generation")==generation),"FOREIGN_JOURNAL")
            return JSONObject(unseal(row).decodeToString())
        }
        val saved = scoped("journal", runId)
        val savedQuestionSpec = saved?.takeIf { question }?.getJSONObject("state")?.getJSONObject("spec")
        fun matches(state: JSONObject): Boolean {
            if (collection) return matchesCollection(state, runId)
            val spec = state.getJSONObject("spec")
            if (spec.getString("runId") != runId) return false
            if (!question) return spec.getString("ownerId") == ownerId && state.getJSONObject("source").getString("id") == sourceId

            val scope = spec.optJSONObject("scope")
            val cloud = scope?.opt("cloudAi") == true
            if (questionAuthority != null && !questionAuthority.matches(spec)) return false
            if (savedQuestionSpec == null && cloud) return questionAuthority != null
            if (savedQuestionSpec != null) {
                val savedScope = savedQuestionSpec.optJSONObject("scope")
                if (cloud != (savedScope?.opt("cloudAi") == true)) return false
                // A restored cloud run uses its authenticated Store row. It cannot replace its original authority.
                if (cloud) return spec.getString("ownerId") == savedQuestionSpec.getString("ownerId") &&
                    spec.opt("deadlineMs") == savedQuestionSpec.opt("deadlineMs") &&
                    same(spec.getJSONObject("lease"), savedQuestionSpec.getJSONObject("lease")) && same(scope, savedScope)
            }
            return spec.getString("ownerId") == ownerId && spec.getJSONObject("lease").getLong("generation") == generation
        }
        fun write(kind: String, id: String, revision: Long, value: JSONObject) =
            put(if (question) "question_$kind" else kind, id, sourceId, revision, canonical(value).encodeToByteArray())
        val dead=contextRemoved(sourceId)
        if (collection) requireStore(!dead, "SOURCE_REMOVED")
        if(saved!=null) {
            requireStore(matches(saved.getJSONObject("state")),"FOREIGN_JOURNAL")
            if(dead) requireStore(tombstoneJournal(saved,sourceId),"SOURCE_REMOVED")
        }
        if(operation=="load") return@transaction saved?.let(::canonical)
        if(operation=="commit") {
            val result=input.getJSONObject("result");val state=result.getJSONObject("state");val expected=input.getLong("expected");val revision=state.getLong("revision")
            requireStore(expected>=0&&revision==expected+1&&matches(state),"INVALID_JOURNAL_STATE")
            if(collection) requireStore(hasAndroidMemberLimit(state),"CONTEXT_MEMBER_LIMIT_REQUIRED")
            if(dead) requireStore(tombstoneJournal(result,sourceId),"SOURCE_REMOVED")
            if((saved?.getJSONObject("state")?.getLong("revision") ?: 0)!=expected) return@transaction false
            if (question && !publishQuestionPointer && expected == 0L) {
                val pointer = readObject("analysis_pointer", sourceId)?.getString("runId")
                requireStore(pointer == analysisRetry?.runId, "ANALYSIS_RUN_CHANGED")
                if (analysisRetry != null) {
                    val prior = mediaAnalysisResultLocked(analysisRetry.runId, sourceId, generation)
                    requireStore(prior != null && prior.getJSONObject("state").getLong("revision") == analysisRetry.revision &&
                        mediaAnalysisRetryable(prior), "ANALYSIS_RUN_CHANGED")
                }
            }
            if (question && result.optJSONObject("view")?.optJSONObject("artifact") != null) {
                requireCurrentQuestionConsent()
                val scope = state.getJSONObject("spec").getJSONObject("scope")
                if (!scope.getBoolean("cloudAi")) requireStore(
                    questionSourceVersionsCurrentLocked(scope.getJSONArray("sourceVersions")), "STALE_QUESTION_SOURCES")
            }
            val draft = if (question && expected == 0L) readObject("question_audio_draft", runId) else null
            if (question && initialAudio != null) {
                requireStore(expected == 0L && state.getJSONObject("spec").getString("kind") == "ptt_goal",
                    "INVALID_QUESTION_AUDIO")
                if (draft == null) saveQuestionAudio(runId, initialAudio)
            }
            if (draft != null) {
                val audio = checkNotNull(initialAudio)
                requireStore(draft.getInt("bytes") == audio.size && draft.getString("sha256") == hash(audio), "INVALID_QUESTION_AUDIO")
                db.delete("records", "kind='question_audio_draft' AND id=?", arrayOf(runId))
            }
            if (question && expected == 0L && questionRegistrationDigest != null) {
                requireStore(questionConsentRevision != null && questionRegistrationDigest.matches(Regex("[0-9a-f]{64}")),
                    "QUESTION_SCOPE_DENIED")
                requireCurrentQuestionConsent()
                put("question_cloud_consent", runId, sourceId, 1L, canonical(obj(
                    "cloudAiRevision" to purposeConsentLocked().cloudAiRevision,
                    "registrationDigest" to questionRegistrationDigest)).encodeToByteArray())
            }
            write("journal",runId,revision,result)
            if (question && expected == 0L && draft == null) {
                if (publishQuestionPointer) put("question_pointer", ownerId, ownerId, 1,
                    canonical(obj("runId" to runId)).encodeToByteArray())
                else put("analysis_pointer", sourceId, sourceId, 1, canonical(obj("runId" to runId)).encodeToByteArray())
            }
            return@transaction true
        }
        val effect=input.optJSONObject("effect");val id=opaque(input.optString("effectId",effect?.getString("id") ?: ""));requireStore(id.startsWith(runId+":"),"FOREIGN_EFFECT")
        when(operation) {
            "claim" -> {
                val state=saved?.getJSONObject("state");val expected=input.getLong("expected")
                if(state?.getLong("revision")!=expected||state.optJSONObject("pending")?.getString("id")!=id) return@transaction false
                if(scoped("claim",id)!=null) return@transaction false
                write("claim",id,expected,obj("runId" to runId,"effect" to state.getJSONObject("pending")));true
            }
            "recordOutcome" -> {
                val event=input.getJSONObject("event");val claim=scoped("claim",id)
                requireStore(saved!=null&&effect!=null&&event.getString("effectId")==id&&claim?.optString("runId")==runId&&same(claim.getJSONObject("effect"),effect),"UNCLAIMED_OR_DIFFERENT_EFFECT")
                if (question && (event.optString("type") in setOf("input_measured", "sdk_returned", "sdk_typed_plan_returned_v1", "sdk_typed_plan_returned_v2") ||
                    (effect?.optString("kind") == "commit_artifact" && event.optBoolean("success")))) requireCurrentQuestionConsent()
                val record=obj("effect" to effect,"event" to event);val old=scoped("outcome",id)
                if (collection && effect?.opt("kind") == "store_context" && event.opt("type") == "command_completed" && event.opt("success") == true)
                    requireStore(old != null, "CONTEXT_SUCCESS_NOT_ATOMIC")
                if(old!=null) requireStore(same(old,record),"OUTCOME_CONFLICT") else write("outcome",id,1,record);null
            }
            "loadOutcome" -> {
                val out=scoped("outcome",id) ?: return@transaction null
                val recordedEffect = out.getJSONObject("effect")
                val recordedEvent = out.getJSONObject("event")
                requireStore(saved!=null&&recordedEffect.getString("id")==id&&recordedEvent.getString("effectId")==id,"FOREIGN_OUTCOME")
                val kind = recordedEffect.getString("kind")
                if (kind != input.getString("kind")) return@transaction null
                if (collection && kind == "store_context" && recordedEvent.opt("type") == "command_completed" &&
                    recordedEvent.opt("success") == true) {
                    val descriptor = contextOriginalLocked(sourceId, generation) ?: throw StoreException("CONTEXT_ORIGINAL_MISSING")
                    val handle = descriptor.getString("handle")
                    requireStore(handle == recordedEvent.opt("receiptId") && descriptor.opt("sha256") == recordedEffect.opt("manifestSha256"),
                        "CONTEXT_OUTCOME_CONFLICT")
                    for (member in contextMembers(recordedEffect.getJSONObject("manifest"), handle))
                        requireContextMemberLocked(sourceId, generation, member)
                }
                canonical(recordedEvent)
            }
            else -> throw StoreException("UNSUPPORTED_JOURNAL_OPERATION")
        }
    }
    fun deleteAll(): Long = lock.withLock {
        ready=false
        transaction(allowDeleting=true) {
            if (meta("deleting") != "1") {
                val next = generationLocked() + 1
                requireStore(next <= 9_007_199_254_740_991, "GENERATION_EXHAUSTED")
                setMeta("generation", next.toString())
                setMeta("deleting", "1")
                setMeta("ready", "0")
                setMeta("recoveryAttempt", "")
            }
        };finishErase()
    }
    private fun finishErase(): Long {
        val generation=generationLocked();val currentLease=lease ?: throw StoreException("STORE_CLOSED");currentLease.exclusive()
        try {
            val ids=db.rawQuery("SELECT DISTINCT source FROM records WHERE kind<>'sentinel'",null).use { c -> buildList { while(c.moveToNext()) add(c.getString(0)) } }
            for(id in ids) transaction(allowDeleting=true) {
                if(tombstoneLocked(id)==null) {
                    // Erase advanced the generation before reading this Source.
                    val source=sourceMetadataLocked(id)?.value
                    val nextRevision=(source?.getLong("rowRevision") ?: 0)+1
                    val epoch=(source?.getLong("sourceEpoch") ?: 0)+1
                    requireStore(nextRevision<=9_007_199_254_740_991&&epoch<=9_007_199_254_740_991,"REVISION_EXHAUSTED")
                    put("tombstone",id,id,nextRevision,canonical(obj("sourceId" to id,"rowRevision" to nextRevision,"contentRevision" to (source?.getLong("contentRevision") ?: 1),"sourceEpoch" to epoch,"serverSequence" to null)).toByteArray())
                }
                purgeLocked(id);db.delete("records","source=? AND kind NOT IN ('tombstone','sentinel')",arrayOf(id))
            }
            transaction(allowDeleting=true) {
                media.listFiles()?.forEach { requireStore(it.delete(),"MEDIA_PURGE_FAILED") }
                privateRoot.listFiles()?.filter { it.extension=="tmp" }?.forEach { requireStore(it.delete(),"TEMP_PURGE_FAILED") }
                cache.delete("records",null,null);db.delete("records","kind NOT IN ('sentinel','tombstone')",null)
            }
            for(connection in listOf(db,cache,nonces)) {
                connection.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)",null).use { requireStore(it.moveToFirst()&&it.getInt(0)==0,"CHECKPOINT_BUSY") }
                connection.execSQL("VACUUM")
            }
            db.close();cache.close();nonces.close()
            requireStore(!db.isOpen&&!cache.isOpen&&!nonces.isOpen,"DATABASE_CLOSE_FAILED")
            for(file in listOf(File(root,"main.sqlite"),File(privateRoot,"cache.sqlite"),File(privateRoot,"nonce.sqlite"))) {
                for(suffix in listOf("-wal","-shm")) { val sidecar=File(file.path+suffix);requireStore(!sidecar.exists()||sidecar.delete(),"SIDECAR_PURGE_FAILED") }
            }
            requireStore(File(privateRoot,"cache.sqlite").delete(),"CACHE_PURGE_FAILED")
            db=database(File(root,"main.sqlite"));cache=database(File(privateRoot,"cache.sqlite"));nonces=database(File(privateRoot,"nonce.sqlite"))
            cache.execSQL("CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))")
            transaction(allowDeleting=true) { protectReopenedDatabases();setMeta("deleting","0");setMeta("ready","0") }
            return generation
        } finally { currentLease.shared() }
    }

}
