import Foundation
import CryptoKit
import CSQLite
import Darwin

public struct MediaOriginalResolution: Sendable {
    public let response: Data
    public let original: Data?
}

typealias Object = [String: Any]
func json(_ data: Data) throws -> Object {
    guard let value = try JSONSerialization.jsonObject(with: data) as? Object else { throw StoreError.invalidInput }; return value
}
func bytes(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed, .withoutEscapingSlashes])
}
func text(_ value: Any?) throws -> String {
    guard let s = value as? String else { throw StoreError.invalidInput }; return s
}
func opaque(_ s: String) throws {
    guard !s.isEmpty, s.utf8.count <= 256, s.utf8.allSatisfy({ ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || [46,95,58,45].contains($0) }) else { throw StoreError.invalidInput }
}
func integer(_ value: Any?, zero: Bool = false) throws -> Int64 {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.rounded() == n.doubleValue,
          n.doubleValue <= 9_007_199_254_740_991, n.doubleValue >= (zero ? 0 : 1) else { throw StoreError.invalidInput }; return n.int64Value
}
func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func version(_ s: Object?) -> Object? {
    guard let s else { return nil }; return ["rowRevision":s["rowRevision"] as Any,"contentRevision":s["contentRevision"] as Any,"sourceEpoch":s["sourceEpoch"] as Any]
}
func same(_ a: Any?, _ b: Any?) -> Bool {
    guard let a, !(a is NSNull) else { return b == nil || b is NSNull }
    guard let b, !(b is NSNull) else { return false }
    return (try? bytes(a)) == (try? bytes(b))
}
func removed(_ source: Object) -> Bool { ["deleted","access_revoked"].contains(source["status"] as? String ?? "") }
let purgeScopes = ["original","derived_text","evidence","index","artifacts","corrections","temporary","journal","notifications"]

struct Row: Codable {
    var kind: String; var id: String; var source: String
    var revision: Int64; var generation: Int64; var keyVersion: Int
    var nonce: Data; var ciphertext: Data
}

enum StorePayloadLimit {
    case standard, capturedImage

    var bytes: Int {
        switch self {
        case .standard: return 64 * 1024 * 1024
        case .capturedImage: return 100 * 1024 * 1024
        }
    }
}

func readBoundedOriginalEnvelope(_ url: URL, maximumBytes: Int) throws -> Data {
    let fd = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    guard fd >= 0 else { throw StoreError.missingOriginal }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? file.close() }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
          info.st_size > 0, info.st_size <= maximumBytes else { throw StoreError.authentication }
    let size = Int(info.st_size)
    guard let data = try file.read(upToCount: size), data.count == size else { throw StoreError.authentication }
    if let extra = try file.read(upToCount: 1), !extra.isEmpty { throw StoreError.authentication }
    return data
}

private func sealedOriginalLimit(plaintextBytes: Int) -> Int {
    let base64Length = ((plaintextBytes + 16 + 2) / 3) * 4
    // JSON can escape each Base64 slash. The rest of Row, including two
    // opaque IDs of at most 256 ASCII bytes, fits within 2 KiB.
    return 2 * base64Length + 2048
}

/// System SQLite + authenticated payload encryption. The SQLite pages are not
/// SQLCipher encrypted. Opaque control columns are deliberately cleartext.
public final class ProtectedStore: @unchecked Sendable {
    public let root: URL
    public let ownerID: String
    private var db: OpaquePointer?
    private var lease: StoreLease?
    private let mutex = NSRecursiveLock()
    private var keys: any StoreKeyProvider
    private var ready = false
    private var noncePool: [Data] = []
    private var writeKeyVersion = 0
    private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    public init(root: URL, ownerID: String, keys supplied: (any StoreKeyProvider)? = nil) throws {
        try opaque(ownerID); self.root = root.standardizedFileURL; self.ownerID = ownerID
        self.keys = supplied ?? KeyStore(namespace: "uninitialized")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions:0o700])
        try Self.protect(root, cache: false)
        let media = root.appendingPathComponent("Media")
        try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true, attributes: [.posixPermissions:0o700])
        try Self.protect(media, cache: false)
        self.lease = try StoreLease(root:root)
        guard sqlite3_open_v2(root.appendingPathComponent("main.sqlite").path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else { throw StoreError.sqlite(sqlite3_errcode(db)) }
        do {
            sqlite3_busy_timeout(db, 5000)
            try sql("PRAGMA journal_mode=WAL"); try sql("PRAGMA secure_delete=ON"); try sql("PRAGMA synchronous=FULL"); try sql("PRAGMA temp_store=MEMORY")
            // Serialize the schema check and commit the initial tables with
            // the identity and authenticated sentinel under the same writer lock.
            try sql("BEGIN IMMEDIATE")
            do {
                let tables = Set(try rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map { $0[0] as! String })
                guard tables.isEmpty || tables == Set(["meta","records","nonces"]) else { throw StoreError.unsupportedSchema }
                try sql("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)")
                try sql("CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))")
                try sql("CREATE TABLE IF NOT EXISTS nonces(version INTEGER NOT NULL,nonce BLOB NOT NULL,PRIMARY KEY(version,nonce))")
                guard try rows("PRAGMA main.quick_check").first?.first as? String == "ok" else { throw StoreError.authentication }
                let initialized = try meta("schema") != nil
                if !initialized {
                    guard try count("SELECT count(*) FROM records") == 0,
                          !FileManager.default.fileExists(atPath:root.appendingPathComponent("cache.sqlite").path),
                          try FileManager.default.contentsOfDirectory(atPath:media.path).isEmpty else { throw StoreError.unsupportedSchema }
                    try setMeta("schema","1"); try setMeta("policy","1"); try setMeta("owner",ownerID)
                    try setMeta("storeID",UUID().uuidString); try setMeta("generation","1"); try setMeta("activeKey","1"); try setMeta("sequence","0"); try setMeta("deleting","0")
                }
                guard try meta("schema") == "1", try meta("policy") == "1", try meta("owner") == ownerID, let storeID = try meta("storeID"), UUID(uuidString:storeID) != nil else { throw StoreError.unsupportedSchema }
                if supplied == nil { self.keys = KeyStore(namespace: "co.twoweeks.memoed.store." + storeID + "." + hash(Data(ownerID.utf8))) }
                _ = try self.keys.key(version:try activeKey(),create:!initialized)
                if !initialized {
                    writeKeyVersion = try activeKey(); let nonce = Data(AES.GCM.Nonce()); noncePool = [nonce]
                    try sql("INSERT INTO nonces VALUES(?,?)",[writeKeyVersion,nonce])
                    try put("sentinel","store",source:"store",revision:1,payload:Data("memoed-protected-store-v1".utf8)); noncePool = []
                }
                guard try read("sentinel","store") == Data("memoed-protected-store-v1".utf8) else { throw StoreError.authentication }
                try setMeta("ready","0"); try sql("COMMIT")
            } catch { try? sql("ROLLBACK"); throw error }
            // Canonical identity and key are verified before opening cache.
            // Only a cache-local corruption/schema error may reset these files.
            do { try prepareCache() }
            catch let error as StoreError {
                let corrupt: Bool
                switch error { case .cacheCorrupt: corrupt = true; case .sqlite(let code): corrupt = [SQLITE_CORRUPT,SQLITE_NOTADB].contains(code & 0xff); default: corrupt = false }
                guard corrupt, let lease else { throw error }
                try lease.exclusive(); defer { try? lease.shared() }
                if try rows("PRAGMA database_list").contains(where: { $0[1] as? String == "cache" }) { try sql("DETACH DATABASE cache") }
                for suffix in ["","-wal","-shm","-journal"] {
                    let url = root.appendingPathComponent("cache.sqlite" + suffix)
                    if FileManager.default.fileExists(atPath:url.path) { try FileManager.default.removeItem(at:url) }
                }
                try prepareCache()
            }
            try protectExistingFiles()
        } catch { sqlite3_close_v2(db); db = nil; lease?.close(); throw error }
    }
    deinit { if let db { sqlite3_close_v2(db) } }
    public func close() throws {
        mutex.lock(); defer { mutex.unlock() }; ready = false
        guard let connection = db else { lease?.close(); return }
        let code = sqlite3_close(connection); guard code == SQLITE_OK else { throw StoreError.sqlite(code) }; db = nil; lease?.close()
    }
    static func protect(_ url: URL, cache: Bool, media: Bool = false) throws {
        var directory: ObjCBool = false; _ = FileManager.default.fileExists(atPath: url.path, isDirectory: &directory)
        try FileManager.default.setAttributes([.posixPermissions:directory.boolValue ? 0o700 : 0o600], ofItemAtPath: url.path)
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey:media ? FileProtectionType.completeUnlessOpen : FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
        #endif
        var u = url; var values = URLResourceValues(); values.isExcludedFromBackup = cache; try u.setResourceValues(values)
    }
    static func protectListedFile(_ url: URL, cache: Bool, media: Bool = false) throws {
        do { try protect(url, cache: cache, media: media) }
        catch let error as CocoaError where url.pathExtension == "tmp" &&
            (error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile) {
            // Another opener may have moved a staging file after enumeration.
            var status = stat()
            let parent = url.deletingLastPathComponent().path
            guard lstat(url.path, &status) == -1, errno == ENOENT,
                  lstat(parent, &status) == 0, status.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR) else { throw error }
        }
    }
    private func protectExistingFiles() throws {
        for url in try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
            let name = url.lastPathComponent
            if name == captureStagingRoot.lastPathComponent {
                try Self.protectListedFile(url, cache: true, media: true)
            } else {
                try Self.protectListedFile(url, cache: name == "coordinator.lock" || name.hasPrefix("cache.sqlite") || name.hasSuffix("-wal") || name.hasSuffix("-shm") || name.hasSuffix("-journal") || name.hasSuffix(".tmp"))
            }
        }
        for url in try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("Media"), includingPropertiesForKeys: nil) { try Self.protectListedFile(url, cache:url.pathExtension == "tmp", media:true) }
    }
    private func protectReopenedDatabases() throws {
        // The open WAL connections retain their sidecars until close. Erase
        // replaces the cache and sidecars before publishing the new generation.
        for name in ["main.sqlite","cache.sqlite"] {
            try Self.protect(root.appendingPathComponent(name),cache:name == "cache.sqlite")
            for suffix in ["-wal","-shm","-journal"] {
                let sidecar = root.appendingPathComponent(name + suffix)
                if FileManager.default.fileExists(atPath:sidecar.path) { try Self.protect(sidecar,cache:true) }
            }
        }
    }
    private func prepareCache() throws {
        let path = root.appendingPathComponent("cache.sqlite")
        if FileManager.default.fileExists(atPath:path.path) { try Self.protect(path,cache:true) }
        try sql("ATTACH DATABASE ? AS cache",[path.path])
        guard try rows("PRAGMA cache.journal_mode=WAL").first?.first as? String == "wal" else { throw StoreError.protectionUnavailable }
        try sql("PRAGMA cache.secure_delete=ON"); try sql("PRAGMA cache.synchronous=FULL")
        let tables = Set(try rows("SELECT name FROM cache.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map { $0[0] as! String })
        guard tables.isEmpty || tables == Set(["records"]) else { throw StoreError.cacheCorrupt }
        try sql("CREATE TABLE IF NOT EXISTS cache.records(kind TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,key_version INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(kind,id))")
        let columns = try rows("PRAGMA cache.table_info(records)").map { $0[1] as! String }
        guard columns == ["kind","id","source","revision","generation","key_version","payload"],
              try rows("PRAGMA cache.quick_check").first?.first as? String == "ok" else { throw StoreError.cacheCorrupt }
    }
    func sql(_ query: String, _ values: [Any] = []) throws {
        _ = try rows(query, values)
    }
    func rows(_ query: String, _ values: [Any] = []) throws -> [[Any]] {
        guard let db else { throw StoreError.closed }; var statement: OpaquePointer?
        let prepare = sqlite3_prepare_v2(db, query, -1, &statement, nil)
        guard prepare == SQLITE_OK, let statement else { if let statement { sqlite3_finalize(statement) }; throw StoreError.sqlite(prepare) }; defer { sqlite3_finalize(statement) }
        for (i,value) in values.enumerated() {
            let index = Int32(i + 1); let result: Int32
            if let b = value as? Data { result = b.withUnsafeBytes { sqlite3_bind_blob(statement,index,$0.baseAddress,Int32(b.count),transient) } }
            else if let n = value as? Int64 { result = sqlite3_bind_int64(statement,index,n) }
            else if let n = value as? Int { result = sqlite3_bind_int64(statement,index,Int64(n)) }
            else if let s = value as? String { result = sqlite3_bind_text(statement,index,s,-1,transient) }
            else { throw StoreError.invalidInput }
            guard result == SQLITE_OK else { throw StoreError.sqlite(result) }
        }
        var output: [[Any]] = []
        while true {
            let code = sqlite3_step(statement)
            if code == SQLITE_DONE { break }; guard code == SQLITE_ROW else { throw StoreError.sqlite(code) }
            var row: [Any] = []
            for i in 0..<sqlite3_column_count(statement) {
                switch sqlite3_column_type(statement,i) {
                case SQLITE_INTEGER: row.append(sqlite3_column_int64(statement,i))
                case SQLITE_BLOB:
                    let size = Int(sqlite3_column_bytes(statement,i)); row.append(size == 0 ? Data() : Data(bytes:sqlite3_column_blob(statement,i)!,count:size))
                case SQLITE_TEXT: row.append(String(cString:sqlite3_column_text(statement,i)))
                default: row.append(NSNull())
                }
            }; output.append(row)
        }; return output
    }
    func count(_ query: String, _ values: [Any] = []) throws -> Int64 { try rows(query,values).first?.first as? Int64 ?? 0 }
    func meta(_ key: String) throws -> String? { try rows("SELECT v FROM meta WHERE k=?",[key]).first?.first as? String }
    func setMeta(_ key: String, _ value: String) throws { try sql("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",[key,value]) }
    func activeKey() throws -> Int { guard let s = try meta("activeKey"), let n = Int(s), n > 0 else { throw StoreError.unsupportedSchema }; return n }
    func generationLocked() throws -> Int64 { guard let s = try meta("generation"), let n = Int64(s), n > 0 else { throw StoreError.unsupportedSchema }; return n }
    public func generation() throws -> Int64 { mutex.lock(); defer { mutex.unlock() }; guard let lease else { throw StoreError.closed };try lease.assertHeld(); return try generationLocked() }
    func checkGeneration(_ value: Int64) throws { guard value == (try generationLocked()) else { throw StoreError.staleGeneration } }
    func write<T>(reserving reservationCount: Int = 0, allowDeleting: Bool = false,_ action: () throws -> T) throws -> T {
        mutex.lock(); defer { mutex.unlock() }
        guard let lease else { throw StoreError.closed };try lease.assertHeld()
        try sql("BEGIN IMMEDIATE")
        defer { noncePool.removeAll() }
        do {
            if !allowDeleting, try meta("deleting") == "1" { throw StoreError.erasePending }
            writeKeyVersion = try activeKey()
            _ = try keys.key(version:writeKeyVersion,create:false)
            if reservationCount > 0 {
                // Commit before sealing so a rollback or orphaned file cannot free a used nonce.
                for _ in 0..<reservationCount {
                    let nonce = Data(AES.GCM.Nonce())
                    try sql("INSERT INTO nonces VALUES(?,?)",[writeKeyVersion,nonce])
                    noncePool.append(nonce)
                }
                try sql("COMMIT")
                try sql("BEGIN IMMEDIATE")
                if !allowDeleting, try meta("deleting") == "1" { throw StoreError.erasePending }
                guard writeKeyVersion == (try activeKey()) else { throw StoreError.conflict }
            }
            let output = try action()
            // seal removes a nonce before use. Reclaim only unused entries from
            // this reservation, in the transaction that completed the action.
            for nonce in noncePool {
                try sql("DELETE FROM nonces WHERE version=? AND nonce=?",[writeKeyVersion,nonce])
            }
            try sql("COMMIT"); return output
        } catch { try? sql("ROLLBACK"); throw error }
    }
    func snapshot<T>(checkingActiveKey: Bool = false,_ action: () throws -> T) throws -> T {
        mutex.lock(); defer { mutex.unlock() }
        guard let lease else { throw StoreError.closed };try lease.assertHeld()
        try sql("BEGIN IMMEDIATE")
        do {
            guard try meta("deleting") != "1" else { throw StoreError.erasePending }
            if checkingActiveKey { _ = try keys.key(version:try activeKey(),create:false) }
            let output = try action(); try sql("COMMIT"); return output
        }
        catch { try? sql("ROLLBACK"); throw error }
    }
    private func identity(_ row: Row) throws -> Data {
        try bytes(["format":1,"keyVersion":row.keyVersion,"ownerId":ownerID,"kind":row.kind,"id":row.id,"sourceId":row.source,"rowRevision":row.revision,"generation":row.generation])
    }
    func seal(_ kind: String, _ id: String, source: String, revision: Int64, payload: Data,
              limit: StorePayloadLimit = .standard) throws -> Row {
        try opaque(id); try opaque(source)
        guard revision > 0, payload.count <= limit.bytes, let nonce = noncePool.popLast() else { throw StoreError.nonceExhausted }
        var row = Row(kind:kind,id:id,source:source,revision:revision,generation:try generationLocked(),keyVersion:writeKeyVersion,nonce:nonce,ciphertext:Data())
        let box = try AES.GCM.seal(payload,using:keys.key(version:row.keyVersion,create:false),nonce:AES.GCM.Nonce(data:nonce),authenticating:identity(row))
        row.ciphertext = box.ciphertext + box.tag; return row
    }
    func unseal(_ row: Row) throws -> Data {
        guard row.ciphertext.count >= 16 else { throw StoreError.authentication }
        guard try count("SELECT count(*) FROM nonces WHERE version=? AND nonce=?",[row.keyVersion,row.nonce]) == 1 else { throw StoreError.authentication }
        do {
            let box = try AES.GCM.SealedBox(nonce:AES.GCM.Nonce(data:row.nonce),ciphertext:row.ciphertext.dropLast(16),tag:row.ciphertext.suffix(16))
            return try AES.GCM.open(box,using:keys.key(version:row.keyVersion,create:false),authenticating:identity(row))
        } catch let error as StoreError { throw error } catch { throw StoreError.authentication }
    }
    func save(_ row: Row, cache: Bool = false) throws {
        try sql("INSERT OR REPLACE INTO \(cache ? "cache" : "main").records VALUES(?,?,?,?,?,?,?)",[row.kind,row.id,row.source,row.revision,row.generation,row.keyVersion,try JSONEncoder().encode(row)])
    }
    func put(_ kind: String, _ id: String, source: String, revision: Int64, payload: Data, cache: Bool = false) throws {
        try save(seal(kind,id,source:source,revision:revision,payload:payload),cache:cache)
    }
    func stored(_ kind: String, _ id: String, cache: Bool = false) throws -> Row? {
        guard let result = try rows("SELECT source,revision,generation,key_version,payload FROM \(cache ? "cache" : "main").records WHERE kind=? AND id=?",[kind,id]).first, let payload = result[4] as? Data else { return nil }
        let row = try JSONDecoder().decode(Row.self,from:payload)
        guard row.kind == kind, row.id == id, row.source == result[0] as? String, row.revision == result[1] as? Int64, row.generation == result[2] as? Int64, Int64(row.keyVersion) == result[3] as? Int64 else { throw StoreError.authentication }; return row
    }
    func read(_ kind: String, _ id: String, cache: Bool = false) throws -> Data? { try stored(kind,id,cache:cache).map(unseal) }
    func object(_ kind: String, _ id: String) throws -> Object? { try read(kind,id).map(json) }
    func sourceMetadataLocked(_ sourceID: String) throws -> (row: Row, value: Object)? {
        try opaque(sourceID)
        guard let row = try stored("source",sourceID) else { return nil }
        let value = try json(unseal(row))
        guard row.source == sourceID, value["ownerId"] as? String == ownerID, value["id"] as? String == sourceID,
              row.revision == (try integer(value["rowRevision"])) else { throw StoreError.authentication }
        return (row,value)
    }
    private func materializedSourceLocked(_ metadata: (row: Row, value: Object)) throws -> Object {
        let row = metadata.row
        guard row.generation == (try generationLocked()) else { throw StoreError.authentication }
        var source = metadata.value
        for (field,kind) in [("content","interpretation"),("correction","correction")] {
            if let layer = try stored(kind,row.id) {
                guard layer.source == row.source, layer.revision == row.revision,
                      layer.generation == row.generation else { throw StoreError.authentication }
                source[field] = try json(unseal(layer))
            } else {
                source[field] = NSNull()
            }
        }
        return source
    }
    func sourceLocked(_ sourceID: String) throws -> Object? {
        try sourceMetadataLocked(sourceID).map(materializedSourceLocked)
    }
    func tombstoneLocked(_ sourceID: String) throws -> Object? { try object("tombstone",sourceID) }
    public func tombstone(_ sourceID: String) throws -> Data? { try snapshot { try tombstoneLocked(sourceID).map(bytes) } }
    public func source(_ sourceID: String) throws -> Data? { try snapshot { guard let source = try sourceLocked(sourceID) else { return nil }; if try tombstoneLocked(sourceID) != nil, !removed(source) { return nil }; return try bytes(source) } }
    public func authority(sourceID: String,missingEpoch: UInt64,nowMs: UInt64) throws -> Data {
        try snapshot {
            let source = try sourceMetadataLocked(sourceID)?.value, tombstone = try tombstoneLocked(sourceID)
            return try bytes(["ownerId":ownerID,"sourceId":sourceID,"rowRevision":tombstone?["rowRevision"] ?? source?["rowRevision"] ?? 0,"contentRevision":tombstone?["contentRevision"] ?? source?["contentRevision"] ?? 0,"sourceEpoch":tombstone?["sourceEpoch"] ?? source?["sourceEpoch"] ?? missingEpoch,"deleted":tombstone != nil || source.map(removed) == true,"observedAtMs":nowMs])
        }
    }
    func mediaURL(_ handle: String) -> URL { root.appendingPathComponent("Media").appendingPathComponent(hash(Data(handle.utf8)) + ".blob") }
    func originalLocked(_ handle: String, generation: Int64? = nil, boundedBytes: Int? = nil) throws -> Data? {
        guard let descriptor = try stored("media",handle) else { return nil }
        let encoded: Data
        if let boundedBytes {
            encoded = try readBoundedOriginalEnvelope(mediaURL(handle), maximumBytes: sealedOriginalLimit(plaintextBytes: boundedBytes))
        } else {
            encoded = try Data(contentsOf: mediaURL(handle))
        }
        let file = try JSONDecoder().decode(Row.self, from: encoded)
        guard file.kind == "original",file.id == handle,file.source == descriptor.source else { throw StoreError.authentication }
        if let boundedBytes, file.ciphertext.count != boundedBytes + 16 { throw StoreError.authentication }
        if let generation {
            guard descriptor.generation == generation, file.generation == generation,
                  file.revision == descriptor.revision else { throw StoreError.authentication }
        }
        return try unseal(file)
    }
    public func stagedOriginal(handle: String) throws -> Data? { try snapshot { try opaque(handle); if let row = try stored("media",handle), try tombstoneLocked(row.source) != nil { throw StoreError.removed }; return try originalLocked(handle) } }
    func stage(_ sourceID: String, _ handle: String, _ data: Data, limit: StorePayloadLimit = .standard) throws {
        try opaque(sourceID); try opaque(handle); guard !data.isEmpty else { throw StoreError.invalidInput }
        if let source = try sourceLocked(sourceID), removed(source) { throw StoreError.removed }
        if try tombstoneLocked(sourceID) != nil { throw StoreError.removed }
        if let existing = try stored("media",handle) {
            guard existing.source == sourceID, try originalLocked(handle) == data else { throw StoreError.conflict }; return
        }
        let row = try seal("original",handle,source:sourceID,revision:1,payload:data,limit:limit)
        let temporary = root.appendingPathComponent("Media").appendingPathComponent(UUID().uuidString + ".tmp")
        let fd = Darwin.open(temporary.path,O_WRONLY | O_CREAT | O_EXCL,0o600)
        guard fd >= 0 else { throw StoreError.missingOriginal }
        do {
            try Self.protect(temporary,cache:true,media:true)
            let encoded = try JSONEncoder().encode(row)
            try encoded.withUnsafeBytes { raw in
                var offset = 0
                while offset < encoded.count {
                    let n = Darwin.write(fd,raw.baseAddress!.advanced(by:offset),encoded.count-offset)
                    guard n > 0 else { throw StoreError.missingOriginal }; offset += n
                }
            }
            guard fsync(fd) == 0 else { throw StoreError.missingOriginal }
            guard Darwin.close(fd) == 0 else { throw StoreError.missingOriginal }
        } catch { _ = Darwin.close(fd); throw error }
        guard rename(temporary.path,mediaURL(handle).path) == 0 else { throw StoreError.missingOriginal }
        try Self.protect(mediaURL(handle),cache:false,media:true)
        let directory = Darwin.open(root.appendingPathComponent("Media").path,O_RDONLY)
        guard directory >= 0 else { throw StoreError.missingOriginal }
        let synced = fsync(directory); _ = Darwin.close(directory); guard synced == 0 else { throw StoreError.missingOriginal }
        try put("media",handle,source:sourceID,revision:1,payload:bytes(["sha256":hash(data),"bytes":data.count]))
    }
    public func putOriginal(sourceID: String, handle: String, bytes: Data) throws { try write(reserving:2) { try stage(sourceID,handle,bytes) } }
    public func original(sourceID: String) throws -> Data {
        try snapshot {
            guard try tombstoneLocked(sourceID) == nil, let source = try sourceLocked(sourceID), !removed(source) else {
                throw StoreError.missingOriginal
            }
            return try originalLocked(sourceID, source: source)
        }
    }
    private func originalLocked(_ sourceID: String, source: Object, generation: Int64? = nil,
                                boundedBytes: Int? = nil) throws -> Data {
        guard let original = source["original"] as? Object, original["availability"] as? String == "local",
              let handle = original["handle"] as? String, let row = try stored("media",handle), row.source == sourceID,
              let data = try originalLocked(handle, generation: generation, boundedBytes: boundedBytes),
              hash(data) == original["sha256"] as? String,
              data.count == original["bytes"] as? Int else { throw StoreError.missingOriginal }
        return data
    }
    public func execute(effect: Data, sourceID: String, generation: Int64, originalBytes: Data? = nil,
                        authorize: () throws -> Void = {}) throws -> Data {
        let decoded = Result { try json(effect) }
        let requestedKind = (try? decoded.get())?["kind"] as? String
        func perform() throws -> Data {
            try checkGeneration(generation); try opaque(sourceID)
            try authorize()
            let e = try decoded.get(), kind = try text(e["kind"]), key = try text(e["idempotencyKey"]), effectID = try text(e["id"])
            try opaque(key); try opaque(effectID)
            if kind == "query_receipt" {
                let target = try text(e["targetKey"]); let saved = try object("receipt",target)
                if let row = try stored("receipt",target), row.source != sourceID { throw StoreError.conflict }
                if let saved { guard let ids = saved["attemptIds"] as? [String], ids.contains(try text(e["targetId"])) else { throw StoreError.conflict } }
                return try bytes(saved == nil ? ["type":"receipt_absent","effectId":effectID] : ["type":"receipt_found","effectId":effectID,"receipt":saved!["receipt"] as Any])
            }
            var intent = e; intent.removeValue(forKey:"id")
            let fingerprint = hash(try bytes(["sourceId":sourceID,"effect":intent]))
            if let saved = try object("receipt",key) {
                guard try stored("receipt",key)?.source == sourceID, saved["fingerprint"] as? String == fingerprint else { throw StoreError.conflict }
                var ids = saved["attemptIds"] as? [String] ?? []
                if !ids.contains(effectID) { ids.append(effectID);var updated = saved;updated["attemptIds"] = ids;try put("receipt",key,source:sourceID,revision:1,payload:bytes(updated)) }
                return try bytes(["type":"receipt","effectId":effectID,"receipt":saved["receipt"] as Any])
            }
            let receiptID = "r:" + hash(Data(key.utf8)); var receipt: Object
            if kind == "stage_original" {
                guard let original = e["original"] as? Object else { throw StoreError.invalidInput }
                let handle = try text(original["handle"]), data = try originalBytes ?? originalLocked(handle)
                guard let data, hash(data) == original["sha256"] as? String, data.count == original["bytes"] as? Int else { throw StoreError.missingOriginal }
                try stage(sourceID,handle,data)
                receipt = ["kind":"original_staged","sha256":hash(data),"bytes":data.count,"handle":handle,"receiptId":receiptID]
            } else if kind == "commit_source" {
                guard let source = e["source"] as? Object, source["id"] as? String == sourceID, source["ownerId"] as? String == ownerID,
                      let outbox = e["outbox"] as? Object, outbox["sourceId"] as? String == sourceID else { throw StoreError.invalidInput }
                for field in ["rowRevision","contentRevision","sourceEpoch"] { _ = try integer(source[field]) }
                for (name,value) in [("source",source),("outbox",outbox)] {
                    let exact = Data(try text(e[name + "Json"]).utf8)
                    guard same(try json(exact),value), hash(exact) == e[name + "Sha256"] as? String else { throw StoreError.authentication }
                }
                let before = try sourceMetadataLocked(sourceID)?.value
                guard try tombstoneLocked(sourceID) == nil else { throw StoreError.removed }
                guard same(version(before),e["baseVersion"]), same(version(source),outbox["version"]) else { throw StoreError.conflict }
                if let before, removed(before) { throw StoreError.removed }
                if let original = source["original"] as? Object, original["availability"] as? String == "local" {
                    let handle = try text(original["handle"])
                    guard let media = try stored("media",handle), media.source == sourceID, let data = try originalLocked(handle), hash(data) == original["sha256"] as? String, data.count == original["bytes"] as? Int else { throw StoreError.missingOriginal }
                }
                let revision = try integer(source["rowRevision"]); var metadata = source
                metadata["content"] = NSNull(); metadata["correction"] = NSNull()
                try put("source",sourceID,source:sourceID,revision:revision,payload:bytes(metadata))
                for (field,type) in [("content","interpretation"),("correction","correction")] {
                    if let value = source[field] as? Object { try put(type,sourceID,source:sourceID,revision:revision,payload:bytes(value)) }
                    else { try sql("DELETE FROM records WHERE kind=? AND id=?",[type,sourceID]) }
                }
                try put("outbox",key,source:sourceID,revision:revision,payload:Data(try text(e["outboxJson"]).utf8))
                if removed(source) { try put("tombstone",sourceID,source:sourceID,revision:revision,payload:bytes(["sourceId":sourceID,"rowRevision":revision,"contentRevision":source["contentRevision"] as Any,"sourceEpoch":source["sourceEpoch"] as Any,"serverSequence":NSNull()])) }
                try sql("DELETE FROM cache.records WHERE source=?",[sourceID])
                receipt = ["kind":"source_committed","sourceSha256":e["sourceSha256"] as Any,"outboxSha256":e["outboxSha256"] as Any,"version":version(source) as Any,"receiptId":receiptID]
            } else if kind == "apply_index" {
                guard e["sourceId"] as? String == sourceID, let source = try sourceLocked(sourceID), same(version(source),e["version"]), let projection = e["projection"] as? Object else { throw StoreError.conflict }
                let exact = Data(try text(e["projectionJson"]).utf8)
                guard hash(exact) == e["projectionSha256"] as? String, same(try json(exact),projection), projection["sourceId"] as? String == sourceID, same(version(source),version(projection)) else { throw StoreError.authentication }
                try sql("DELETE FROM cache.records WHERE source=?",[sourceID])
                if removed(source) {
                    guard e["removeOriginal"] as? Bool == true, e["purgeScopes"] as? [String] == purgeScopes else { throw StoreError.incompletePurge }
                    try purgeLocked(sourceID)
                } else {
                    guard e["removeOriginal"] as? Bool == false else { throw StoreError.invalidInput }
                    let revision = try integer(source["rowRevision"])
                    try put("projection_seed",sourceID,source:sourceID,revision:revision,payload:exact)
                    if projection["indexable"] as? Bool == true { try put("projection",sourceID,source:sourceID,revision:revision,payload:exact,cache:true) }
                }
                try sql("DELETE FROM records WHERE kind='outbox' AND source=?",[sourceID])
                receipt = ["kind":"index_applied","projectionSha256":e["projectionSha256"] as Any,"version":e["version"] as Any,"receiptId":receiptID,"purgedScopes":e["purgeScopes"] as Any]
            } else { throw StoreError.invalidInput }
            try put("receipt",key,source:sourceID,revision:1,payload:bytes(["fingerprint":fingerprint,"receipt":receipt,"attemptIds":[effectID]]))
            return try bytes(["type":"receipt","effectId":effectID,"receipt":receipt])
        }
        switch requestedKind {
        case "query_receipt": return try snapshot(checkingActiveKey:true,perform)
        case "stage_original": return try write(reserving:3,perform) // Original, descriptor, receipt.
        case "commit_source": return try write(reserving:6,perform) // Source, interpretation, correction, outbox, tombstone, receipt.
        case "apply_index": return try write(reserving:3,perform) // Projection seed, projection, receipt.
        default: return try write(perform)
        }
    }
    // These protected bookkeeping rows use an internal grouping key, not a Source ID.
    private static let workflowRunKinds = "('workflow_started','workflow_request','workflow_journal','workflow_claim','workflow_outcome')"
    private static let internalGroupingKinds = "('workflow_started','workflow_request','workflow_journal','workflow_claim','workflow_outcome','local_preparation_plan')"

    func purgeLocked(_ sourceID: String) throws {
        try purgeWorkflowDependenciesLocked(sourceID)
        var controls: [String:Object] = [:], effects: [String:Object] = [:], receipts: [String:Object] = [:], fingerprints: [String:String] = [:]
        var claims: Set<String> = [], outcomes: Set<String> = [], receiptIDs: Set<String> = []
        for row in try rows("SELECT id FROM records WHERE kind='journal' AND source=?",[sourceID]) {
            let id = row[0] as! String
            if let result = try object("journal",id), tombstoneJournal(result,sourceID) {
                controls[id] = result
                for e in journalEffects(result) {
                    effects[try text(e["id"])] = e
                    if let receipt = try deletionReceipt(e) {
                        let key = try text(e["idempotencyKey"]);receipts[key] = receipt
                        var intent = e;intent.removeValue(forKey:"id");fingerprints[key] = hash(try bytes(["sourceId":sourceID,"effect":intent]))
                    }
                }
            }
        }
        for row in try rows("SELECT kind,id FROM records WHERE source=? AND kind IN ('claim','receipt','outcome')",[sourceID]) {
            let kind = row[0] as! String,id = row[1] as! String
            guard let saved = try object(kind,id) else { continue }
            if kind == "claim",let runID = saved["runId"] as? String,let journal = controls[runID],journalEffects(journal).contains(where:{ same($0,saved["effect"]) }) { claims.insert(id) }
            if kind == "receipt",let expected = receipts[id],same(saved["receipt"],expected),saved["fingerprint"] as? String == fingerprints[id] { receiptIDs.insert(id) }
            if kind == "outcome",controlOutcome(saved,effects,receipts) { outcomes.insert(id) }
        }
        // An OS notification publisher must be connected before it can persist
        // notification handles. Never acknowledge an unperformed cancellation.
        guard try count("SELECT count(*) FROM records WHERE kind='notification' AND source=?",[sourceID]) == 0 else { throw StoreError.incompletePurge }
        for row in try rows("SELECT id FROM records WHERE kind='media' AND source=?",[sourceID]) {
            let url = mediaURL(row[0] as! String); if FileManager.default.fileExists(atPath:url.path) { try FileManager.default.removeItem(at:url) }
        }
        for row in try rows("""
            SELECT kind,id FROM records WHERE source=? AND kind NOT IN ('source','tombstone','sentinel')
            AND kind NOT IN \(Self.internalGroupingKinds)
            """, [sourceID]) {
            let kind = row[0] as! String, id = row[1] as! String
            if kind == "journal" && controls[id] != nil { continue }
            if kind == "claim" && claims.contains(id) { continue }
            if kind == "receipt" && receiptIDs.contains(id) { continue }
            if kind == "outcome" && outcomes.contains(id) { continue }
            try sql("DELETE FROM records WHERE kind=? AND id=?",[kind,id])
        }
        try sql("DELETE FROM cache.records WHERE source=?",[sourceID])
    }
    public func pending() throws -> [Data] {
        try snapshot { try rows("SELECT id FROM records WHERE kind='outbox' ORDER BY id").map { try read("outbox",$0[0] as! String)! } }
    }
    private func checkRecovery(_ sequence: Int64, _ digest: String, attempt: String? = nil) throws {
        if let attempt, try meta("recoveryAttempt") != attempt { throw StoreError.authorityRequired }
        let completed = Int64(try meta("sequence") ?? "0") ?? 0
        let pending = Int64(try meta("recoverySequence") ?? "0") ?? 0
        guard sequence >= max(completed,pending) else { throw StoreError.authorityRequired }
        if sequence == pending, let prior = try meta("recoveryDigest"), !prior.isEmpty, prior != digest { throw StoreError.authorityRequired }
        if sequence == completed, let prior = try meta("authorityDigest"), !prior.isEmpty, prior != digest { throw StoreError.authorityRequired }
    }
    public func recover(authority: Data) throws {
        mutex.lock(); defer { mutex.unlock() }
        let a = try json(authority)
        guard try integer(a["schemaVersion"]) == 1, try integer(a["policyVersion"]) == 1,
              a["ownerId"] as? String == ownerID,
              let confirmed = a["confirmed"] as? NSNumber, CFGetTypeID(confirmed) == CFBooleanGetTypeID(), confirmed.boolValue,
              let tombstones = a["tombstones"] as? [Object] else { throw StoreError.authorityRequired }
        let sequence = try integer(a["sequence"],zero:true)
        let normalized: [Object] = try tombstones.map { t in
            let id = try text(t["sourceId"]); try opaque(id)
            return ["sourceId":id,"sourceEpoch":try integer(t["sourceEpoch"]),"rowRevision":try t["rowRevision"].map { try integer($0) } ?? 1]
        }.sorted { ($0["sourceId"] as! String) < ($1["sourceId"] as! String) }
        guard Set(normalized.map { $0["sourceId"] as! String }).count == normalized.count else { throw StoreError.invalidInput }
        let snapshotDigest = hash(try bytes(["ownerId":ownerID,"sequence":sequence,"tombstones":normalized,"schemaVersion":1,"policyVersion":1]))
        try checkRecovery(sequence,snapshotDigest)
        ready = false
        if try meta("deleting") == "1" { _ = try finishErase() }
        let attempt = UUID().uuidString
        try write {
            try checkRecovery(sequence,snapshotDigest)
            try setMeta("ready","0"); try setMeta("recoveryAttempt",attempt)
            try setMeta("recoverySequence",String(sequence)); try setMeta("recoveryDigest",snapshotDigest)
        }
        // Each authority tombstone is independently durable and replayable.
        // Keep the global read gate closed until every purge and rebuild ends.
        for tombstone in normalized {
            try write(reserving:2) {
                try checkRecovery(sequence,snapshotDigest,attempt:attempt)
                let id = try text(tombstone["sourceId"]), epoch = try integer(tombstone["sourceEpoch"])
                let before = try sourceMetadataLocked(id)?.value
                if let before, epoch < (try integer(before["sourceEpoch"])) { throw StoreError.authorityRequired }
                let prior = try tombstoneLocked(id)
                if let prior, epoch < (try integer(prior["sourceEpoch"])) {
                    // Old full erase could advance a marker and clear its server sequence.
                    // Keep the stronger barrier when replaying a completed snapshot.
                    guard before == nil, prior["serverSequence"] is NSNull,
                          try meta("sequence") == String(sequence), try meta("authorityDigest") == snapshotDigest else { throw StoreError.authorityRequired }
                    try purgeLocked(id)
                    return
                }
                let rowRevision = max((try? integer(before?["rowRevision"])) ?? (try? integer(prior?["rowRevision"])) ?? 1,try integer(tombstone["rowRevision"]))
                let marker: Object = ["sourceId":id,"rowRevision":rowRevision,"contentRevision":(try? integer(before?["contentRevision"])) ?? (try? integer(prior?["contentRevision"])) ?? 1,"sourceEpoch":epoch,"serverSequence":sequence]
                try put("tombstone",id,source:id,revision:rowRevision,payload:bytes(marker))
                if var source = before { source["status"] = "deleted"; source["uploadStatus"] = "purging"; source["sourceEpoch"] = epoch; source["rowRevision"] = rowRevision; for key in ["original","content","correction","sourceDeclaredAt"] { source[key] = NSNull() }; try put("source",id,source:id,revision:rowRevision,payload:bytes(source)) }
                try sql("DELETE FROM records WHERE source=? AND kind IN ('interpretation','correction')",[id])
                try purgeLocked(id)
            }
        }
        try write {
            try checkRecovery(sequence,snapshotDigest,attempt:attempt)
            for row in try rows("SELECT id FROM records WHERE kind='source'") {
                let id = row[0] as! String
                if let source = try sourceMetadataLocked(id)?.value, removed(source) { try purgeLocked(id) }
            }
            try sql("DELETE FROM cache.records")
        }
        // Rebuild each projection in a bounded transaction; failure leaves the
        // connection gate closed. Main/cache are not one crash-atomic database.
        let ids = try rows("SELECT id FROM records WHERE kind='source'").map { $0[0] as! String }
        for id in ids {
            try write(reserving:1) {
                try checkRecovery(sequence,snapshotDigest,attempt:attempt)
                guard let source = try searchableSourceLocked(id) else { return }
                let candidates = try rows("SELECT kind,id FROM records WHERE source=? AND kind IN ('projection_seed','outbox')",[id])
                for row in candidates {
                    let kind = row[0] as! String
                    guard let value = try object(kind,row[1] as! String) else { continue }
                    let p = kind == "outbox" ? value["projection"] as? Object : value
                    if let p, same(version(source),version(p)), p["indexable"] as? Bool == true {
                        try put("projection",id,source:id,revision:try integer(source["rowRevision"]),payload:bytes(p),cache:true); break
                    }
                }
            }
        }
        try write {
            try checkRecovery(sequence,snapshotDigest,attempt:attempt)
            for row in try rows("SELECT id FROM records WHERE kind='source'") {
                let id = row[0] as! String
                if let source = try sourceMetadataLocked(id)?.value, removed(source) { try purgeLocked(id) }
            }
            let registered = Set(try rows("SELECT id FROM records WHERE kind='media'").map { hash(Data(($0[0] as! String).utf8)) + ".blob" })
            for url in try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil) {
                if url.pathExtension == "tmp" || !registered.contains(url.lastPathComponent) { try FileManager.default.removeItem(at:url) }
            }
            try setMeta("sequence",String(sequence)); try setMeta("authorityDigest",snapshotDigest); try setMeta("recoverySequence","0"); try setMeta("recoveryDigest",""); try setMeta("recoveryAttempt","")
            try setMeta("ready","1")
        }; ready = true
    }
    public func rotateKey() throws -> Int {
        try write {
            let next = try activeKey() + 1; _ = try keys.key(version:next,create:true)
            try setMeta("activeKey",String(next)); return next
        }
    }
    public func projectionIndex() -> ProjectionIndex { ProjectionIndex(store:self) }
    public func journal(runID: String, sourceID: String, generation: Int64) throws -> SourceJournal {
        try opaque(runID); try opaque(sourceID); return SourceJournal(store:self,runID:runID,sourceID:sourceID,generation:generation)
    }
    func requireProjectionReady() throws {
        guard ready, try meta("ready") == "1" else { throw StoreError.notReady }
    }
    private func searchableSourceLocked(_ id: String) throws -> Object? {
        guard try tombstoneLocked(id) == nil, let metadata = try sourceMetadataLocked(id),
              !removed(metadata.value), metadata.value["status"] as? String != "hidden" else { return nil }
        return try materializedSourceLocked(metadata)
    }
    private func currentProjectionLocked(_ id: String, source: Object, generation: Int64) throws -> Data? {
        guard let row = try stored("projection",id,cache:true),
              row.generation == generation, row.revision == (try integer(source["rowRevision"])) else { return nil }
        let data = try unseal(row), projection = try json(data)
        guard row.source == id, projection["sourceId"] as? String == id else { throw StoreError.authentication }
        return same(version(source),version(projection)) && projection["indexable"] as? Bool == true ? data : nil
    }
    public func projections() throws -> [Data] {
        try snapshot {
            try requireProjectionReady()
            let generation = try generationLocked()
            return try rows("SELECT id FROM cache.records WHERE kind='projection'").compactMap { item in
                let id = try text(item[0])
                guard let source = try searchableSourceLocked(id) else { return nil }
                return try currentProjectionLocked(id,source:source,generation:generation)
            }
        }
    }
    private var captureStagingRoot: URL { root.appendingPathComponent("CaptureStaging", isDirectory: true) }

    /// A generation-specific, backup-excluded staging path for the foreground audio writer.
    public func recordingStaging() throws -> (directory: URL, generation: Int64) {
        try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            let generation = try generationLocked()
            let directory = captureStagingRoot.appendingPathComponent(String(generation), isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try Self.protect(captureStagingRoot, cache: true, media: true)
            try Self.protect(directory, cache: true, media: true)
            return (directory, generation)
        }
    }

    public struct LocalSourceCursor: Sendable {
        fileprivate let recordedAtMs: Int64
        fileprivate let sourceID: String
        fileprivate let generation: Int64
    }

    public enum LocalSourceScope: String, CaseIterable, Identifiable, Sendable {
        case all, mine, saved
        public var id: Self { self }
    }

    /// A page of current owner-local Sources, including originals awaiting analysis.
    public func localSourceWindow(after cursor: LocalSourceCursor? = nil, scope: LocalSourceScope = .all) throws
        -> (ids: [String], generation: Int64, next: LocalSourceCursor?) {
        try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            let generation = try generationLocked()
            if let cursor { try checkGeneration(cursor.generation) }
            let current: [(id: String, time: Int64)] = try rows("SELECT id FROM records WHERE kind='source'").compactMap { item in
                let id = try text(item[0])
                guard try tombstoneLocked(id) == nil, let source = try sourceMetadataLocked(id),
                      source.row.generation == generation, source.value["isSample"] as? Bool == false,
                      source.value["origin"] as? String != "shared",
                      ["active", "origin_missing"].contains(source.value["status"] as? String ?? "") else { return nil }
                let time = try integer(source.value["recordedAtMs"], zero: true)
                if let cursor, time > cursor.recordedAtMs || (time == cursor.recordedAtMs && id <= cursor.sourceID) {
                    return nil
                }
                if scope != .all {
                    let isReading: Bool
                    if source.value["kind"] as? String == "web" {
                        isReading = true
                    } else {
                        let record = try materializedSourceLocked(source)
                        isReading = (record["content"] as? Object)?["purpose"] as? String == "reference"
                    }
                    guard (scope == .saved) == isReading else { return nil }
                }
                return (id, time)
            }
            let ordered = current.sorted { left, right in
                if left.time == right.time { return left.id < right.id }
                return left.time > right.time
            }
            let page = ordered.prefix(128)
            let next = ordered.count > page.count ? page.last.map {
                LocalSourceCursor(recordedAtMs: $0.time, sourceID: $0.id, generation: generation)
            } : nil
            return (page.map(\.id), generation, next)
        }
    }

    /// Evaluate a selected local excerpt's share approval against one current Store snapshot.
    public func withLocalShareSource<T>(sourceID: String, generation: Int64, expectedVersion: Data,
                                        _ evaluate: (Data) throws -> T) throws -> T {
        try opaque(sourceID)
        let expected = try json(expectedVersion)
        return try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let source = try searchableSourceLocked(sourceID),
                  ["active", "origin_missing"].contains(source["status"] as? String ?? ""),
                  source["isSample"] as? Bool == false, source["origin"] as? String != "shared",
                  same(version(source), expected) else { throw StoreError.conflict }
            return try evaluate(bytes(source))
        }
    }

    /// Reveal a selected personal original only while its library row is current.
    public func localLibraryOriginal(sourceID: String, generation: Int64, expectedVersion: Data,
                                     maximumBytes: Int = 64 * 1_024 * 1_024) throws -> Data {
        try opaque(sourceID)
        guard maximumBytes > 0 && maximumBytes <= StorePayloadLimit.standard.bytes else { throw StoreError.invalidInput }
        let expected = try json(expectedVersion)
        return try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard try tombstoneLocked(sourceID) == nil, let metadata = try sourceMetadataLocked(sourceID),
                  metadata.row.generation == generation, metadata.value["status"] as? String == "active",
                  metadata.value["isSample"] as? Bool == false, metadata.value["origin"] as? String != "shared",
                  same(version(metadata.value), expected) else { throw StoreError.conflict }
            guard let original = metadata.value["original"] as? Object,
                  let count = original["bytes"] as? Int, count > 0, count <= maximumBytes else {
                throw StoreError.missingOriginal
            }
            return try originalLocked(sourceID, source: metadata.value, generation: generation, boundedBytes: count)
        }
    }

    /// Persist the explicit selection and its exact revision. The body remains in the Source.
    public func recordLocalPreparation(sourceID: String, generation: Int64, expectedVersion: Data) throws {
        try opaque(sourceID)
        let expected = try json(expectedVersion)
        try write(reserving: 1) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let source = try searchableSourceLocked(sourceID),
                  source["status"] as? String == "active",
                  same(version(source), expected) else { throw StoreError.conflict }
            let revision = try integer(expected["rowRevision"])
            try put("local_preparation", sourceID, source: sourceID, revision: revision, payload: bytes(expected))
        }
    }

    public func localPreparationSources() throws -> [Data] {
        try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            let generation = try generationLocked()
            return try rows("SELECT id FROM records WHERE kind='local_preparation' ORDER BY id").compactMap { item in
                let id = try text(item[0])
                guard let saved = try stored("local_preparation", id) else { return nil }
                guard saved.source == id, saved.generation == generation else { throw StoreError.authentication }
                let expected = try json(unseal(saved))
                guard saved.revision == (try integer(expected["rowRevision"])) else { throw StoreError.authentication }
                guard let source = try searchableSourceLocked(id), source["status"] as? String == "active",
                      same(version(source), expected) else { return nil }
                return try bytes(source)
            }
        }
    }

    public struct LocalPreparationPlan: Identifiable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let goal: String
        public let createdAtMs: Int64
        public let sourceIDs: [String]
        public let needsReviewCount: Int

        public init(id: String, title: String, goal: String, createdAtMs: Int64, sourceIDs: [String], needsReviewCount: Int) {
            self.id = id
            self.title = title
            self.goal = goal
            self.createdAtMs = createdAtMs
            self.sourceIDs = sourceIDs
            self.needsReviewCount = needsReviewCount
        }
    }

    public struct PreparationSourceSelection: Equatable, Sendable {
        public let sourceID: String
        public let expectedVersion: Data

        public init(sourceID: String, expectedVersion: Data) {
            self.sourceID = sourceID
            self.expectedVersion = expectedVersion
        }
    }

    private static let localPreparationPlanKind = "local_preparation_plan"
    private static let maximumPreparationPlanTitleBytes = 1_024
    private static let maximumPreparationPlanGoalBytes = 4_096
    private static let maximumPreparationPlanSources = 1_024
    private static let localPreparationOrigins: Set<String> = ["own_capture", "attested_own_import", "unknown_import"]

    private struct PreparationSourceVersion: Equatable {
        let rowRevision: Int64
        let contentRevision: Int64
        let sourceEpoch: Int64

        var object: Object {
            ["rowRevision": rowRevision, "contentRevision": contentRevision, "sourceEpoch": sourceEpoch]
        }
    }

    private struct PreparationSourceEntry: Equatable {
        let sourceID: String
        let version: PreparationSourceVersion

        var object: Object {
            ["sourceId": sourceID, "version": version.object]
        }
    }

    private struct StoredPreparationPlan {
        let id: String
        let title: String
        let goal: String
        let createdAtMs: Int64
        let revision: Int64
        let entries: [PreparationSourceEntry]
    }

    private static func planRecordSource(_ planID: String) -> String {
        "local_preparation_plan:" + hash(Data(planID.utf8))
    }

    private static func normalizedPreparationText(_ value: String, required: Bool, maxBytes: Int) throws -> String {
        guard value.utf8.count <= maxBytes,
              !value.unicodeScalars.contains(where: {
                  CharacterSet.controlCharacters.contains($0) && ![9, 10, 13].contains($0.value)
              }) else { throw StoreError.invalidInput }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if required { guard !trimmed.isEmpty else { throw StoreError.invalidInput } }
        return trimmed
    }

    private static func preparationVersion(from object: Object) throws -> PreparationSourceVersion {
        guard object.count == 3 else { throw StoreError.invalidInput }
        return PreparationSourceVersion(
            rowRevision: try integer(object["rowRevision"]),
            contentRevision: try integer(object["contentRevision"]),
            sourceEpoch: try integer(object["sourceEpoch"])
        )
    }

    private static func sourceVersion(of metadata: Object) -> PreparationSourceVersion? {
        guard let rowRevision = try? integer(metadata["rowRevision"]),
              let contentRevision = try? integer(metadata["contentRevision"]),
              let sourceEpoch = try? integer(metadata["sourceEpoch"]) else {
            return nil
        }
        return PreparationSourceVersion(
            rowRevision: rowRevision,
            contentRevision: contentRevision,
            sourceEpoch: sourceEpoch
        )
    }

    private static func validatedPreparationSelections(_ sources: [PreparationSourceSelection]) throws -> [PreparationSourceEntry] {
        guard sources.count <= maximumPreparationPlanSources else { throw StoreError.invalidInput }
        var entries: [PreparationSourceEntry] = []
        var seen: [String: PreparationSourceVersion] = [:]
        for selection in sources {
            try opaque(selection.sourceID)
            guard selection.expectedVersion.count <= 4_096 else { throw StoreError.invalidInput }
            let expected = try preparationVersion(from: json(selection.expectedVersion))
            if let existing = seen[selection.sourceID] {
                guard existing == expected else { throw StoreError.conflict }
                continue
            }
            seen[selection.sourceID] = expected
            entries.append(PreparationSourceEntry(sourceID: selection.sourceID, version: expected))
        }
        return entries
    }

    private func isCurrentLocalPreparationSourceLocked(_ sourceID: String, expectedVersion: PreparationSourceVersion,
                                                       generation: Int64) throws -> Bool {
        guard try tombstoneLocked(sourceID) == nil,
              let metadata = try sourceMetadataLocked(sourceID),
              metadata.row.generation == generation,
              metadata.value["status"] as? String == "active",
              let sample = metadata.value["isSample"] as? NSNumber,
              CFGetTypeID(sample) == CFBooleanGetTypeID(), !sample.boolValue,
              let origin = metadata.value["origin"] as? String,
              Self.localPreparationOrigins.contains(origin),
              Self.sourceVersion(of: metadata.value) == expectedVersion else {
            return false
        }
        return true
    }

    private func localPreparationPlanRecordLocked(_ planID: String, generation: Int64) throws -> StoredPreparationPlan? {
        guard let saved = try stored(Self.localPreparationPlanKind, planID) else { return nil }
        guard saved.source == Self.planRecordSource(planID), saved.generation == generation else {
            throw StoreError.authentication
        }
        let payload: Object
        do { payload = try json(unseal(saved)) }
        catch let error as StoreError { throw error }
        catch { throw StoreError.authentication }
        do {
            guard try integer(payload["schemaVersion"]) == 1,
                  payload["ownerId"] as? String == ownerID,
                  payload["id"] as? String == planID,
                  try integer(payload["revision"]) == saved.revision,
                  let rawTitle = payload["title"] as? String,
                  let rawGoal = payload["goal"] as? String,
                  let rawSources = payload["sources"] as? [Object],
                  rawSources.count <= Self.maximumPreparationPlanSources else {
                throw StoreError.authentication
            }
            let title = try Self.normalizedPreparationText(rawTitle, required: true, maxBytes: Self.maximumPreparationPlanTitleBytes)
            let goal = try Self.normalizedPreparationText(rawGoal, required: false, maxBytes: Self.maximumPreparationPlanGoalBytes)
            guard title == rawTitle, goal == rawGoal else { throw StoreError.authentication }
            let createdAtMs = try integer(payload["createdAtMs"], zero: true)
            var entries: [PreparationSourceEntry] = []
            var seen: Set<String> = []
            for item in rawSources {
                guard item.count == 2,
                      let sourceID = item["sourceId"] as? String,
                      let versionObject = item["version"] as? Object else {
                    throw StoreError.authentication
                }
                try opaque(sourceID)
                guard seen.insert(sourceID).inserted else { throw StoreError.authentication }
                let version = try Self.preparationVersion(from: versionObject)
                entries.append(PreparationSourceEntry(sourceID: sourceID, version: version))
            }
            return StoredPreparationPlan(id: planID, title: title, goal: goal, createdAtMs: createdAtMs,
                                         revision: saved.revision, entries: entries)
        } catch StoreError.invalidInput {
            throw StoreError.authentication
        }
    }

    private func saveLocalPreparationPlanLocked(_ plan: StoredPreparationPlan) throws {
        let payload: Object = [
            "schemaVersion": 1,
            "ownerId": ownerID,
            "id": plan.id,
            "title": plan.title,
            "goal": plan.goal,
            "createdAtMs": plan.createdAtMs,
            "revision": plan.revision,
            "sources": plan.entries.map(\.object),
        ]
        try put(Self.localPreparationPlanKind, plan.id, source: Self.planRecordSource(plan.id),
                revision: plan.revision, payload: bytes(payload))
    }

    /// Return durable owner-local preparation plans ordered by ascending `createdAtMs` (`id` tie-breaker).
    /// Only current active, owner-local, non-sample exact-version metadata IDs are returned; others count toward `needsReviewCount`.
    public func localPreparationPlans() throws -> [LocalPreparationPlan] {
        try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            let generation = try generationLocked()
            let plans: [LocalPreparationPlan] = try rows(
                "SELECT id FROM records WHERE kind=? ORDER BY id",
                [Self.localPreparationPlanKind]
            ).compactMap { item in
                let id: String
                do {
                    id = try text(item[0])
                    try opaque(id)
                } catch {
                    throw StoreError.authentication
                }
                guard let record = try localPreparationPlanRecordLocked(id, generation: generation) else { return nil }
                var sourceIDs: [String] = []
                var needsReviewCount = 0
                for entry in record.entries {
                    if try isCurrentLocalPreparationSourceLocked(entry.sourceID, expectedVersion: entry.version, generation: generation) {
                        sourceIDs.append(entry.sourceID)
                    } else {
                        needsReviewCount += 1
                    }
                }
                return LocalPreparationPlan(
                    id: record.id,
                    title: record.title,
                    goal: record.goal,
                    createdAtMs: record.createdAtMs,
                    sourceIDs: sourceIDs,
                    needsReviewCount: needsReviewCount
                )
            }
            return plans.sorted { left, right in
                if left.createdAtMs == right.createdAtMs { return left.id < right.id }
                return left.createdAtMs < right.createdAtMs
            }
        }
    }

    /// Atomically create a named owner-local preparation plan restricted to validated active exact versions.
    /// Supports empty plans and idempotent retry with identical arguments.
    public func createLocalPreparationPlan(id: String, title: String, goal: String, createdAtMs: Int64,
                                           sources: [PreparationSourceSelection], generation: Int64) throws {
        try opaque(id)
        let normalizedTitle = try Self.normalizedPreparationText(title, required: true, maxBytes: Self.maximumPreparationPlanTitleBytes)
        let normalizedGoal = try Self.normalizedPreparationText(goal, required: false, maxBytes: Self.maximumPreparationPlanGoalBytes)
        guard createdAtMs >= 0 && createdAtMs <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
        let entries = try Self.validatedPreparationSelections(sources)
        try write(reserving: 1) {
            try requireProjectionReady()
            try checkGeneration(generation)
            if let existing = try localPreparationPlanRecordLocked(id, generation: generation) {
                guard existing.revision == 1,
                      existing.title == normalizedTitle,
                      existing.goal == normalizedGoal,
                      existing.createdAtMs == createdAtMs,
                      existing.entries == entries else {
                    throw StoreError.conflict
                }
                return
            }
            for entry in entries {
                guard try isCurrentLocalPreparationSourceLocked(entry.sourceID, expectedVersion: entry.version, generation: generation) else {
                    throw StoreError.conflict
                }
            }
            try saveLocalPreparationPlanLocked(StoredPreparationPlan(
                id: id,
                title: normalizedTitle,
                goal: normalizedGoal,
                createdAtMs: createdAtMs,
                revision: 1,
                entries: entries
            ))
        }
    }

    /// Atomically validate and merge source selections into an existing preparation plan without duplicates or lost concurrent adds.
    public func addLocalPreparationSources(_ sources: [PreparationSourceSelection], to planID: String, generation: Int64) throws {
        try opaque(planID)
        let entries = try Self.validatedPreparationSelections(sources)
        try write(reserving: 1) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let existing = try localPreparationPlanRecordLocked(planID, generation: generation) else {
                throw StoreError.conflict
            }
            for entry in entries {
                guard try isCurrentLocalPreparationSourceLocked(entry.sourceID, expectedVersion: entry.version, generation: generation) else {
                    throw StoreError.conflict
                }
            }
            var merged = existing.entries
            var indexByID: [String: Int] = [:]
            for (index, item) in merged.enumerated() {
                indexByID[item.sourceID] = index
            }
            var changed = false
            for entry in entries {
                if let index = indexByID[entry.sourceID] {
                    if merged[index].version != entry.version {
                        merged[index] = entry
                        changed = true
                    }
                } else {
                    indexByID[entry.sourceID] = merged.count
                    merged.append(entry)
                    changed = true
                }
            }
            guard merged.count <= Self.maximumPreparationPlanSources else { throw StoreError.invalidInput }
            guard changed else { return }
            let nextRevision = existing.revision + 1
            guard nextRevision <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
            try saveLocalPreparationPlanLocked(StoredPreparationPlan(
                id: existing.id,
                title: existing.title,
                goal: existing.goal,
                createdAtMs: existing.createdAtMs,
                revision: nextRevision,
                entries: merged
            ))
        }
    }

    /// Update an existing owner-local preparation plan's title and goal without touching its sources or any other plan/Source.
    public func updateLocalPreparationPlan(id: String, title: String, goal: String, generation: Int64) throws {
        try opaque(id)
        let normalizedTitle = try Self.normalizedPreparationText(title, required: true, maxBytes: Self.maximumPreparationPlanTitleBytes)
        let normalizedGoal = try Self.normalizedPreparationText(goal, required: false, maxBytes: Self.maximumPreparationPlanGoalBytes)
        try write(reserving: 1) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let existing = try localPreparationPlanRecordLocked(id, generation: generation) else {
                throw StoreError.conflict
            }
            guard existing.title != normalizedTitle || existing.goal != normalizedGoal else { return }
            let nextRevision = existing.revision + 1
            guard nextRevision <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
            try saveLocalPreparationPlanLocked(StoredPreparationPlan(
                id: existing.id,
                title: normalizedTitle,
                goal: normalizedGoal,
                createdAtMs: existing.createdAtMs,
                revision: nextRevision,
                entries: existing.entries
            ))
        }
    }

    /// Remove a source reference from one preparation plan without modifying the underlying Source or any other plan.
    public func removeLocalPreparationSource(_ sourceID: String, from planID: String, generation: Int64) throws {
        try opaque(sourceID)
        try opaque(planID)
        try write(reserving: 1) {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let existing = try localPreparationPlanRecordLocked(planID, generation: generation) else {
                throw StoreError.conflict
            }
            let remaining = existing.entries.filter { $0.sourceID != sourceID }
            guard remaining.count != existing.entries.count else { return }
            let nextRevision = existing.revision + 1
            guard nextRevision <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
            try saveLocalPreparationPlanLocked(StoredPreparationPlan(
                id: existing.id,
                title: existing.title,
                goal: existing.goal,
                createdAtMs: existing.createdAtMs,
                revision: nextRevision,
                entries: remaining
            ))
        }
    }

    /// Delete one owner-local preparation plan without affecting any Source, original media, or other plan.
    public func deleteLocalPreparationPlan(id: String, generation: Int64) throws {
        try opaque(id)
        try write {
            try requireProjectionReady()
            try checkGeneration(generation)
            guard let existing = try localPreparationPlanRecordLocked(id, generation: generation) else { return }
            try sql(
                "DELETE FROM records WHERE kind=? AND id=? AND source=? AND revision=? AND generation=?",
                [Self.localPreparationPlanKind, existing.id, Self.planRecordSource(existing.id), existing.revision, generation]
            )
        }
    }

    func withSearchSnapshot<T>(scope: [String], _ evaluate: ([Object], [Object], Int64) throws -> T) throws -> T {
        try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            let generation = try generationLocked()
            var sources: [Object] = [], indexed: [Object] = []
            for id in scope {
                guard let source = try searchableSourceLocked(id) else { continue }
                sources.append(source)
                if try currentProjectionLocked(id,source:source,generation:generation) != nil { indexed.append(source) }
            }
            // Keep the Store writer lock through FTS and final Core validation.
            return try evaluate(sources,indexed,generation)
        }
    }

    /// Verify an original text selection while the Store holds its current snapshot.
    public func resolveTextOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                    processOriginal: (Data, Data) throws -> Data) throws -> Data {
        try withoutActuallyEscaping(processOriginal) { processOriginal in
            try resolveOriginal(access: access, card: card, processCore: processCore, mode: .text(processOriginal)).response
        }
    }

    /// Return an authenticated JPEG and its oriented bounds from one current snapshot.
    public func resolvePhotoOriginal(access: Data, card: Data, processCore: (Data) throws -> Data) throws -> PhotoOriginalResolution {
        try resolveOriginal(access: access, card: card, processCore: processCore, mode: .photo)
    }

    public func resolveAudioOriginal(access: Data, card: Data, processCore: (Data) throws -> Data) throws -> MediaOriginalResolution {
        try resolveOriginal(access: access, card: card, processCore: processCore, mode: .audio)
    }

    /// A Core inference projection of one selected Source, after authenticating its original.
    public func questionSource(access: Data, card: Data, processCore: (Data) throws -> Data,
                               processOriginal: (Data, Data) throws -> Data) throws -> Data? {
        try withCurrentOriginal(access: access, card: card, processCore: processCore, unavailable: { _ in nil }) { selected in
            let source = selected.source
            guard source["status"] as? String == "active", source["isSample"] as? Bool == false,
                  source["origin"] as? String != "shared", source["content"] is Object,
                  (source["original"] as? Object)?["availability"] as? String == "local" else { return nil }
            let raw = try originalLocked(selected.sourceID, source: source, generation: selected.generation)
            switch selected.decision {
            case "verification_required":
                guard (source["content"] as? Object)?["anchor"] is Object,
                      let result = try json(processOriginal(selected.request, raw))["result"] as? Object,
                      result["status"] as? String == "local" else { return nil }
            case "photo_original_required":
                guard try photoTarget(raw, pixelRange: selected.result["pixelRange"]) != nil else { return nil }
            case "audio_original_required":
                guard try audioTarget(raw, endMs: selected.result["endMs"]) != nil else { return nil }
            default: return nil
            }
            let response = try processCore(bytes(["schemaVersion": 1, "operation": "source_inference_snapshot",
                                                   "ownerId": ownerID, "sources": [source]]))
            let envelope = try json(response)
            guard envelope["ok"] as? Bool == true, let result = envelope["result"] as? Object,
                  let records = result["records"] as? [Object], records.count == 1,
                  let versions = result["sourceVersions"] as? [Object], versions.count == 1,
                  (records[0]["original"] as? Object)?["id"] as? String == selected.sourceID,
                  versions[0]["sourceId"] as? String == selected.sourceID else { return nil }
            return response
        }
    }

    public func questionSourcesCurrent(generation: Int64, versions: Data) throws -> Bool {
        guard let expected = try JSONSerialization.jsonObject(with: versions) as? [Object], expected.count <= 128 else {
            throw StoreError.invalidInput
        }
        return try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            guard generation == (try generationLocked()) else { return false }
            return try expected.allSatisfy { version in
                let id = try text(version["sourceId"])
                guard try tombstoneLocked(id) == nil, let source = try searchableSourceLocked(id),
                      source["status"] as? String == "active", source["isSample"] as? Bool == false,
                      source["origin"] as? String != "shared",
                      (source["original"] as? Object)?["availability"] as? String == "local" else { return false }
                return try integer(source["rowRevision"]) == integer(version["rowRevision"]) &&
                    integer(source["contentRevision"]) == integer(version["contentRevision"]) &&
                    integer(source["sourceEpoch"]) == integer(version["accessEpoch"])
            }
        }
    }

    public func resolveVideoOriginal(access: Data, card: Data,
                                     processCore: @Sendable (Data) throws -> Data) async throws -> MediaOriginalResolution {
        try await resolveVideoOriginal(access: access, card: card, processCore: processCore, verify: videoTarget)
    }

    func resolveVideoOriginal(access: Data, card: Data, processCore: @Sendable (Data) throws -> Data,
                              verify: @Sendable (Data, UInt32) async throws -> VideoOriginalTarget?) async throws -> MediaOriginalResolution {
        try Task.checkCancellation()
        let selected = try resolveOriginal(access: access, card: card, processCore: processCore, mode: .video)
        try Task.checkCancellation()
        guard let raw = selected.original else { return selected }
        guard let result = try json(selected.response)["result"] as? Object,
              let atMs = UInt32(exactly: try integer(result["atMs"], zero: true)) else { throw StoreError.invalidInput }

        // Decoding can suspend. Check current authority again in a fresh Store snapshot before returning bytes.
        let target = try await verify(raw, atMs)
        try Task.checkCancellation()
        let current = try resolveOriginal(access: access, card: card, processCore: processCore, mode: .video)
        let opened: MediaOriginalResolution
        if let currentBytes = current.original {
            guard currentBytes == raw else { throw StoreError.authentication }
            if let target {
                let response = try bytes(["schemaVersion": 1, "ok": true, "result": ["status": "local", "target": target.response]])
                opened = MediaOriginalResolution(response: response, original: raw)
            } else {
                opened = try originalStatus("unverified_anchor")
            }
        } else {
            opened = current
        }
        try Task.checkCancellation()
        return opened
    }

    private enum OriginalMode {
        case text((Data, Data) throws -> Data)
        case photo
        case audio
        case video
    }

    func originalStatus(_ value: String) throws -> MediaOriginalResolution {
        MediaOriginalResolution(response: try bytes(["schemaVersion": 1, "ok": true, "result": ["status": value]]), original: nil)
    }

    /// The Store snapshot and Core preflight shared by every original opener.
    struct CurrentOriginal {
        let sourceID: String
        let request: Data
        let preflight: Data
        let source: Object
        let result: Object
        let decision: String
        let generation: Int64
    }

    /// Runs `choose` inside one Store snapshot after the owner, tombstone, generation and Core
    /// preflight checks. Every withheld status is passed to `unavailable` as an exact response.
    func withCurrentOriginal<T>(access: Data, card: Data, processCore: (Data) throws -> Data,
                                unavailable: (Data) throws -> T, choose: (CurrentOriginal) throws -> T) throws -> T {
        guard access.count <= 65_536, card.count <= 4 * 1024 * 1024 else { throw StoreError.invalidInput }
        let access = try json(access), card = try json(card)
        let owner = try text(access["ownerId"]), expected = try integer(access["generation"])
        let sourceID = try text(card["sourceId"])
        try opaque(owner); try opaque(sourceID)
        guard owner == ownerID else { return try unavailable(originalStatus("denied").response) }
        return try snapshot(checkingActiveKey: true) {
            try requireProjectionReady()
            guard try tombstoneLocked(sourceID) == nil else { return try unavailable(originalStatus("denied").response) }
            let current = try generationLocked()
            guard current == expected else { return try unavailable(originalStatus("stale").response) }
            guard let source = try searchableSourceLocked(sourceID) else { return try unavailable(originalStatus("denied").response) }
            let request = try bytes(["schemaVersion": 1, "operation": "source_original_resolve", "ownerId": owner,
                                     "expectedGeneration": expected, "currentGeneration": current, "source": source, "card": card])
            let preflight = try processCore(request), envelope = try json(preflight)
            guard envelope["ok"] as? Bool == true else { return try unavailable(preflight) }
            guard let result = envelope["result"] as? Object, let decision = result["status"] as? String else {
                throw StoreError.invalidInput
            }
            switch decision {
            case "denied", "stale", "other_device", "missing", "unverified_anchor":
                return try unavailable(preflight)
            default:
                return try choose(CurrentOriginal(sourceID: sourceID, request: request, preflight: preflight, source: source,
                                                  result: result, decision: decision, generation: current))
            }
        }
    }

    private func resolveOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                 mode: OriginalMode) throws -> MediaOriginalResolution {
        try withCurrentOriginal(access: access, card: card, processCore: processCore,
                                unavailable: { MediaOriginalResolution(response: $0, original: nil) }) { selected in
            let sourceID = selected.sourceID, source = selected.source, request = selected.request
            let preflight = selected.preflight, result = selected.result, current = selected.generation
            switch (selected.decision, mode) {
            case ("verification_required", .text(let processOriginal)):
                guard let content = source["content"] as? Object, let anchor = content["anchor"] as? Object,
                      anchor["kind"] as? String == "text" else { return try originalStatus("unverified_anchor") }
                let raw = try originalLocked(sourceID, source: source, generation: current)
                return MediaOriginalResolution(response: try processOriginal(request, raw), original: nil)
            case ("photo_original_required", .photo):
                let raw = try originalLocked(sourceID, source: source, generation: current)
                guard let target = try photoTarget(raw, pixelRange: result["pixelRange"]) else { return try originalStatus("unverified_anchor") }
                let response = try bytes(["schemaVersion": 1, "ok": true, "result": ["status": "local", "target": target]])
                return MediaOriginalResolution(response: response, original: raw)
            case ("audio_original_required", .audio):
                guard let original = source["original"] as? Object, let count = original["bytes"] as? Int,
                      (46...(16 * 1_024 * 1_024)).contains(count) else { return try originalStatus("unverified_anchor") }
                let raw = try originalLocked(sourceID, source: source, generation: current, boundedBytes: count)
                guard let target = try audioTarget(raw, endMs: result["endMs"]) else { return try originalStatus("unverified_anchor") }
                let response = try bytes(["schemaVersion": 1, "ok": true, "result": ["status": "local", "target": target]])
                return MediaOriginalResolution(response: response, original: raw)
            case ("video_original_required", .video):
                guard let original = source["original"] as? Object, let count = original["bytes"] as? Int,
                      (16...maxVideoOriginalBytes).contains(count) else { return try originalStatus("unverified_anchor") }
                let raw = try originalLocked(sourceID, source: source, generation: current, boundedBytes: count)
                return MediaOriginalResolution(response: preflight, original: raw)
            default:
                return try originalStatus("unverified_anchor")
            }
        }
    }
    /// Durable generation barrier first, then per-Source cleanup, checkpoint,
    /// VACUUM, close and owned cache/sidecar cleanup. Any failure leaves the
    /// erase marker set so restart cannot open user reads or accept old work.
    public func deleteAll() throws -> Int64 {
        mutex.lock(); defer { mutex.unlock() }; ready = false
        try write(allowDeleting:true) {
            try setMeta("recoveryAttempt","")
            if try meta("deleting") != "1" { let next = try generationLocked() + 1; guard next <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }; try setMeta("generation",String(next)); try setMeta("deleting","1"); try setMeta("ready","0") }
        }
        return try finishErase()
    }
    private func finishErase() throws -> Int64 {
        let generation = try generationLocked()
        guard let lease else { throw StoreError.closed }; try lease.exclusive()
        defer { try? lease.shared() }
        let ids = try rows("""
            SELECT DISTINCT source FROM records WHERE kind<>'sentinel' AND kind NOT IN \(Self.internalGroupingKinds)
            """).map { $0[0] as! String }
        for id in ids {
            try write(reserving:1,allowDeleting:true) {
                if try tombstoneLocked(id) == nil {
                    // Erase has already advanced the generation. Authenticate
                    // the old Source metadata without reading optional layers.
                    let source = try sourceMetadataLocked(id)?.value
                    let rowRevision = try integer(source?["rowRevision"] ?? 0,zero:true) + 1
                    let epoch = try integer(source?["sourceEpoch"] ?? 0,zero:true) + 1
                    guard rowRevision <= 9_007_199_254_740_991, epoch <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
                    try put("tombstone",id,source:id,revision:rowRevision,payload:bytes(["sourceId":id,"rowRevision":rowRevision,"contentRevision":source?["contentRevision"] ?? 1,"sourceEpoch":epoch,"serverSequence":NSNull()]))
                }
                try purgeLocked(id); try sql("DELETE FROM records WHERE source=? AND kind NOT IN ('tombstone','sentinel')",[id])
            }
        }
        try write(allowDeleting:true) {
            for url in try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil) { try FileManager.default.removeItem(at:url) }
            if FileManager.default.fileExists(atPath: captureStagingRoot.path) {
                try FileManager.default.removeItem(at: captureStagingRoot)
            }
            try sql("DELETE FROM cache.records"); try sql("DELETE FROM records WHERE kind NOT IN ('sentinel','tombstone')")
        }
        for schema in ["main","cache"] {
            let result = try rows("PRAGMA \(schema).wal_checkpoint(TRUNCATE)")
            guard result.first?.first as? Int64 == 0 else { throw StoreError.incompletePurge }
            try sql("VACUUM \(schema)")
        }
        guard let connection = db else { throw StoreError.closed }
        let closeResult = sqlite3_close(connection); guard closeResult == SQLITE_OK else { throw StoreError.sqlite(closeResult) }; db = nil
        for name in ["main.sqlite-wal","main.sqlite-shm","cache.sqlite-wal","cache.sqlite-shm"] {
            let sidecar = root.appendingPathComponent(name)
            if FileManager.default.fileExists(atPath:sidecar.path) { try FileManager.default.removeItem(at:sidecar) }
            guard !FileManager.default.fileExists(atPath:sidecar.path) else { throw StoreError.incompletePurge }
        }
        let cache = root.appendingPathComponent("cache.sqlite"); if FileManager.default.fileExists(atPath:cache.path) { try FileManager.default.removeItem(at:cache) }
        guard FileManager.default.fileExists(atPath:root.appendingPathComponent("main.sqlite").path),
              sqlite3_open_v2(root.appendingPathComponent("main.sqlite").path,&db,SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,nil) == SQLITE_OK else { throw StoreError.incompletePurge }
        sqlite3_busy_timeout(db,5000)
        try sql("PRAGMA journal_mode=WAL"); try sql("PRAGMA secure_delete=ON"); try sql("PRAGMA synchronous=FULL"); try sql("PRAGMA temp_store=MEMORY")
        try prepareCache()
        try write(allowDeleting:true) {
            try protectReopenedDatabases()
            try setMeta("deleting","0"); try setMeta("ready","0")
        }
        return generation
    }
}

public typealias PreparationSourceSelection = ProtectedStore.PreparationSourceSelection
