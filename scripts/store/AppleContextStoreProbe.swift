import CryptoKit
import CSQLite
import Foundation
import ImageIO
import MemoedStore
import zlib

private typealias Object = [String: Any]
private enum ProbeError: Error { case expected(String), interrupted }
private let owner = "owner-synthetic"
private let clockDomain = "collection-fixture-clock"
private let scope = "fixture-audio"

private func object(_ data: Data) throws -> Object {
    guard let value = try JSONSerialization.jsonObject(with: data) as? Object else { throw ProbeError.expected("JSON object") }
    return value
}
private func bytes(_ object: Object) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
}
private func require(_ condition: Bool, _ message: String) throws {
    guard condition else { throw ProbeError.expected(message) }
}
private func needed<T>(_ value: T?, _ message: String) throws -> T {
    guard let value else { throw ProbeError.expected(message) }
    return value
}
private func hash(_ bytes: Data) -> String {
    SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}
private func recover(_ store: ProtectedStore) throws {
    try store.recover(authority: bytes(["schemaVersion":1,"policyVersion":1,"ownerId":owner,"confirmed":true,"sequence":0,"tombstones":[]]))
}

private struct Keys: StoreKeyProvider {
    let key = SymmetricKey(size: .bits256)
    func key(version: Int, create: Bool) throws -> SymmetricKey { key }
}

private final class Clock: @unchecked Sendable {
    private let mutex = NSLock()
    private var value: UInt64 = 1000
    func now() -> UInt64 { mutex.withLock { value } }
    func at(_ time: UInt64) { mutex.withLock { value = time } }
}

private actor Acquisition: MemoedPorts {
    let clock: Clock
    let frame: Data?
    private(set) var start: String?
    private(set) var calls = 0
    init(_ clock: Clock, frame: Data? = nil) { self.clock = clock; self.frame = frame }
    func authority() throws -> Data {
        try bytes(["ownerId":owner,"scopeDigest":scope,"permissionEpoch":7,"targets":frame == nil ? [] : ["fixture-screen"],
                   "audioAllowed":true,"imagesAllowed":frame != nil,"eventsAllowed":false,"observedAtMs":clock.now(),"revoked":false])
    }
    func execute(effect: Data, context: MemoedExecutionContext) throws -> Data {
        let command = try object(effect)
        let kind = try needed(command["kind"] as? String,"acquisition command kind")
        let id = try needed(command["id"] as? String,"acquisition command ID")
        calls += 1
        if kind == "capture_frame", let frame {
            return try bytes(["type":"frame_received","effectId":id,"asset":object(frame)])
        }
        try require(kind == "start_acquisition" || kind == "stop_acquisition", "unexpected acquisition command")
        if kind == "start_acquisition" { start = id }
        return try bytes(["type":"command_completed","effectId":id,"success":true,"receiptId":"fixture-" + kind])
    }
}

private actor Originals {
    let first: Data, last: Data
    let fails: Int
    private(set) var reads = 0
    private var lastReads = 0
    init(_ first: Data, _ last: Data, fails: Int) { self.first = first; self.last = last; self.fails = fails }
    func load(_ handle: String) -> Data? {
        reads += 1
        if handle.hasSuffix("-chunk-first") { return first }
        if handle.hasSuffix("-chunk-last") {
            lastReads += 1
            if lastReads <= fails { return nil }
            return last
        }
        return nil
    }
}

private actor InterruptedJournal: MemoedJournal {
    let journal: SourceJournal
    let beforeOutcome: Bool
    private var interrupted = false

    init(journal: SourceJournal, beforeOutcome: Bool) { self.journal = journal; self.beforeOutcome = beforeOutcome }

    func commit(expectedRevision: UInt64, result: Data) async throws -> Bool {
        if !beforeOutcome, !interrupted, (try object(result)["view"] as? Object)?["saved"] as? Bool == true {
            interrupted = true
            throw ProbeError.interrupted
        }
        return try await journal.commit(expectedRevision:expectedRevision,result:result)
    }
    func claim(effectID: String, expectedRevision: UInt64) async throws -> Bool {
        try await journal.claim(effectID:effectID,expectedRevision:expectedRevision)
    }
    func recordOutcome(effect: Data, event: Data) async throws {
        if beforeOutcome, !interrupted, try object(effect)["kind"] as? String == "store_context",
           try object(event)["success"] as? Bool == true {
            interrupted = true
            throw ProbeError.interrupted
        }
        try await journal.recordOutcome(effect:effect,event:event)
    }
    func load(runID: String) async throws -> Data? { try await journal.load(runID:runID) }
    func loadOutcome(effectID: String, kind: String) async throws -> Data? {
        try await journal.loadOutcome(effectID:effectID,kind:kind)
    }
}

private actor ObservedPorts: MemoedPorts {
    let delegate: MemoedCollectionStorePorts
    let journal: SourceJournal
    private(set) var latest: Data?
    private(set) var saves = 0

    init(delegate: MemoedCollectionStorePorts, journal: SourceJournal) { self.delegate = delegate; self.journal = journal }
    func authority() async throws -> Data { try await delegate.authority() }
    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        let command = try object(effect)
        if command["kind"] as? String == "store_context" {
            latest = effect
            saves += 1
            let id = try needed(command["id"] as? String,"StoreContext effect ID")
            let fake = try bytes(["type":"command_completed","effectId":id,"success":true,"receiptId":"uncommitted"])
            do {
                try await journal.recordOutcome(effect:effect,event:fake)
                throw ProbeError.expected("ordinary recordOutcome accepted uncommitted ContextSet success")
            } catch StoreError.conflict { }
        }
        return try await delegate.execute(effect:effect,context:context)
    }
}

@main struct AppleContextStoreProbe {
    private static func spec(_ id: String, images: Bool = false) -> Object {
        ["runId":id,"ownerId":owner,"clockDomain":clockDomain,"pressedAtMs":1000,"stopAtMs":10000,
         "scopeDigest":scope,"permissionEpoch":7,"targets":images ? ["fixture-screen"] : [],
         "audioAllowed":true,"imagesAllowed":images,"eventsAllowed":false]
    }

    private static func wav(_ sample: Int16) -> Data {
        func little<T: FixedWidthInteger>(_ value: T) -> Data {
            withUnsafeBytes(of:value.littleEndian) { Data($0) }
        }
        var data = Data("RIFF".utf8)
        data += little(UInt32(8036)) + Data("WAVEfmt ".utf8) + little(UInt32(16))
        data += little(UInt16(1)) + little(UInt16(1)) + little(UInt32(16000)) + little(UInt32(32000))
        data += little(UInt16(2)) + little(UInt16(16)) + Data("data".utf8) + little(UInt32(8000))
        for _ in 0..<4000 { data += little(sample) }
        return data
    }

    private static func sourceMutation(_ store: ProtectedStore, source: Object, kind: String, clock: Clock) async throws -> Object {
        let id = try needed(source["id"] as? String,"source ID")
        let epoch = try needed(source["sourceEpoch"] as? UInt64,"source epoch")
        let run = "fixture-\(kind)-\(id)"
        let ports = MemoedSourceStorePorts(store:store,sourceID:id,generation:1,missingSourceEpoch:epoch,clock:clock.now,
                                          original:{ try store.stagedOriginal(handle:$0) })
        let journal = try store.journal(runID:run,sourceID:id,generation:1)
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:ports,journal:journal,engine:.source,clockDomain:clockDomain,clock:clock.now)
        var mutation: Object = ["type":kind,"source":source]
        if kind != "ingest" { mutation["recordedAtMs"] = 1794691000125 }
        _ = try await runtime.start(spec:bytes(["runId":run,"clockDomain":clockDomain,"startedAtMs":3000,"stopAtMs":5000,"mutation":mutation]))
        return try object(needed(await runtime.run(),"Source view"))
    }

    private static func exercise(_ vectors: URL, beforeOutcome: Bool, sameRuntime: String? = nil) async throws -> Object {
        let mode = sameRuntime ?? (beforeOutcome ? "before-outcome" : "before-state")
        let id = "context-" + mode, root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-context-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = Keys(), clock = Clock(), first = wav(32), last = wav(64)
        let store = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? store.close() }
        try recover(store)
        let journal = try store.collectionJournal(contextID:id,generation:1)
        let acquisition = Acquisition(clock), originals = Originals(first,last,fails:2)
        let ports = MemoedCollectionStorePorts(store:store,contextID:id,generation:1,acquisition:acquisition,
                                              original:{ await originals.load($0) })
        let observed = ObservedPorts(delegate:ports,journal:journal)
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:observed,journal:InterruptedJournal(journal:journal,beforeOutcome:beforeOutcome),
                                    engine:.collection,clockDomain:clockDomain,clock:clock.now)
        _ = try await runtime.start(spec:bytes(spec(id)))
        clock.at(2000); _ = try await runtime.send(event:bytes(["type":"tick"])); _ = try await runtime.run()
        let started = try needed(await acquisition.start,"Core start claim")
        for (name,raw,start,end) in [("chunk-first",first,2075,2325),("chunk-last",last,2575,2825)] {
            clock.at(UInt64(end + 1))
            let timing: Object = ["rawClockDomain":"fixture-pcm","rawTicks":String(start * 1_000_000),"rawUnit":"ns",
                                  "mappingId":"fixture-mapping","mappedClockDomain":clockDomain,"verified":true,"lowerMs":start,"upperMs":end]
            let asset: Object = ["assetId":name,"handle":id + "-" + name,"sha256":hash(raw),"bytes":raw.count,"mimeType":"audio/wav","timing":timing]
            _ = try await runtime.send(event:bytes(["type":"audio_received","startEffectId":started,"asset":asset]))
        }
        clock.at(3000); _ = try await runtime.send(event:bytes(["type":"release"])); _ = try await runtime.run()
        _ = try await runtime.send(event:bytes(["type":"retry_save"])); _ = try await runtime.run()
        let failures = await observed.saves
        try require(failures == 2 && store.contextOriginal(contextID:id) == nil && store.stagedOriginal(handle:id + "-chunk-first") == nil,
                    "a failed save must leave no provenance or readable member")
        _ = try await runtime.send(event:bytes(["type":"retry_save"]))
        do { _ = try await runtime.run(); throw ProbeError.expected("last save did not reach interrupt boundary") }
        catch ProbeError.interrupted { }
        let effect = try object(needed(await observed.latest,"claimed StoreContext"))
        let effectID = try needed(effect["id"] as? String,"saved effect ID")
        let raw = Data(try needed(effect["manifestJson"] as? String,"Core manifest UTF-8").utf8)
        let rootDescriptor = try object(needed(store.contextOriginal(contextID:id),"authenticated manifest descriptor"))
        let receipt = try object(needed(await journal.loadOutcome(effectID:effectID,kind:"store_context"),"atomic success outcome"))
        let handle = try needed(rootDescriptor["handle"] as? String,"original manifest handle")
        try require(rootDescriptor["sha256"] as? String == hash(raw) && receipt["receiptId"] as? String == handle &&
                    receipt["success"] as? Bool == true && store.stagedOriginal(handle:handle) == raw,"exact manifest and durable receipt")
        if let sameRuntime {
            let reads = await originals.reads, calls = await acquisition.calls
            let result: Data
            if sameRuntime == "same-run" { result = try needed(await runtime.run(),"same run view") }
            else { result = try await runtime.refresh() }
            let view = try object(result)
            let readsAfter = await originals.reads, callsAfter = await acquisition.calls, saves = await observed.saves
            try require(view["saved"] as? Bool == true && readsAfter == reads && callsAfter == calls && saves == 3,
                        "\(sameRuntime) after durable outcome stayed \(view["phase"] ?? "missing"); saves \(saves) reads \(readsAfter) capture \(callsAfter)")
            return ["recovered":sameRuntime,"reexecutions":readsAfter - reads + callsAfter - calls,"saved":true]
        }
        try store.close()

        let reopened = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? reopened.close() }
        try recover(reopened)
        let reopenedJournal = try reopened.collectionJournal(contextID:id,generation:1)
        clock.at(5)
        let resumedAcquisition = Acquisition(clock)
        let resumed = MemoedRuntime(core:MemoedNative.process,ports:resumedAcquisition,journal:reopenedJournal,
                                    engine:.collection,clockDomain:"reopened-clock",clock:clock.now)
        _ = try await resumed.restore(runID:id)
        let view = try object(needed(await resumed.run(),"recovered Collection view"))
        let replay = await resumedAcquisition.calls
        try require(view["saved"] as? Bool == true && replay == 0,"restore applies successful outcome without replay")
        for (name,raw) in [("chunk-first",first),("chunk-last",last)] {
            let stored = try needed(reopened.stagedOriginal(handle:id + "-" + name),"reopened WAV")
            let gate = try object(MemoedNative.processOriginal(bytes(["schemaVersion":1,"operation":"audio_gate","wav":[]]),stored))
            try require(stored == raw && (gate["result"] as? Object)?["sampleCount"] as? Int == 4000,"whole WAV bytes and samples survive reopen")
        }
        let retryReader = Originals(first,last,fails:0)
        do {
            _ = try await reopened.storeCollectionContext(effect:bytes(effect),contextID:id,generation:1,
                                                          processCore:MemoedNative.process,original:{ await retryReader.load($0) })
            throw ProbeError.expected("nonpending effect replay loaded a ContextSet")
        } catch StoreError.conflict { }
        let retryReads = await retryReader.reads
        try require(retryReads == 0,"nonpending effect cannot load originals")

        var source = try needed(object(Data(contentsOf:vectors))["source"] as? Object,"Source fixture")
        var content = try needed(source["content"] as? Object,"Source content")
        source["id"] = id; source["kind"] = "capture"; source["origin"] = "own_capture"; source["original"] = rootDescriptor
        content["purpose"] = "own_record"; content["method"] = "asr"; content["body"] = "합성 확보 음성"
        content["originalSha256"] = hash(raw); content["anchor"] = ["kind":"audio","startMs":75,"endMs":325]
        source["content"] = content
        clock.at(3100)
        let inserted = try await sourceMutation(reopened,source:source,kind:"ingest",clock:clock)
        try require(inserted["saved"] as? Bool == true && inserted["indexed"] as? Bool == true,"real Source consumes claimed manifest")
        let current = try object(needed(reopened.source(id),"current Source"))
        let removal = beforeOutcome ? "delete" : "revoke"
        let deleted = try await sourceMutation(reopened,source:current,kind:removal,clock:clock)
        let purgedOutcome = try await reopenedJournal.loadOutcome(effectID:effectID,kind:"store_context")
        try require(deleted["purged"] as? Bool == true && purgedOutcome == nil && reopened.contextOriginal(contextID:id) == nil &&
                    reopened.stagedOriginal(handle:id + "-chunk-first") == nil && reopened.stagedOriginal(handle:handle) == nil,
                    "removal purges journal, marker and original files")
        try reopened.close()
        let afterRemoval = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? afterRemoval.close() }
        try recover(afterRemoval)
        let removed = try await afterRemoval.collectionJournal(contextID:id,generation:1).load(runID:id)
        try require(removed == nil && afterRemoval.contextOriginal(contextID:id) == nil &&
                    afterRemoval.stagedOriginal(handle:id + "-chunk-last") == nil,"reopening cannot resurrect a removed ContextSet")
        return ["interrupted":mode,"attempts":3,"reexecutions":replay,"removal":removal,"samplesPerChunk":4000,
                "firstSha256":hash(first),"lastSha256":hash(last)]
    }

    private static func largePNG() throws -> Data {
        let base = try needed(Data(base64Encoded:"iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAGklEQVR4nGP8z0AaYGIYdBoYGRhI88Ug9AMAUtoCDdb3DUwAAAAASUVORK5CYII="),"synthetic PNG")
        let end = 12, textLength = 64 * 1024 * 1024
        var text = Data("tEXtsynthetic\0".utf8)
        text.append(Data(repeating:120,count:textLength + 4 - text.count))
        let crc = text.withUnsafeBytes { raw in crc32(0,raw.bindMemory(to:UInt8.self).baseAddress,uInt(raw.count)) }
        func big(_ value: UInt32) -> Data { withUnsafeBytes(of:value.bigEndian) { Data($0) } }
        return base.dropLast(end) + big(UInt32(textLength)) + text + big(UInt32(crc)) + base.suffix(end)
    }

    private static func mixed() async throws -> Object {
        let id = "context-mixed-media", root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-mixed-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = Keys(), clock = Clock(), image = try largePNG(), audio = wav(32)
        let imageHandle = id + "-large-png", audioHandle = id + "-audio", imageHash = hash(image), audioHash = hash(audio)
        let store = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? store.close() }
        try recover(store)
        do {
            try store.putOriginal(sourceID:"ordinary-cap",handle:"ordinary-cap",bytes:image)
            throw ProbeError.expected("ordinary original exceeded the existing 64 MiB limit")
        } catch StoreError.nonceExhausted { }
        let frame = try bytes(["assetId":"large-image","handle":imageHandle,"sha256":imageHash,"bytes":image.count,"mimeType":"image/png",
                               "timing":["rawClockDomain":clockDomain,"rawTicks":"2210","rawUnit":"ms","mappingId":"fixture-image-map",
                                         "mappedClockDomain":clockDomain,"verified":true,"lowerMs":2210,"upperMs":2210]])
        let acquisition = Acquisition(clock,frame:frame), journal = try store.collectionJournal(contextID:id,generation:1)
        let ports = MemoedCollectionStorePorts(store:store,contextID:id,generation:1,acquisition:acquisition) { handle in
            if handle == imageHandle { return image }
            if handle == audioHandle { return audio }
            return nil
        }
        let observed = ObservedPorts(delegate:ports,journal:journal)
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:observed,journal:journal,engine:.collection,clockDomain:clockDomain,clock:clock.now)
        _ = try await runtime.start(spec:bytes(spec(id,images:true)))
        clock.at(2000); _ = try await runtime.send(event:bytes(["type":"tick"])); _ = try await runtime.run()
        let started = try needed(await acquisition.start,"mixed start claim")
        clock.at(2200); _ = try await runtime.send(event:bytes(["type":"request_frame","targetId":"fixture-screen"]))
        clock.at(2220); _ = try await runtime.run()
        clock.at(2400)
        let audioAsset: Object = ["assetId":"mixed-audio","handle":audioHandle,"sha256":audioHash,"bytes":audio.count,"mimeType":"audio/wav",
                                  "timing":["rawClockDomain":clockDomain,"rawTicks":"2100","rawUnit":"ms","mappingId":"fixture-audio-map",
                                            "mappedClockDomain":clockDomain,"verified":true,"lowerMs":2100,"upperMs":2350]]
        _ = try await runtime.send(event:bytes(["type":"audio_received","startEffectId":started,"asset":audioAsset]))
        clock.at(2500); _ = try await runtime.send(event:bytes(["type":"release"]))
        let view = try object(needed(await runtime.run(),"mixed Collection view"))
        let effect = try object(needed(await observed.latest,"mixed StoreContext"))
        let manifest = try needed(effect["manifest"] as? Object,"Core admitted mixed manifest")
        let images = try needed(manifest["images"] as? [Object],"Core admitted images")
        let admitted = (images.first?["asset"] as? Object)?["bytes"] as? Int
        try require(admitted == image.count && (manifest["audio"] as? [Object])?.count == 1,"Core must admit both originals")
        try require(view["saved"] as? Bool == true && store.contextOriginal(contextID:id) != nil,
                    "Core admitted \(admitted ?? 0)-byte PNG with WAV; mixed save phase \(view["phase"] ?? "missing")")
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? reopened.close() }
        try recover(reopened)
        let readImage = try needed(reopened.stagedOriginal(handle:imageHandle),"reopened admitted PNG")
        let readAudio = try needed(reopened.stagedOriginal(handle:audioHandle),"reopened admitted WAV")
        try require(readImage.count == image.count && hash(readImage) == imageHash && readAudio == audio && hash(readAudio) == audioHash,
                    "mixed recovered byte length and hashes")
        let decoded = CGImageSourceCreateWithData(readImage as CFData,nil).flatMap { CGImageSourceCreateImageAtIndex($0,0,nil) }
        try require(decoded?.width == 16 && decoded?.height == 8,"actual ImageIO decodes the synthetic PNG pixels")
        let gate = try object(MemoedNative.processOriginal(bytes(["schemaVersion":1,"operation":"audio_gate","wav":[]]),readAudio))
        try require((gate["result"] as? Object)?["sampleCount"] as? Int == 4000,"mixed reopened WAV sample count")
        return ["imageBytes":readImage.count,"imageSha256":imageHash,"wavBytes":readAudio.count,"wavSha256":audioHash,"samples":4000]
    }

    private static func run(_ vectors: URL, only: String? = nil) async throws -> Object {
        if only == "same-runtime" { return try await exercise(vectors,beforeOutcome:true,sameRuntime:"same-run") }
        if only == "mixed" { return try await mixed() }
        let outcomes = try await [exercise(vectors,beforeOutcome:true),exercise(vectors,beforeOutcome:false)]
        let same = try await [exercise(vectors,beforeOutcome:true,sameRuntime:"same-run"),
                              exercise(vectors,beforeOutcome:true,sameRuntime:"same-refresh")]
        return ["status":"passed","outcomes":outcomes,"sameRuntime":same,"mixed":try await mixed(),"os":ProcessInfo.processInfo.operatingSystemVersionString,
                "sqlite":String(cString:sqlite3_libversion())]
    }

    static func main() async throws {
        #if os(iOS)
        let vectors = try needed(Bundle.main.url(forResource:"store-vectors",withExtension:"json"),"bundled vectors")
        let result: Object
        do { result = try await run(vectors) }
        catch { result = ["status":"failed","error":String(describing:error)] }
        try bytes(result).write(to:URL.documentsDirectory.appendingPathComponent("result.json"),options:.atomic)
        #else
        let result = try await run(URL(fileURLWithPath:CommandLine.arguments[1]),only:CommandLine.arguments.dropFirst(2).first)
        FileHandle.standardOutput.write(try bytes(result) + Data([10]))
        #endif
    }
}
