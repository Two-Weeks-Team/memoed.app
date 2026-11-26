import XCTest
import Foundation
import CryptoKit
import CSQLite
import ImageIO
import UniformTypeIdentifiers
@testable import MemoedStore

// Synthetic key isolation for SQLite/CryptoKit tests. It does not establish
// Keychain accessibility, backup recovery or physical-device protection.
final class FixtureKeys: StoreKeyProvider, @unchecked Sendable {
    private var keys: [Int: SymmetricKey] = [:]
    private let lock = NSLock()
    func key(version: Int, create: Bool) throws -> SymmetricKey {
        lock.lock(); defer { lock.unlock() }
        if let k = keys[version] { return k }
        guard create else { throw StoreError.keyUnavailable }
        let k = SymmetricKey(size: .bits256); keys[version] = k; return k
    }
}
final class InitializingKeys: StoreKeyProvider, @unchecked Sendable {
    let entered = DispatchSemaphore(value:0), release = DispatchSemaphore(value:0)
    private let lock = NSLock()
    private var value: SymmetricKey?
    private(set) var earlyReads = 0
    func key(version: Int,create: Bool) throws -> SymmetricKey {
        lock.lock()
        if let value { lock.unlock(); return value }
        if !create { earlyReads += 1;lock.unlock();throw StoreError.keyUnavailable }
        lock.unlock();entered.signal();_ = release.wait(timeout:.now()+4)
        lock.lock();defer { lock.unlock() };let key = SymmetricKey(size:.bits256);value=key;return key
    }
}
final class InitializationResults: @unchecked Sendable {
    let lock = NSLock()
    var errors: [String] = []
    var identities: [String] = []
    func record(_ operation: () throws -> String) { do { let id = try operation();lock.lock();identities.append(id);lock.unlock() } catch { lock.lock();errors.append(String(describing:error));lock.unlock() } }
}
final class RecoveryTests: XCTestCase {
    func testAuthorityTypesRejectBeforeDurableMutation() throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenario = (vectors["scenarios"] as! [Object])[0]
        for (field,value) in [("schemaVersion",true as Any),("policyVersion",true as Any),("confirmed",1 as Any)] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-authority-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at:root) }
            let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys())
            defer { try? store.close() }
            var valid: Object = ["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":2,"tombstones":[]]
            try store.recover(authority:bytes(valid))
            for step in scenario["steps"] as! [Object] {
                let effect = (step["prepared"] as! Object)["effect"] as! Object
                _ = try store.execute(effect:bytes(effect),sourceID:"source-synthetic",generation:1,originalBytes:Data((vectors["originalText"] as! String).utf8))
            }
            func durableSnapshot() throws -> Data {
                var result: Object = [:]
                for (name,query) in [
                    ("meta","SELECT k,v FROM meta ORDER BY k"),
                    ("records","SELECT kind,id,source,revision,generation,key_version,hex(payload) FROM records ORDER BY kind,id"),
                    ("cache","SELECT kind,id,source,revision,generation,key_version,hex(payload) FROM cache.records ORDER BY kind,id"),
                    ("nonces","SELECT version,hex(nonce) FROM nonces ORDER BY version,nonce")
                ] { result[name] = try store.rows(query) }
                result["media"] = try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil).sorted { $0.lastPathComponent < $1.lastPathComponent }.map { ["name":$0.lastPathComponent,"hash":MemoedStore.hash(try Data(contentsOf:$0))] }
                return try bytes(result)
            }
            let before = try durableSnapshot()
            var invalid = valid;invalid["sequence"] = 100;invalid["tombstones"] = [["sourceId":"source-synthetic","sourceEpoch":999,"rowRevision":1]];invalid[field] = value
            XCTAssertThrowsError(try store.recover(authority:bytes(invalid)),field)
            XCTAssertEqual(try durableSnapshot(),before,field + " mutated durable state")
            XCTAssertEqual(try? store.original(sourceID:"source-synthetic"),Data((vectors["originalText"] as! String).utf8),field)
            valid["sequence"] = 3
            XCTAssertNoThrow(try store.recover(authority:bytes(valid)),field + " poisoned watermark")
            valid["sequence"] = 4;valid["tombstones"] = [["sourceId":"source-unknown","sourceEpoch":1]]
            XCTAssertNoThrow(try store.recover(authority:bytes(valid)),"omission default")
            if let marker = try store.tombstone("source-unknown") { XCTAssertEqual(try integer(json(marker)["rowRevision"]),1) }
            else { XCTFail("missing omission control tombstone") }
        }
    }
    func testConcurrentFirstOpenCannotObserveHalfInitializedKeyAndSentinel() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-first-open-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = InitializingKeys(), results = InitializationResults(), group = DispatchGroup(), secondFinished = DispatchSemaphore(value:0)
        group.enter();DispatchQueue.global().async {
            results.record { let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? store.close() };return try store.meta("storeID")! };group.leave()
        }
        XCTAssertEqual(keys.entered.wait(timeout:.now()+2),.success)
        XCTAssertEqual(try committedMainTables(root), [], "schema visible before the first key and sentinel committed")
        group.enter();DispatchQueue.global().async {
            results.record { let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? store.close() };return try store.meta("storeID")! };secondFinished.signal();group.leave()
        }
        _ = secondFinished.wait(timeout:.now()+1);keys.release.signal()
        XCTAssertEqual(group.wait(timeout:.now()+8),.success)
        XCTAssertEqual(results.errors,[]);XCTAssertEqual(results.identities.count,2);XCTAssertEqual(Set(results.identities).count,1)
        XCTAssertEqual(keys.earlyReads,0)
    }
    private func committedMainTables(_ root: URL) throws -> [String] {
        var db: OpaquePointer?
        defer { if let db { sqlite3_close(db) } }
        let path = root.appendingPathComponent("main.sqlite").path
        let opened = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil)
        guard opened == SQLITE_OK else { throw StoreError.sqlite(opened) }
        var statement: OpaquePointer?
        let prepared = sqlite3_prepare_v2(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", -1, &statement, nil)
        defer { if let statement { sqlite3_finalize(statement) } }
        guard prepared == SQLITE_OK else { throw StoreError.sqlite(prepared) }
        var tables: [String] = []
        var step = sqlite3_step(statement)
        while step == SQLITE_ROW {
            tables.append(String(cString: sqlite3_column_text(statement, 0)))
            step = sqlite3_step(statement)
        }
        guard step == SQLITE_DONE else { throw StoreError.sqlite(step) }
        return tables
    }
    func testWipeClearsUnreturnedOriginalAndCopiesSharingIt() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-wipe-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys())
        defer { try? store.close() }
        let body = Data((0..<4096).map { UInt8(truncatingIfNeeded:$0 | 1) })
        try store.putOriginal(sourceID:"source-wipe",handle:"original-wipe",bytes:body)
        let opened = try XCTUnwrap(store.stagedOriginal(handle:"original-wipe")), validatorCopy = opened
        XCTAssertEqual(validatorCopy,body)
        wipe(opened)
        XCTAssertEqual(opened.count,body.count)
        XCTAssertTrue(opened.allSatisfy { $0 == 0 })
        XCTAssertTrue(validatorCopy.allSatisfy { $0 == 0 })
        XCTAssertEqual(try store.stagedOriginal(handle:"original-wipe"),body)
    }
    private func encodedPNG(width: Int, height: Int, gray: Bool, bits: Int, interlaced: Bool) throws -> Data {
        let channels = gray ? 1 : 4, bytesPerRow = width * channels * bits / 8
        let pixels = Data((0..<(bytesPerRow * height)).map { UInt8(truncatingIfNeeded:($0 * 7919) ^ ($0 >> 5)) })
        let order = bits == 16 ? CGBitmapInfo.byteOrder16Big.rawValue : 0
        let info = gray ? CGBitmapInfo() : CGBitmapInfo(rawValue:CGImageAlphaInfo.premultipliedLast.rawValue | order)
        let image = try XCTUnwrap(CGImage(width:width,height:height,bitsPerComponent:bits,bitsPerPixel:bits * channels,
            bytesPerRow:bytesPerRow,space:gray ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB(),bitmapInfo:info,
            provider:XCTUnwrap(CGDataProvider(data:pixels as CFData)),decode:nil,shouldInterpolate:false,intent:.defaultIntent))
        let output = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(output,UTType.png.identifier as CFString,1,nil))
        CGImageDestinationAddImage(destination,image,[kCGImagePropertyPNGDictionary:[kCGImagePropertyPNGInterlaceType:interlaced ? 1 : 0]] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return output as Data
    }
    func testOriginalPhotoRequiresACompleteWholePNG() throws {
        let png = try encodedPNG(width: 4, height: 3, gray: false, bits: 8, interlaced: false)
        let target = try XCTUnwrap(photoTarget(png, pixelRange: NSNull()))
        XCTAssertEqual(target["kind"] as? String, "photo")
        XCTAssertEqual(target["mimeType"] as? String, "image/png")
        XCTAssertEqual(try bytes(XCTUnwrap(target["pixelRange"])), try bytes(["x": 0, "y": 0, "width": 4, "height": 3]))
        XCTAssertNil(try photoTarget(png.dropLast(), pixelRange: NSNull()))
        XCTAssertNil(try photoTarget(png, pixelRange: ["x": 0, "y": 0, "width": 2, "height": 2]))
    }

    func testOriginalAudioRequiresCanonicalBytesAndItsCompleteDuration() throws {
        func le(_ value: UInt32, count: Int) -> Data {
            Data((0..<count).map { UInt8(truncatingIfNeeded: value >> ($0 * 8)) })
        }
        let pcm = Data(repeating: 0, count: 320)
        let parts = [Data("RIFF".utf8), le(UInt32(36 + pcm.count), count: 4), Data("WAVEfmt ".utf8),
                     le(16, count: 4), le(1, count: 2), le(1, count: 2), le(16_000, count: 4),
                     le(32_000, count: 4), le(2, count: 2), le(16, count: 2), Data("data".utf8),
                     le(UInt32(pcm.count), count: 4), pcm]
        let wav = parts.reduce(into: Data()) { $0.append($1) }
        let target = try XCTUnwrap(audioTarget(wav, endMs: 10))
        XCTAssertEqual(target["kind"] as? String, "audio")
        XCTAssertEqual(target["durationMs"] as? Int, 10)
        XCTAssertEqual(target["sampleCount"] as? Int, 160)
        // Recorder WAV containers may carry non-audio RIFF chunks before fmt/data.
        var metadata = wav
        metadata.insert(contentsOf: Data("JUNK".utf8) + le(4, count: 4) + Data(repeating: 0, count: 4), at: 12)
        metadata.replaceSubrange(4..<8, with: le(UInt32(metadata.count - 8), count: 4))
        XCTAssertEqual(try audioTarget(metadata, endMs: 10)?["durationMs"] as? Int, 10)
        metadata.replaceSubrange(16..<20, with: le(UInt32.max, count: 4))
        XCTAssertNil(try audioTarget(metadata, endMs: 10))
        XCTAssertNil(try audioTarget(wav, endMs: 9))
        XCTAssertNil(try audioTarget(wav, endMs: true))
        XCTAssertNil(try audioTarget(wav + Data([0]), endMs: 10))
        var wrongRate = wav
        wrongRate.replaceSubrange(24..<28, with: le(8_000, count: 4))
        XCTAssertNil(try audioTarget(wrongRate, endMs: 10))
    }

    func testContextPngTargetRequiresTheWholeRasterThatImageIOTolerates() throws {
        let selection: [String: Any] = ["kind":"context_screen","selection":["x":1,"y":2,"width":3,"height":4]]
        for (width,height,gray,bits,interlaced) in [(4,3,false,8,false),(1000,700,false,8,false),(999,701,false,8,true),
                                                   (333,77,true,8,true),(640,480,false,16,false),(1,1,true,8,true),(7,1,false,8,true)] {
            let png = try encodedPNG(width:width,height:height,gray:gray,bits:bits,interlaced:interlaced)
            let target = try XCTUnwrap(contextPngTarget(png,selection),"\(width)x\(height) interlaced \(interlaced)")
            XCTAssertEqual(try bytes(XCTUnwrap(target["pixelRange"])),try bytes(["x":0,"y":0,"width":width,"height":height]))
            XCTAssertEqual(try bytes(XCTUnwrap(target["selection"])),try bytes(selection["selection"]!))
        }
        // Complete containers with valid chunk CRCs: a damaged deflate stream and a valid stream with a 4-byte raster.
        for encoded in ["iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4nAnkEpH7L88izgDDLBz2nAwcLAiMIQAAbaoDEZk8ragAAAAASUVORK5CYII=",
                        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC"] {
            let png = try XCTUnwrap(Data(base64Encoded:encoded))
            let source = try XCTUnwrap(CGImageSourceCreateWithData(png as CFData,nil))
            let sample = try XCTUnwrap(CGImageSourceCreateThumbnailAtIndex(source,0,[kCGImageSourceCreateThumbnailFromImageAlways:true,
                kCGImageSourceThumbnailMaxPixelSize:4] as CFDictionary))
            XCTAssertEqual([sample.width,sample.height],[4,3])
            XCTAssertNil(contextPngTarget(png,selection))
        }
        let exact = try encodedPNG(width:16,height:9,gray:false,bits:8,interlaced:false)
        XCTAssertNil(contextPngTarget(exact.dropLast(12),selection))
        XCTAssertNil(contextPngTarget(exact.prefix(exact.count / 2),selection))
        XCTAssertNil(contextPngTarget(try encodedPNG(width:8_193,height:1,gray:true,bits:8,interlaced:false),selection))
    }
    func testMediaPathTypeMismatchDoesNotReplaceExistingFile() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-path-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        let media = root.appendingPathComponent("Media"), canary = Data("owned-path-canary".utf8)
        try canary.write(to:media)
        XCTAssertThrowsError(try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys()))
        XCTAssertEqual(try Data(contentsOf:media),canary)
    }
    func testEncryptedOriginalSurvivesReopenWithoutPlaintextFiles() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-store-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys(), body = Data("합성 PRIVATE CANARY".utf8)
        var store: ProtectedStore? = try ProtectedStore(root: root, ownerID: "owner-synthetic", keys: keys)
        try store!.putOriginal(sourceID: "source-a", handle: "original-a", bytes: body)
        try store!.close(); store = nil
        store = try ProtectedStore(root: root, ownerID: "owner-synthetic", keys: keys)
        XCTAssertEqual(try store!.stagedOriginal(handle: "original-a"), body)
        for case let url as URL in FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])! {
            if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                XCTAssertNil(try Data(contentsOf: url).range(of: body), url.lastPathComponent)
            }
        }
        try store!.close()
    }
    func testCiphertextWithoutKeyFailsClosed() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-missing-key-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try ProtectedStore(root: root, ownerID: "owner-synthetic", keys: FixtureKeys())
        try store.close()
        XCTAssertThrowsError(try ProtectedStore(root: root, ownerID: "owner-synthetic", keys: FixtureKeys()))
    }
    func testActualCoreEffectsRetainSeparateCorrectionAndPurgeOnlyTheirSource() async throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenarios = vectors["scenarios"] as! [Object]
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-effects-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys())
        defer { try? store.close() }
        let authority: Object = ["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]]
        XCTAssertThrowsError(try store.projections()); try store.recover(authority:bytes(authority))
        func run(_ index: Int) async throws {
            let scenario = scenarios[index], begin = scenario["begin"] as! Object
            let state = begin["state"] as! Object, sourceID = (state["source"] as! Object)["id"] as! String
            let journal = try store.journal(runID:scenario["name"] as! String,sourceID:sourceID,generation:store.generation())
            let started = try await journal.commit(expectedRevision:0,result:bytes(begin)); XCTAssertTrue(started)
            for step in scenario["steps"] as! [Object] {
                let prepared = step["prepared"] as! Object, state = prepared["state"] as! Object
                let old = try json(await journal.load(runID:scenario["name"] as! String)!)
                if (old["state"] as! Object)["revision"] as! Int != state["revision"] as! Int {
                    let committed = try await journal.commit(expectedRevision:UInt64((old["state"] as! Object)["revision"] as! Int),result:bytes(prepared)); XCTAssertTrue(committed)
                }
                let effect = prepared["effect"] as! Object, id = effect["id"] as! String
                let claimed = try await journal.claim(effectID:id,expectedRevision:UInt64(state["revision"] as! Int)); XCTAssertTrue(claimed)
                let duplicate = try await journal.claim(effectID:id,expectedRevision:UInt64(state["revision"] as! Int)); XCTAssertFalse(duplicate)
                let event = try store.execute(effect:bytes(effect),sourceID:sourceID,generation:store.generation(),originalBytes:Data((vectors["originalText"] as! String).utf8))
                XCTAssertTrue(same(try json(event),step["event"]),"Core receipt mismatch")
                try await journal.recordOutcome(effect:bytes(effect),event:event)
                let loaded = try await journal.loadOutcome(effectID:id,kind:effect["kind"] as! String)
                XCTAssertEqual(loaded,event)
                let completed = try await journal.commit(expectedRevision:UInt64(state["revision"] as! Int),result:bytes(step["next"] as! Object)); XCTAssertTrue(completed)
            }
        }
        try await run(0); XCTAssertEqual(try store.projections().count,1)
        try await run(1)
        let source = try json(store.source("source-synthetic")!)
        XCTAssertEqual((source["content"] as! Object)["body"] as? String,vectors["originalText"] as? String)
        XCTAssertEqual((source["correction"] as! Object)["body"] as? String,"수정된 합성 계획")
        try await run(2); XCTAssertEqual(try store.projections().count,0)
        try await run(3); XCTAssertEqual(try store.projections().count,1)
        try await run(5); let beforeB = try store.source("source-delete")
        try await run(4)
        XCTAssertNil(try store.stagedOriginal(handle:"original-synthetic"))
        XCTAssertEqual(try store.source("source-delete"),beforeB)
        XCTAssertEqual(try store.pending().count,0)
        try await run(7);try await run(8);XCTAssertNil(try store.stagedOriginal(handle:"original-revoke"))
        try await run(9);try await run(10);try await run(11);try await run(12)
        let missing = try json(store.source("source-missing")!)
        XCTAssertEqual(missing["status"] as? String,"origin_missing")
        XCTAssertEqual((missing["original"] as! Object)["availability"] as? String,"missing")
        XCTAssertThrowsError(try store.original(sourceID:"source-missing"))
    }
    func testJournalDoesNotCrossSourceBoundary() async throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenario = (vectors["scenarios"] as! [Object])[0]
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-scope-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys()); defer { try? store.close() }
        let journal = try store.journal(runID:"ingest-a",sourceID:"source-synthetic",generation:1)
        let committed = try await journal.commit(expectedRevision:0,result:bytes(scenario["begin"] as! Object)); XCTAssertTrue(committed)
        let foreign = try store.journal(runID:"ingest-a",sourceID:"source-b",generation:1)
        do { _ = try await foreign.load(runID:"ingest-a"); XCTFail("cross-source journal load accepted") } catch {}
        do { _ = try await foreign.claim(effectID:"ingest-a:1",expectedRevision:1); XCTFail("cross-source claim accepted") } catch {}
    }
    func testRecoveryTombstonesAreNotLimitedByOneNonceReservation() throws {
        for count in [64,65,257] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-batch-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at:root) }
            let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys()); defer { try? store.close() }
            let tombstones: [Object] = (0..<count).map { ["sourceId":"deleted-\($0)","sourceEpoch":2,"rowRevision":2] }
            try store.recover(authority:bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":1,"tombstones":tombstones]))
            for i in 0..<count { XCTAssertEqual(try json(store.tombstone("deleted-\(i)")!)["sourceEpoch"] as? Int,2);XCTAssertNil(try store.source("deleted-\(i)")) }
            XCTAssertEqual(try store.projections().count,0)
        }
    }
    func testInterruptedNewerAuthorityCannotBeCompletedByOlderSnapshot() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-highwater-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(); var store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        func authority(_ sequence: Int,_ count: Int) throws -> Data {
            let tombstones: [Object] = (0..<count).map { ["sourceId":"deleted-\($0)","sourceEpoch":2,"rowRevision":2] }
            return try bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":sequence,"tombstones":tombstones])
        }
        try store.recover(authority:authority(2,65))
        try store.sql("CREATE TRIGGER owned_fault BEFORE INSERT ON records WHEN NEW.kind='tombstone' AND NEW.id='deleted-70' BEGIN SELECT RAISE(ABORT,'owned fault'); END")
        XCTAssertThrowsError(try store.recover(authority:authority(3,80)));XCTAssertThrowsError(try store.projections())
        try store.close(); store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        try store.sql("DROP TRIGGER owned_fault")
        XCTAssertThrowsError(try store.recover(authority:authority(2,65)),"older authority reopened pending newer deletion")
        XCTAssertThrowsError(try store.projections())
        XCTAssertThrowsError(try store.recover(authority:authority(3,65)),"same sequence changed a pending snapshot")
        try store.recover(authority:authority(3,80))
        XCTAssertEqual(try json(store.tombstone("deleted-79")!)["sourceEpoch"] as? Int,2)
        XCTAssertEqual(try store.projections().count,0)
    }
    func testFullDeleteClosesAndRebuildsCacheAndRetainsOnlyBarriers() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-erase-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("SYNTHETIC ERASE".utf8))
        XCTAssertEqual(try store.deleteAll(),2)
        XCTAssertEqual(try store.generation(),2);XCTAssertNil(try store.source("source-a"))
        XCTAssertNotNil(try store.tombstone("source-a"));XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath:root.appendingPathComponent("Media").path).count,0)
        XCTAssertThrowsError(try store.putOriginal(sourceID:"source-a",handle:"late-original",bytes:Data("late".utf8)))
        XCTAssertThrowsError(try store.projections())
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? reopened.close() }
        XCTAssertEqual(try reopened.generation(),2);XCTAssertNotNil(try reopened.tombstone("source-a"))
        XCTAssertThrowsError(try reopened.putOriginal(sourceID:"source-a",handle:"restored-original",bytes:Data("late".utf8)))
    }
    func testAuthorityReplayAfterFullDelete() async throws { try await checkAuthorityReplayAfterErase(1) }
    func testAuthorityReplayAfterRepeatedFullDelete() async throws { try await checkAuthorityReplayAfterErase(2) }
    func testExactAuthorityReplayPreservesLegacyEraseBarrier() async throws { try await checkAuthorityReplayAfterErase(1,legacy:true) }

    private func checkAuthorityReplayAfterErase(_ count: Int, legacy: Bool = false) async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-c3-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenario = vectors["c3Ingest"] as! Object
        let source = "source-c3", run = scenario["name"] as! String
        let original = Data((vectors["originalText"] as! String).utf8)
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        func authority(_ sequence: Int, _ revision: Int) throws -> Data {
            try bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":sequence,"tombstones":[["sourceId":source,"sourceEpoch":2,"rowRevision":revision]]])
        }
        let revision = legacy ? 1 : 7
        let accepted = try authority(3,revision)
        try store.recover(authority:bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":2,"tombstones":[]]))
        if legacy {
            // Preserve the completed snapshot metadata while setting up an
            // authenticated barrier of the same shape as the old erase wrote.
            try store.recover(authority:accepted)
            try store.sql("DELETE FROM records WHERE kind='tombstone' AND id=?",[source])
        }
        let journal = try store.journal(runID:run,sourceID:source,generation:1)
        let committed = try await journal.commit(expectedRevision:0,result:bytes(scenario["begin"]!))
        XCTAssertTrue(committed)
        for step in scenario["steps"] as! [Object] {
            let effect = (step["prepared"] as! Object)["effect"]!
            _ = try store.execute(effect:bytes(effect),sourceID:source,generation:1,originalBytes:original)
        }
        XCTAssertEqual(try store.projections().count,1)
        let marker: Data
        if legacy {
            marker = try bytes(["contentRevision":1,"rowRevision":2,"serverSequence":NSNull(),"sourceEpoch":3,"sourceId":source])
        } else {
            try store.recover(authority:accepted)
            marker = try XCTUnwrap(store.tombstone(source))
            let fields = try json(marker)
            XCTAssertEqual(fields["sourceEpoch"] as? Int,2)
            XCTAssertEqual(fields["rowRevision"] as? Int,7)
            XCTAssertEqual(fields["serverSequence"] as? Int,3)
        }
        for index in 1...count { XCTAssertEqual(try store.deleteAll(),Int64(index+1)) }
        let erasedMarker = try XCTUnwrap(store.tombstone(source))
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? reopened.close() }
        XCTAssertThrowsError(try reopened.projections())
        XCTAssertThrowsError(try reopened.recover(authority:authority(2,revision))) { XCTAssertEqual($0 as? StoreError,.authorityRequired) }
        XCTAssertThrowsError(try reopened.recover(authority:authority(3,revision+1))) { XCTAssertEqual($0 as? StoreError,.authorityRequired) }
        do { try reopened.recover(authority:accepted) }
        catch { XCTFail("C3 identical snapshot rejected after \(count) erase(s): \(error); before=\(String(decoding:marker,as:UTF8.self)) after=\(String(decoding:erasedMarker,as:UTF8.self))"); throw error }
        XCTAssertEqual(erasedMarker,marker)
        XCTAssertEqual(try reopened.tombstone(source),marker)
        XCTAssertNil(try reopened.source(source))
        XCTAssertNil(try reopened.stagedOriginal(handle:"original-c3"))
        XCTAssertEqual(try reopened.projections().count,0)
        let firstEffect = ((scenario["steps"] as! [Object])[0]["prepared"] as! Object)["effect"]!
        XCTAssertThrowsError(try reopened.execute(effect:bytes(firstEffect),sourceID:source,generation:1)) { XCTAssertEqual($0 as? StoreError,.staleGeneration) }
        let generation = Int64(count+1)
        let oldJournal = try await reopened.journal(runID:run,sourceID:source,generation:generation).load(runID:run)
        XCTAssertNil(oldJournal)
        XCTAssertThrowsError(try reopened.putOriginal(sourceID:source,handle:"late-original",bytes:original)) { XCTAssertEqual($0 as? StoreError,.removed) }
        let next = (vectors["scenarios"] as! [Object])[7]
        for step in next["steps"] as! [Object] {
            let effect = (step["prepared"] as! Object)["effect"]!
            _ = try reopened.execute(effect:bytes(effect),sourceID:"source-revoke",generation:generation,originalBytes:original)
        }
        XCTAssertEqual(try reopened.projections().map { try json($0)["sourceId"] as? String },["source-revoke"])
        if legacy {
            XCTAssertThrowsError(try reopened.recover(authority:authority(4,revision))) { XCTAssertEqual($0 as? StoreError,.authorityRequired) }
            XCTAssertThrowsError(try reopened.projections()) { XCTAssertEqual($0 as? StoreError,.notReady) }
            XCTAssertEqual(try reopened.tombstone(source),marker)
        }
    }

    func testCacheOnlyCorruptionPreservesCanonicalCiphertextAndRebuildsBehindGate() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-cache-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenario = (vectors["scenarios"] as! [Object])[0]
        let keys = FixtureKeys();var store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        let authority = try bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]] as Object)
        try store.recover(authority:authority)
        for step in scenario["steps"] as! [Object] { let prepared = step["prepared"] as! Object; _ = try store.execute(effect:bytes(prepared["effect"] as! Object),sourceID:"source-synthetic",generation:1,originalBytes:Data((vectors["originalText"] as! String).utf8)) }
        let original = try store.original(sourceID:"source-synthetic"), source = try store.source("source-synthetic")
        let ciphertext = try store.rows("SELECT payload FROM records ORDER BY kind,id").map { $0[0] as! Data }
        try store.close();try Data("NOT_A_SQLITE_CACHE".utf8).write(to:root.appendingPathComponent("cache.sqlite"))
        store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? store.close() }
        XCTAssertEqual(try store.rows("SELECT payload FROM records ORDER BY kind,id").map { $0[0] as! Data },ciphertext)
        XCTAssertEqual(try store.original(sourceID:"source-synthetic"),original);XCTAssertEqual(try store.source("source-synthetic"),source)
        XCTAssertThrowsError(try store.projections());try store.recover(authority:authority)
        XCTAssertEqual(try store.projections().count,1)
    }
    func testNonceLedgerLossFailsClosedWithoutCacheOrOriginalDeletion() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-nonce-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("SYNTHETIC NONCE HISTORY".utf8))
        let media = try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil).map { try Data(contentsOf:$0) }
        try store.sql("DELETE FROM nonces");try store.close()
        XCTAssertThrowsError(try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil).map { try Data(contentsOf:$0) },media)
    }
    func testCanonicalOutboxAbortRollsBackSourceAndReceiptButRetainsOriginal() throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), steps = ((vectors["scenarios"] as! [Object])[0]["steps"] as! [Object])
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-tx-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys());defer { try? store.close() }
        func effect(_ n: Int) throws -> Data { try bytes((steps[n]["prepared"] as! Object)["effect"] as! Object) }
        let original = Data((vectors["originalText"] as! String).utf8)
        _ = try store.execute(effect:effect(0),sourceID:"source-synthetic",generation:1,originalBytes:original)
        try store.sql("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='outbox' BEGIN SELECT RAISE(ABORT,'outbox fault'); END")
        XCTAssertThrowsError(try store.execute(effect:effect(1),sourceID:"source-synthetic",generation:1))
        XCTAssertNil(try store.source("source-synthetic"));XCTAssertEqual(try store.pending().count,0)
        XCTAssertEqual(try store.stagedOriginal(handle:"original-synthetic"),original)
        try store.sql("DROP TRIGGER owned_abort")
        let first = try store.execute(effect:effect(1),sourceID:"source-synthetic",generation:1)
        let duplicate = try store.execute(effect:effect(1),sourceID:"source-synthetic",generation:1)
        XCTAssertEqual(first,duplicate);XCTAssertNotNil(try store.source("source-synthetic"));XCTAssertEqual(try store.pending().count,1)
    }
    func testPublishedOrphanAndTemporaryFilesAreReclaimedOnlyAtRecovery() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-orphan-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys();var store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        try store.sql("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='media' BEGIN SELECT RAISE(ABORT,'post rename fault'); END")
        XCTAssertThrowsError(try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("ORPHAN PRIVATE CANARY".utf8)))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath:root.appendingPathComponent("Media").path).count,1)
        XCTAssertNil(try store.stagedOriginal(handle:"original-a"));try store.close()
        store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? store.close() }
        try store.sql("DROP TRIGGER owned_abort")
        try Data("synthetic unpublished temp".utf8).write(to:root.appendingPathComponent("Media/owned.tmp"))
        try store.recover(authority:bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]]))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath:root.appendingPathComponent("Media").path).count,0)
    }
    func testInterruptedFullDeleteFencesReadsAndResumesWithoutSecondGeneration() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-erase-fault-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys();var store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        for i in 0..<81 { try store.putOriginal(sourceID:"source-\(i)",handle:"original-\(i)",bytes:Data("ERASE SYNTHETIC \(i)".utf8)) }
        try store.sql("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='tombstone' AND NEW.id='source-70' BEGIN SELECT RAISE(ABORT,'erase fault'); END")
        XCTAssertThrowsError(try store.deleteAll());XCTAssertEqual(try store.generation(),2)
        XCTAssertThrowsError(try store.stagedOriginal(handle:"original-80"));XCTAssertThrowsError(try store.projections());try store.close()
        store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys);defer { try? store.close() }
        try store.sql("DROP TRIGGER owned_abort")
        XCTAssertEqual(try store.deleteAll(),2)
        XCTAssertEqual(try store.rows("SELECT id FROM records WHERE kind='tombstone'").count,81)
        XCTAssertEqual(try store.rows("SELECT id FROM records WHERE kind NOT IN ('sentinel','tombstone')").count,0)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath:root.appendingPathComponent("Media").path).count,0)
    }
    func testUnsupportedSchemaAndMediaTamperingPreserveCiphertext() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-tamper-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("AUTHENTIC ORIGINAL".utf8))
        let file = try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil)[0]
        var envelope = try json(Data(contentsOf:file));let original = try Data(contentsOf:file)
        envelope["id"] = "other-original";try bytes(envelope).write(to:file)
        XCTAssertThrowsError(try store.stagedOriginal(handle:"original-a"));try original.write(to:file)
        XCTAssertEqual(try store.stagedOriginal(handle:"original-a"),Data("AUTHENTIC ORIGINAL".utf8))
        try store.sql("UPDATE meta SET v='999' WHERE k='schema'");try store.close()
        XCTAssertThrowsError(try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)) {
            XCTAssertEqual($0 as? StoreError, .unsupportedSchema)
        }
        XCTAssertEqual(try Data(contentsOf:file),original)
    }

    func testUnsupportedCanonicalTablesPreserveExistingStore() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-extra-table-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        try store.sql("CREATE TABLE unrelated(k TEXT PRIMARY KEY)")
        try store.sql("INSERT INTO unrelated VALUES('synthetic')")
        try store.close()
        let database = root.appendingPathComponent("main.sqlite")
        let before = try Data(contentsOf:database)
        XCTAssertThrowsError(try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)) {
            XCTAssertEqual($0 as? StoreError, .unsupportedSchema)
        }
        XCTAssertEqual(try committedMainTables(root), ["meta", "nonces", "records", "unrelated"])
        XCTAssertEqual(try Data(contentsOf:database), before)
    }

    func testOpenPeerPreventsPhysicalEraseAndPendingBarrierFencesEveryConnection() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-peers-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("PEER ORIGINAL".utf8))
        let peer = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        XCTAssertThrowsError(try store.deleteAll());XCTAssertEqual(try peer.generation(),2)
        XCTAssertThrowsError(try peer.stagedOriginal(handle:"original-a"))
        XCTAssertThrowsError(try peer.putOriginal(sourceID:"source-b",handle:"late",bytes:Data("late".utf8)))
        try peer.close();XCTAssertEqual(try store.deleteAll(),2)
        XCTAssertNotNil(try store.tombstone("source-a"))
    }

    func testEveryCoreMutationRollsBackSourceAndOutboxOnActualSQLAbort() throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenarios = vectors["scenarios"] as! [Object]
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-all-tx-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys());defer { try? store.close() }
        var faults = 0
        for scenario in scenarios {
            let sourceID = (((scenario["begin"] as! Object)["state"] as! Object)["source"] as! Object)["id"] as! String
            for step in scenario["steps"] as! [Object] {
                let effect = (step["prepared"] as! Object)["effect"] as! Object
                if effect["kind"] as? String == "commit_source" {
                    let before = try store.source(sourceID), pending = try store.pending()
                    try store.sql("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='outbox' BEGIN SELECT RAISE(ABORT,'all mutation TX fault'); END")
                    XCTAssertThrowsError(try store.execute(effect:bytes(effect),sourceID:sourceID,generation:1),scenario["name"] as! String)
                    XCTAssertEqual(try store.source(sourceID),before);XCTAssertEqual(try store.pending(),pending)
                    try store.sql("DROP TRIGGER owned_abort");faults += 1
                }
                let event = try store.execute(effect:bytes(effect),sourceID:sourceID,generation:1,originalBytes:Data((vectors["originalText"] as! String).utf8))
                XCTAssertTrue(same(try json(event),step["event"]))

                for case let file as URL in FileManager.default.enumerator(at:root,includingPropertiesForKeys:[.isRegularFileKey])! {
                    if try file.resourceValues(forKeys:[.isRegularFileKey]).isRegularFile == true {
                        let stored = try Data(contentsOf:file)
                        for canary in [vectors["originalText"] as! String,"수정된 합성 계획","수정된 원본 누락 합성"] { XCTAssertNil(stored.range(of:Data(canary.utf8)),file.lastPathComponent) }
                    }
                }
            }
        }
        XCTAssertEqual(faults,13)
    }

    func testDeleteAndRevokeACKOutcomeGapsSurviveRepeatedRestartPurge() async throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenarios = vectors["scenarios"] as! [Object]
        for c in vectors["ackLossCases"] as! [Object] { for withOutcome in [false,true] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-ack-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at:root) }
            let keys = FixtureKeys();var store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
            defer { try? store.close() }
            for index in c["prerequisites"] as! [Int] {
                let prerequisite = scenarios[index],sourceID = (((prerequisite["begin"] as! Object)["state"] as! Object)["source"] as! Object)["id"] as! String
                for step in prerequisite["steps"] as! [Object] { _ = try store.execute(effect:bytes((step["prepared"] as! Object)["effect"] as! Object),sourceID:sourceID,generation:1,originalBytes:Data((vectors["originalText"] as! String).utf8)) }
            }
            let scenario = scenarios[c["scenarioIndex"] as! Int], runID = scenario["name"] as! String
            let sourceID = (((scenario["begin"] as! Object)["state"] as! Object)["source"] as! Object)["id"] as! String
            var journal = try store.journal(runID:runID,sourceID:sourceID,generation:1)
            let begun = try await journal.commit(expectedRevision:0,result:bytes(scenario["begin"] as! Object));XCTAssertTrue(begun)
            let steps = scenario["steps"] as! [Object], stop = c["stepIndex"] as! Int
            for n in 0...stop {
                let step = steps[n], prepared = step["prepared"] as! Object, effect = prepared["effect"] as! Object
                let revision = (prepared["state"] as! Object)["revision"] as! Int
                let saved = try json(await journal.load(runID:runID)!),prior = (saved["state"] as! Object)["revision"] as! Int
                if revision != prior { let committed = try await journal.commit(expectedRevision:UInt64(prior),result:bytes(prepared));XCTAssertTrue(committed) }
                let claimed = try await journal.claim(effectID:effect["id"] as! String,expectedRevision:UInt64(revision));XCTAssertTrue(claimed)
                let event = try store.execute(effect:bytes(effect),sourceID:sourceID,generation:1)
                if n < stop || withOutcome { try await journal.recordOutcome(effect:bytes(effect),event:event) }
                if n < stop { let committed = try await journal.commit(expectedRevision:UInt64(revision),result:bytes(step["next"] as! Object));XCTAssertTrue(committed) }
            }
            try store.close();store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
            let authority = try bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]])
            try store.recover(authority:authority);try store.recover(authority:authority)
            journal = try store.journal(runID:runID,sourceID:sourceID,generation:1)
            let stopped = steps[stop], prepared = stopped["prepared"] as! Object, effect = prepared["effect"] as! Object
            let revision = (prepared["state"] as! Object)["revision"] as! Int
            let duplicate = try await journal.claim(effectID:effect["id"] as! String,expectedRevision:UInt64(revision));XCTAssertFalse(duplicate)
            let outcome = try await journal.loadOutcome(effectID:effect["id"] as! String,kind:effect["kind"] as! String)
            if withOutcome { XCTAssertTrue(same(try outcome.map(json),stopped["event"])) } else { XCTAssertNil(outcome) }
            let restored = c["restored"] as! Object, query = c["prepared"] as! Object
            let restoreCommit = try await journal.commit(expectedRevision:UInt64(revision),result:bytes(restored));XCTAssertTrue(restoreCommit)
            let queryCommit = try await journal.commit(expectedRevision:UInt64((restored["state"] as! Object)["revision"] as! Int),result:bytes(query));XCTAssertTrue(queryCommit)
            let queryEffect = query["effect"] as! Object, queryRevision = (query["state"] as! Object)["revision"] as! Int
            let claimed = try await journal.claim(effectID:queryEffect["id"] as! String,expectedRevision:UInt64(queryRevision));XCTAssertTrue(claimed)
            let event = try store.execute(effect:bytes(queryEffect),sourceID:sourceID,generation:1);XCTAssertTrue(same(try json(event),c["event"]))
            try await journal.recordOutcome(effect:bytes(queryEffect),event:event)
            let completed = try await journal.commit(expectedRevision:UInt64(queryRevision),result:bytes(c["next"] as! Object));XCTAssertTrue(completed)
            XCTAssertNil(try store.stagedOriginal(handle:sourceID == "source-synthetic" ? "original-synthetic" : "original-revoke"))
        } }
    }
    func testReceiptQueriesBindAcceptedAttemptIDsAcrossSamePayloadRetries() throws {
        let path = URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let vectors = try json(Data(contentsOf:path)), scenario = (vectors["scenarios"] as! [Object])[0]
        var effect = (((scenario["steps"] as! [Object])[0]["prepared"] as! Object)["effect"] as! Object)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-target-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys());defer { try? store.close() }
        let original = Data((vectors["originalText"] as! String).utf8)
        _ = try store.execute(effect:bytes(effect),sourceID:"source-synthetic",generation:1,originalBytes:original)
        var query: Object = ["kind":"query_receipt","id":"query:1","idempotencyKey":"query-key","targetId":"different-run:999","targetKey":effect["idempotencyKey"] as Any]
        XCTAssertThrowsError(try store.execute(effect:bytes(query),sourceID:"source-synthetic",generation:1))
        effect["id"] = "ingest-a:99";_ = try store.execute(effect:bytes(effect),sourceID:"source-synthetic",generation:1,originalBytes:original)
        query["targetId"] = "ingest-a:99";XCTAssertEqual(try json(store.execute(effect:bytes(query),sourceID:"source-synthetic",generation:1))["type"] as? String,"receipt_found")
        query["targetId"] = "ingest-a:1";XCTAssertEqual(try json(store.execute(effect:bytes(query),sourceID:"source-synthetic",generation:1))["type"] as? String,"receipt_found")
    }

    func testInvalidStoreIdentityAndAuthorityRejectBeforeKeyOrRecoveryMutation() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-swift-invalid-meta-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys(), store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        try store.putOriginal(sourceID:"source-a",handle:"original-a",bytes:Data("PRESERVED INVALID META".utf8))
        XCTAssertThrowsError(try store.recover(authority:bytes(["schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":3,"tombstones":[["sourceId":"bad","sourceEpoch":0,"rowRevision":1]]])))
        XCTAssertNil(try store.meta("recoverySequence"))
        let file = try FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil)[0], before = try Data(contentsOf:FileManager.default.contentsOfDirectory(at:root.appendingPathComponent("Media"),includingPropertiesForKeys:nil)[0])
        try store.sql("UPDATE meta SET v='../outside' WHERE k='storeID'");try store.close()
        XCTAssertThrowsError(try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys))
        XCTAssertEqual(try Data(contentsOf:file),before)
    }

}
