import CryptoKit
import CSQLite
import Foundation
import ImageIO
@testable import MemoedStore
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

private let screenTarget = "fixture-screen"

/// Region-selected screen acquisition: Core receives the selection gesture and one captured frame.
private actor ScreenAcquisition: MemoedPorts {
    let clock: Clock
    let frame: Data
    private(set) var frames = 0
    init(_ clock: Clock, frame: Data) { self.clock = clock; self.frame = frame }
    func authority() throws -> Data {
        try bytes(["ownerId":owner,"scopeDigest":"fixture-screen-scope","permissionEpoch":5,"targets":[screenTarget],
                   "audioAllowed":false,"imagesAllowed":true,"eventsAllowed":true,"observedAtMs":clock.now(),"revoked":false])
    }
    func execute(effect: Data, context: MemoedExecutionContext) throws -> Data {
        let command = try object(effect)
        let kind = try needed(command["kind"] as? String,"screen command kind"), id = try needed(command["id"] as? String,"screen command ID")
        if kind == "capture_frame" {
            frames += 1
            return try bytes(["type":"frame_received","effectId":id,"asset":object(frame)])
        }
        try require(kind == "start_acquisition" || kind == "stop_acquisition","unexpected screen command \(kind)")
        return try bytes(["type":"command_completed","effectId":id,"success":true,"receiptId":"fixture-" + kind])
    }
}

/// Event-only acquisition: Core receives observed input and no media commands.
private actor InputAcquisition: MemoedPorts {
    let clock: Clock
    private(set) var commands = 0
    init(_ clock: Clock) { self.clock = clock }
    func authority() throws -> Data {
        try bytes(["ownerId":owner,"scopeDigest":"fixture-input-only","permissionEpoch":9,"targets":[eventTarget],
                   "audioAllowed":false,"imagesAllowed":false,"eventsAllowed":true,"observedAtMs":clock.now(),"revoked":false])
    }
    func execute(effect: Data, context: MemoedExecutionContext) throws -> Data {
        let command = try object(effect)
        let kind = try needed(command["kind"] as? String,"input command kind")
        try require(kind == "start_acquisition" || kind == "stop_acquisition","event-only Collection requested \(kind)")
        commands += 1
        return try bytes(["type":"command_completed","effectId":needed(command["id"] as? String,"input command ID"),
                          "success":true,"receiptId":"fixture-" + kind])
    }
}

private let eventClock = "fixture-context-clock", rawEventClock = "fixture-input-clock"
private let eventTarget = "fixture-window", eventCoordinates = "fixture-window-px"

/// Search selection and Store access generation from one protected snapshot.
private struct Hit {
    let access: Object
    let card: Object
    func with(access changes: Object = [:], card cardChanges: Object = [:]) -> Hit {
        Hit(access: access.merging(changes) { $1 }, card: card.merging(cardChanges) { $1 })
    }
}

private func search(_ store: ProtectedStore, _ id: String, _ query: String) throws -> Object {
    try object(store.searchSources(spec:bytes(["ownerId":owner,"sourceIds":[id],"query":query,"limit":8,"includeSamples":true])))
}

private func find(_ store: ProtectedStore, _ id: String, _ query: String) throws -> Hit {
    let found = try search(store,id,query)
    let cards = try needed((found["result"] as? Object)?["cards"] as? [Object],"search cards for \(id)")
    try require(cards.count == 1 && cards[0]["sourceId"] as? String == id,"exact protected search hit \(id)")
    return Hit(access:try needed(found["originalAccess"] as? Object,"original access snapshot"),card:cards[0])
}

/// A synchronous validator can wait for a peer connection's asynchronous Source runtime.
private final class BlockingResult<T>: @unchecked Sendable { var value: Result<T, Error>? }
private func blocking<T: Sendable>(_ operation: @escaping @Sendable () async throws -> T) throws -> T {
    let box = BlockingResult<T>(), done = DispatchSemaphore(value:0)
    Task.detached {
        do { box.value = .success(try await operation()) } catch { box.value = .failure(error) }
        done.signal()
    }
    guard done.wait(timeout:.now() + 30) == .success, let value = box.value else { throw ProbeError.expected("peer mutation timed out") }
    return try value.get()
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

    private static func mutate(_ store: ProtectedStore, _ source: Object, _ kind: String,
                               changes: Object = [:]) async throws -> Object {
        let clock = Clock(); clock.at(3000)
        let id = try needed(source["id"] as? String,"source ID")
        let epoch = try needed(source["sourceEpoch"] as? UInt64,"source epoch")
        let run = "fixture-\(kind)-\(id)-\(UUID().uuidString.prefix(8))", generation = try store.generation()
        let ports = MemoedSourceStorePorts(store:store,sourceID:id,generation:generation,missingSourceEpoch:epoch,clock:clock.now,
                                          original:{ try store.stagedOriginal(handle:$0) })
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:ports,journal:try store.journal(runID:run,sourceID:id,generation:generation),
                                    engine:.source,clockDomain:clockDomain,clock:clock.now)
        var mutation = changes
        mutation["type"] = kind
        mutation["source"] = source
        if kind != "ingest" { mutation["recordedAtMs"] = 1794691000125 }
        _ = try await runtime.start(spec:bytes(["runId":run,"clockDomain":clockDomain,"startedAtMs":3000,"stopAtMs":5000,"mutation":mutation]))
        return try object(needed(await runtime.run(),"Source view"))
    }

    private struct CapturedEvent {
        let descriptor: Object
        let raw: Data
        let manifest: Object
    }

    /// Saves an event-only ContextSet through the real Collection Core and the claimed Store effect.
    private static func captureEvent(_ store: ProtectedStore, _ id: String) async throws -> CapturedEvent {
        let clock = Clock(), acquisition = InputAcquisition(clock), generation = try store.generation()
        let ports = MemoedCollectionStorePorts(store:store,contextID:id,generation:generation,acquisition:acquisition) { _ in
            throw ProbeError.expected("event-only Collection requested media bytes")
        }
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:ports,journal:try store.collectionJournal(contextID:id,generation:generation),
                                    engine:.collection,clockDomain:eventClock,clock:clock.now)
        _ = try await runtime.start(spec:bytes(["runId":id,"ownerId":owner,"clockDomain":eventClock,"pressedAtMs":1000,"stopAtMs":10000,
                                                "scopeDigest":"fixture-input-only","permissionEpoch":9,"targets":[eventTarget],
                                                "audioAllowed":false,"imagesAllowed":false,"eventsAllowed":true]))
        clock.at(2000); _ = try await runtime.send(event:bytes(["type":"tick"])); _ = try await runtime.run()
        for (action,observed,lower,upper,x,y,ticks) in [("down",2150,2144,2149,-12,34,"9890000123"),("move",2180,2170,2179,-11,35,"9920000123"),
                                                         ("up",2200,2196,2199,-10,35,"9940000123")] {
            clock.at(UInt64(observed))
            let timing: Object = ["rawClockDomain":rawEventClock,"rawTicks":ticks,"rawUnit":"ns","mappingId":"fixture-input-map",
                                  "mappedClockDomain":eventClock,"verified":true,"lowerMs":lower,"upperMs":upper]
            _ = try await runtime.send(event:bytes(["type":"input_observed","input":["eventId":"fixture-" + action,"gestureId":"fixture-gesture",
                "action":action,"routing":"pass_through","targetId":eventTarget,"x":x,"y":y,"coordinateSpace":eventCoordinates,"timing":timing]]))
        }
        clock.at(3000); _ = try await runtime.send(event:bytes(["type":"release"]))
        let view = try object(needed(await runtime.run(),"event Collection view"))
        let commands = await acquisition.commands
        try require(view["saved"] as? Bool == true && commands == 2,"event-only Collection saved \(view["phase"] ?? "missing")")
        let descriptor = try object(needed(store.contextOriginal(contextID:id),"event manifest marker"))
        let raw = try needed(store.stagedOriginal(handle:needed(descriptor["handle"] as? String,"manifest handle")),"protected manifest")
        let manifest = try object(raw)
        let admissions = try needed(manifest["admissions"] as? Object,"manifest admissions")
        try require((manifest["events"] as? [Object])?.count == 2 && admissions["event:fixture-move"] == nil &&
                    (manifest["audio"] as? [Object])?.isEmpty == true && (manifest["images"] as? [Object])?.isEmpty == true &&
                    descriptor["sha256"] as? String == hash(raw),"event-only protected manifest")
        return CapturedEvent(descriptor:descriptor,raw:raw,manifest:manifest)
    }

    private static func eventSelection(_ changes: Object = [:]) -> Object {
        ["eventId":"fixture-down","targetId":eventTarget,"coordinateSpace":eventCoordinates,"rawClockDomain":rawEventClock,
         "clockDomain":eventClock,"startMs":144,"endMs":149].merging(changes) { $1 }
    }

    private static func eventSource(_ template: Object, _ id: String, original: Object, selection: Object) throws -> Object {
        var source = template, content = try needed(template["content"] as? Object,"Source content")
        source["id"] = id; source["kind"] = "capture"; source["origin"] = "own_capture"; source["original"] = original
        content["method"] = "observed_input"; content["methodVersion"] = "fixture-input-v1"
        content["body"] = "입력 이벤트"; content["originalSha256"] = original["sha256"]
        content["anchor"] = ["kind":"context_event","selection":selection]
        source["content"] = content
        return source
    }

    private static func ingestEvent(_ store: ProtectedStore, _ template: Object, _ id: String,
                                    selection: Object = eventSelection()) async throws -> CapturedEvent {
        let captured = try await captureEvent(store,id)
        let view = try await mutate(store,eventSource(template,id,original:captured.descriptor,selection:selection),"ingest")
        try require(view["saved"] as? Bool == true && view["indexed"] as? Bool == true,"index observed input \(id)")
        return captured
    }

    private static func openEvent(_ store: ProtectedStore, _ hit: Hit) throws -> Object {
        let envelope = try object(store.openContextEventOriginal(access:bytes(hit.access),card:bytes(hit.card)))
        try require(envelope["ok"] as? Bool == true,"event open returned an access state")
        return try needed(envelope["result"] as? Object,"event open result")
    }

    private static func eventWithheld(_ store: ProtectedStore, _ hit: Hit, _ status: String) throws {
        let result = try openEvent(store,hit)
        try require(result["status"] as? String == status && result["target"] == nil && result["bytes"] == nil,
                    "event open expected \(status), received \(result["status"] ?? "missing")")
    }

    private static func openedEvent(_ store: ProtectedStore, _ hit: Hit, _ id: String, _ captured: CapturedEvent) throws -> Object {
        let result = try openEvent(store,hit)
        let target = try needed(result["target"] as? Object,"event target")
        let admissions = try needed(captured.manifest["admissions"] as? Object,"manifest admissions")
        let observed = try needed((captured.manifest["events"] as? [Object])?.first { $0["eventId"] as? String == "fixture-down" },"observed down")
        let expected: Object = ["eventId":"fixture-down","gestureId":"fixture-gesture","action":"down","routing":"pass_through",
                                "targetId":eventTarget,"x":-12,"y":34,"coordinateSpace":eventCoordinates,
                                "timing":["rawClockDomain":rawEventClock,"rawTicks":"9890000123","rawUnit":"ns","mappingId":"fixture-input-map",
                                          "mappedClockDomain":eventClock,"verified":true,"lowerMs":2144,"upperMs":2149]]
        let event = try needed(target["event"] as? Object,"returned observed input")
        try require(result["status"] as? String == "local" && result["bytes"] == nil && result.count == 2 &&
                    target["kind"] as? String == "context_event" && target["contextId"] as? String == id &&
                    target["admissionRevision"] as? Int == 4 && admissions["event:fixture-down"] as? Int == 4 &&
                    target["startMs"] as? Int == 144 && target["endMs"] as? Int == 149 &&
                    bytes(event) == bytes(observed) && bytes(event) == bytes(expected),"admitted event, relative timing or provenance")
        return target
    }

    private static func exerciseEvent(_ vectors: URL) async throws -> Object {
        let template = try needed(object(Data(contentsOf:vectors))["source"] as? Object,"Source fixture")
        let id = "fixture-event-exact", root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-event-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = Keys()
        let captured: CapturedEvent
        do {
            let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
            defer { try? writer.close() }
            try recover(writer)
            captured = try await ingestEvent(writer,template,id)
        }
        let store = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? store.close() }
        try recover(store)
        let hit = try find(store,id,"이벤트")
        let target = try openedEvent(store,hit,id,captured)
        try require(hit.card["matchOrigin"] as? String == "extraction" &&
                    (try search(store,id,"예약")["result"] as? Object)?["status"] as? String == "no_matches","observed input has no unrelated claim")
        var checks = ["reopened Store returns the Core-admitted down event, admission revision 4 and [144,149) without manifest bytes"]

        try eventWithheld(store,hit.with(access:["ownerId":"foreign-owner"]),"denied")
        try eventWithheld(store,hit.with(access:["generation":try store.generation() + 1]),"stale")
        try eventWithheld(store,hit.with(card:["sourceId":"unknown-event-source"]),"denied")
        checks.append("foreign owner, stale generation and unknown Source are withheld")

        let ordinary = root.appendingPathExtension("ordinary")
        defer { try? FileManager.default.removeItem(at:ordinary) }
        do {
            let imported = try ProtectedStore(root:ordinary,ownerID:owner,keys:keys)
            defer { try? imported.close() }
            try recover(imported)
            try imported.putOriginal(sourceID:id,handle:needed(captured.descriptor["handle"] as? String,"manifest handle"),bytes:captured.raw)
            let view = try await mutate(imported,eventSource(template,id,original:captured.descriptor,selection:eventSelection()),"ingest")
            try require(view["indexed"] as? Bool == true && imported.contextOriginal(contextID:id) == nil &&
                        imported.original(sourceID:id) == captured.raw,"ordinary staging keeps the same bytes without provenance")
            try eventWithheld(imported,find(imported,id,"이벤트"),"unverified_anchor")
        }
        checks.append("ordinary staging of the same manifest bytes has no ContextSet provenance and returns unverified_anchor")

        for (name,changes) in [("move",["eventId":"fixture-move","startMs":170,"endMs":179] as Object),("range",["startMs":145] as Object),
                               ("target",["targetId":"other-window"] as Object)] {
            let other = "fixture-event-" + name
            _ = try await ingestEvent(store,template,other,selection:eventSelection(changes))
            try eventWithheld(store,find(store,other,"이벤트"),"unverified_anchor")
        }
        checks.append("move, shifted range and another target are not admitted events")

        let bound = "fixture-event-binding"
        let boundCapture = try await captureEvent(store,bound)
        let foreign = Data("합성 일반 원본".utf8), foreignHandle = bound + "-ordinary"
        try store.putOriginal(sourceID:bound,handle:foreignHandle,bytes:foreign)
        let foreignOriginal: Object = ["sha256":hash(foreign),"bytes":foreign.count,"availability":"local","handle":foreignHandle]
        _ = try await mutate(store,eventSource(template,bound,original:foreignOriginal,selection:eventSelection()),"ingest")
        try require(store.contextOriginal(contextID:bound) != nil && boundCapture.descriptor["handle"] as? String != foreignHandle,"marker differs from Source original")
        do {
            _ = try openEvent(store,find(store,bound,"이벤트"))
            throw ProbeError.expected("a ContextSet marker opened for another Source original")
        } catch StoreError.authentication { }
        checks.append("a context_manifest marker that differs from the current Source original fails closed")

        let absent = "fixture-event-missing"
        let absentCapture = try await ingestEvent(store,template,absent)
        let blob = store.mediaURL(try needed(absentCapture.descriptor["handle"] as? String,"missing manifest handle"))
        let parked = blob.appendingPathExtension("parked")
        try FileManager.default.moveItem(at:blob,to:parked)
        try eventWithheld(store,find(store,absent,"이벤트"),"missing")
        try FileManager.default.moveItem(at:parked,to:blob)
        _ = try openedEvent(store,find(store,absent,"이벤트"),absent,absentCapture)
        checks.append("a removed protected manifest file returns missing and the restored file opens again")

        let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? writer.close() }
        try recover(writer)
        let corrected = try await mutate(writer,object(needed(writer.source(id),"current event Source")),"correct_text",
                                         changes:["body":"정정한 예약 완료 메모"])
        try require(corrected["indexed"] as? Bool == true,"peer correction indexed")
        try eventWithheld(store,hit,"stale")
        let current = try find(store,id,"예약")
        try require(current.card["matchOrigin"] as? String == "user_correction","corrected claim is attributed separately")
        _ = try openedEvent(store,current,id,captured)
        checks.append("a peer correction stales the old card while the corrected card opens the same admitted event")

        let revoked = "fixture-event-revoked"
        let revokedCapture = try await ingestEvent(store,template,revoked)
        let revokedHit = try find(store,revoked,"이벤트")
        _ = try openedEvent(store,revokedHit,revoked,revokedCapture)
        for (removed,action,snapshot,descriptor) in [(id,"delete",current,captured.descriptor),(revoked,"revoke",revokedHit,revokedCapture.descriptor)] {
            let view = try await mutate(writer,object(needed(writer.source(removed),"current removal Source")),action)
            try require(view["purged"] as? Bool == true,"durable event \(action)")
            try eventWithheld(store,snapshot,"denied")
            try require(store.contextOriginal(contextID:removed) == nil &&
                        store.stagedOriginal(handle:needed(descriptor["handle"] as? String,"removed handle")) == nil,"\(action) purged the manifest")
        }
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? reopened.close() }
        try recover(reopened)
        try eventWithheld(reopened,current,"denied")
        try eventWithheld(reopened,revokedHit,"denied")
        checks.append("delete and revoke return denied across connections and after reopening")
        return ["status":"passed","checks":checks,"contextId":id,"admissionRevision":target["admissionRevision"] as Any,
                "startMs":target["startMs"] as Any,"endMs":target["endMs"] as Any,"manifestSha256":hash(captured.raw)]
    }

    private struct CapturedWav {
        let descriptor: Object
        let raw: Data
        let first: Data
        let last: Data
    }

    /// Saves two acquired WAV chunks, [75,325) and [575,825), through the real Collection Core.
    private static func captureWav(_ store: ProtectedStore, _ id: String) async throws -> CapturedWav {
        let clock = Clock(), first = wav(32), last = wav(64), generation = try store.generation()
        let acquisition = Acquisition(clock), originals = Originals(first,last,fails:0)
        let ports = MemoedCollectionStorePorts(store:store,contextID:id,generation:generation,acquisition:acquisition,
                                              original:{ await originals.load($0) })
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:ports,journal:try store.collectionJournal(contextID:id,generation:generation),
                                    engine:.collection,clockDomain:clockDomain,clock:clock.now)
        _ = try await runtime.start(spec:bytes(spec(id)))
        clock.at(2000); _ = try await runtime.send(event:bytes(["type":"tick"])); _ = try await runtime.run()
        let started = try needed(await acquisition.start,"WAV start claim")
        for (name,raw,start,end) in [("chunk-first",first,2075,2325),("chunk-last",last,2575,2825)] {
            clock.at(UInt64(end + 1))
            let timing: Object = ["rawClockDomain":"fixture-pcm","rawTicks":String(start * 1_000_000),"rawUnit":"ns",
                                  "mappingId":"fixture-mapping","mappedClockDomain":clockDomain,"verified":true,"lowerMs":start,"upperMs":end]
            _ = try await runtime.send(event:bytes(["type":"audio_received","startEffectId":started,"asset":[
                "assetId":name,"handle":id + "-" + name,"sha256":hash(raw),"bytes":raw.count,"mimeType":"audio/wav","timing":timing]]))
        }
        clock.at(3000); _ = try await runtime.send(event:bytes(["type":"release"]))
        let view = try object(needed(await runtime.run(),"WAV Collection view"))
        try require(view["saved"] as? Bool == true,"WAV Collection saved \(view["phase"] ?? "missing")")
        let descriptor = try object(needed(store.contextOriginal(contextID:id),"WAV manifest marker"))
        let raw = try needed(store.stagedOriginal(handle:needed(descriptor["handle"] as? String,"manifest handle")),"protected WAV manifest")
        return CapturedWav(descriptor:descriptor,raw:raw,first:first,last:last)
    }

    private static func audioSource(_ template: Object, _ id: String, original: Object, startMs: Int, endMs: Int) throws -> Object {
        var source = template, content = try needed(template["content"] as? Object,"Source content")
        source["id"] = id; source["kind"] = "capture"; source["origin"] = "own_capture"; source["original"] = original
        content["purpose"] = "own_record"; content["method"] = "asr"; content["methodVersion"] = "fixture-asr-v1"
        content["body"] = "숙소 주차에 관한 합성 발언"; content["originalSha256"] = original["sha256"]
        content["anchor"] = ["kind":"audio","startMs":startMs,"endMs":endMs]
        source["content"] = content
        return source
    }

    private static func ingestWav(_ store: ProtectedStore, _ template: Object, _ id: String,
                                  startMs: Int = 75, endMs: Int = 325) async throws -> CapturedWav {
        let captured = try await captureWav(store,id)
        let view = try await mutate(store,audioSource(template,id,original:captured.descriptor,startMs:startMs,endMs:endMs),"ingest")
        try require(view["saved"] as? Bool == true && view["indexed"] as? Bool == true,"index acquired speech \(id)")
        return captured
    }

    private static func wavResult(_ opened: MediaOriginalResolution) throws -> Object {
        let envelope = try object(opened.response)
        try require(envelope["ok"] as? Bool == true,"WAV open returned an access state")
        return try needed(envelope["result"] as? Object,"WAV open result")
    }

    private static func wavWithheld(_ opened: MediaOriginalResolution, _ status: String) throws {
        let result = try wavResult(opened)
        try require(result["status"] as? String == status && result["target"] == nil && opened.original == nil,
                    "WAV open expected \(status), received \(result["status"] ?? "missing") and \(opened.original?.count ?? 0) bytes")
    }

    private static func wavTarget(_ opened: MediaOriginalResolution, asset: String, wav: Data, startMs: Int, endMs: Int) throws {
        let result = try wavResult(opened)
        let target = try needed(result["target"] as? Object,"WAV target")
        try require(result["status"] as? String == "local" && target["kind"] as? String == "context_audio" &&
                    target["assetId"] as? String == asset && target["clockDomain"] as? String == clockDomain &&
                    target["startMs"] as? Int == startMs && target["endMs"] as? Int == endMs && target.count == 5 &&
                    opened.original == wav,"exact acquired [\(startMs),\(endMs)) WAV")
    }

    private static func openWav(_ store: ProtectedStore, _ hit: Hit) throws -> MediaOriginalResolution {
        try store.openContextWavOriginal(access:bytes(hit.access),card:bytes(hit.card))
    }

    /// Opens with the real Core and a validator hook that sees the exact bytes passed to `audio_gate`.
    private static func openWav(_ store: ProtectedStore, _ hit: Hit, gate: @escaping (Data, Data) throws -> Data) throws -> MediaOriginalResolution {
        try store.resolveContextWavOriginal(access:bytes(hit.access),card:bytes(hit.card),processCore:MemoedNative.process) { request, raw in
            guard try object(request)["operation"] as? String == "audio_gate" else { return try MemoedNative.processOriginal(request,raw) }
            return try gate(request,raw)
        }
    }

    private static func exerciseWav(_ vectors: URL) async throws -> Object {
        let template = try needed(object(Data(contentsOf:vectors))["source"] as? Object,"Source fixture")
        let id = "fixture-wav-exact", root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-wav-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = Keys()
        let captured: CapturedWav
        do {
            let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
            defer { try? writer.close() }
            try recover(writer)
            captured = try await ingestWav(writer,template,id)
        }
        let store = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? store.close() }
        try recover(store)
        let hit = try find(store,id,"주차")
        try wavTarget(openWav(store,hit),asset:"chunk-first",wav:captured.first,startMs:75,endMs:325)
        let later = "fixture-wav-last"
        let laterCapture = try await ingestWav(store,template,later,startMs:575,endMs:825)
        try wavTarget(openWav(store,find(store,later,"주차")),asset:"chunk-last",wav:laterCapture.last,startMs:575,endMs:825)
        var checks = ["reopened Store returns the Core-selected chunk-first WAV for [75,325) and chunk-last for [575,825)"]

        try wavWithheld(openWav(store,hit.with(access:["generation":try store.generation() + 1])),"stale")
        try wavWithheld(openWav(store,hit.with(access:["ownerId":"foreign-owner"])),"denied")
        let partial = "fixture-wav-partial"
        _ = try await ingestWav(store,template,partial,startMs:76,endMs:325)
        try wavWithheld(openWav(store,find(store,partial,"주차")),"unverified_anchor")
        checks.append("stale generation, foreign owner and a partially overlapping interval return no bytes")

        let ordinary = "ordinary-context-import", ordinaryWav = "ordinary-import-wav", ordinaryManifest = ordinary + "-manifest"
        var imported = try object(captured.raw)
        var audio = try needed(imported["audio"] as? [Object],"manifest audio")
        audio[0]["handle"] = ordinaryWav
        imported["contextId"] = ordinary; imported["audio"] = audio
        let importedRaw = try bytes(imported)
        try store.putOriginal(sourceID:ordinary,handle:ordinaryWav,bytes:captured.first)
        try store.putOriginal(sourceID:ordinary,handle:ordinaryManifest,bytes:importedRaw)
        let importedOriginal: Object = ["sha256":hash(importedRaw),"bytes":importedRaw.count,"availability":"local","handle":ordinaryManifest]
        _ = try await mutate(store,audioSource(template,ordinary,original:importedOriginal,startMs:75,endMs:325),"ingest")
        try require(store.contextOriginal(contextID:ordinary) == nil,"ordinary staging acquired ContextSet provenance")
        let ordinaryHit = try find(store,ordinary,"주차")
        try wavWithheld(openWav(store,ordinaryHit),"unverified_anchor")
        try wavWithheld(store.resolveContextWavOriginal(access:bytes(ordinaryHit.access),card:bytes(ordinaryHit.card),
                                                        processCore:MemoedNative.process) { _, _ in
            throw ProbeError.expected("ordinary staging reached the manifest or audio_gate")
        },"unverified_anchor")
        checks.append("ordinary staging of the same WAV and manifest bytes returns unverified_anchor before any original reaches Core")

        var gated = Data(), gatedSha = ""
        try wavWithheld(openWav(store,hit) { request, raw in
            gated = raw; gatedSha = hash(raw)
            var response = try object(MemoedNative.processOriginal(request,raw))
            var result = try needed(response["result"] as? Object,"audio_gate result")
            try require(result["sampleCount"] as? Int == 4000,"actual audio_gate counted the selected WAV")
            result["sampleCount"] = 3999; response["result"] = result
            return try bytes(response)
        },"unverified_anchor")
        try require(gatedSha == hash(captured.first) && gated.count == captured.first.count && gated.allSatisfy { $0 == 0 },
                    "audio_gate mismatch released the selected WAV")
        checks.append("an audio_gate sample count that differs from (endMs-startMs)*16 returns unverified_anchor and zeroes the WAV")

        let blob = store.mediaURL(id + "-chunk-first"), parked = blob.appendingPathExtension("parked")
        try FileManager.default.moveItem(at:blob,to:parked)
        try wavWithheld(openWav(store,hit),"missing")
        try FileManager.default.moveItem(at:parked,to:blob)
        checks.append("a removed protected member file returns missing")

        let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? writer.close() }
        try recover(writer)
        func during(_ hit: Hit, _ removed: String, _ action: String) throws -> (MediaOriginalResolution, Data) {
            var seen = Data()
            let opened = try openWav(store,hit) { request, raw in
                let response = try MemoedNative.processOriginal(request,raw)
                seen = raw
                try require(hash(raw) == hash(captured.first),"validator received the selected WAV")
                let durable = try blocking {
                    let source = try object(needed(writer.source(removed),"current WAV Source"))
                    let view = try await mutate(writer,source,action,changes:action == "correct_text" ? ["body":"정정한 합성 주차 발언"] : [:])
                    return view[action == "correct_text" ? "indexed" : "purged"] as? Bool == true
                }
                try require(durable,"durable peer \(action)")
                return response
            }
            return (opened,seen)
        }
        let (raced,racedBytes) = try during(hit,id,"correct_text")
        try wavWithheld(raced,"stale")
        try require(racedBytes.count == captured.first.count && racedBytes.allSatisfy { $0 == 0 },"stale WAV was not zeroed")
        let corrected = try find(store,id,"정정한")
        try require(corrected.card["matchOrigin"] as? String == "user_correction","search uses the current correction")
        try wavTarget(openWav(store,corrected),asset:"chunk-first",wav:captured.first,startMs:75,endMs:325)
        checks.append("a peer correction during audio_gate returns stale with zeroed bytes; the corrected card opens the same WAV")

        let (deleted,deletedBytes) = try during(corrected,id,"delete")
        try wavWithheld(deleted,"denied")
        try require(deletedBytes.allSatisfy { $0 == 0 } && store.contextOriginal(contextID:id) == nil &&
                    store.stagedOriginal(handle:id + "-chunk-first") == nil,"deletion during audio_gate purged and zeroed")
        let laterHit = try find(store,later,"주차")
        let revoked = try await mutate(writer,object(needed(writer.source(later),"current revoked Source")),"revoke")
        try require(revoked["purged"] as? Bool == true,"durable WAV revoke")
        try wavWithheld(openWav(store,laterHit),"denied")
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? reopened.close() }
        try recover(reopened)
        try wavWithheld(openWav(reopened,corrected),"denied")
        try wavWithheld(openWav(reopened,laterHit),"denied")
        try require(reopened.contextOriginal(contextID:later) == nil && reopened.stagedOriginal(handle:later + "-chunk-last") == nil,
                    "revoke purged the ContextSet")
        checks.append("deletion during audio_gate and revocation return denied with zeroed bytes, also after reopening")
        return ["status":"passed","checks":checks,"wavSha256":hash(captured.first),"samples":4000,"startMs":75,"endMs":325,
                "manifestSha256":hash(captured.raw)]
    }

    private static let screenPNG = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4nGPkEpH7L88izgDDLBz2nAwcLAiMIQAAbaoDEZjssB8AAAAASUVORK5CYII=")!

    /// Complete PNG containers with valid chunk CRCs that ImageIO still decodes as 4×3: a damaged deflate stream
    /// and a valid zlib stream holding a 4-byte raster.
    private static let damagedDeflatePNG = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4nAnkEpH7L88izgDDLBz2nAwcLAiMIQAAbaoDEZk8ragAAAAASUVORK5CYII=")!
    private static let shortRasterPNG = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC")!

    private struct CapturedScreen {
        let descriptor: Object
        let raw: Data
        let handle: String
    }

    /// Saves a region-selected screen frame acquired at [2300,2302] through the real Collection Core.
    private static func captureScreen(_ store: ProtectedStore, _ id: String, png: Data) async throws -> CapturedScreen {
        let clock = Clock(), generation = try store.generation(), handle = id + "-frame"
        let frame = try bytes(["assetId":"synthetic-frame","handle":handle,"sha256":hash(png),"bytes":png.count,"mimeType":"image/png",
                               "timing":["rawClockDomain":"fixture-os-frames","rawTicks":"2300000000","rawUnit":"ns",
                                         "mappingId":"fixture-frame-map","mappedClockDomain":clockDomain,"verified":true,
                                         "lowerMs":2300,"upperMs":2302]])
        let acquisition = ScreenAcquisition(clock,frame:frame)
        let ports = MemoedCollectionStorePorts(store:store,contextID:id,generation:generation,acquisition:acquisition) { requested in
            requested == handle ? png : nil
        }
        let runtime = MemoedRuntime(core:MemoedNative.process,ports:ports,journal:try store.collectionJournal(contextID:id,generation:generation),
                                    engine:.collection,clockDomain:clockDomain,clock:clock.now)
        _ = try await runtime.start(spec:bytes(["runId":id,"ownerId":owner,"clockDomain":clockDomain,"pressedAtMs":1000,"stopAtMs":10000,
                                                "scopeDigest":"fixture-screen-scope","permissionEpoch":5,"targets":[screenTarget],
                                                "audioAllowed":false,"imagesAllowed":true,"eventsAllowed":true]))
        clock.at(2000); _ = try await runtime.send(event:bytes(["type":"tick"])); _ = try await runtime.run()
        clock.at(2150); _ = try await runtime.send(event:bytes(["type":"set_region_mode","enabled":true]))
        for (at,action,x,y) in [(2200,"down",21,33),(2250,"up",25,36)] {
            clock.at(UInt64(at))
            let timing: Object = ["rawClockDomain":clockDomain,"rawTicks":String(at),"rawUnit":"ms","mappingId":"fixture-screen-map",
                                  "mappedClockDomain":clockDomain,"verified":true,"lowerMs":at,"upperMs":at]
            _ = try await runtime.send(event:bytes(["type":"input_observed","input":["eventId":"region-" + action,"gestureId":"synthetic-region",
                "action":action,"routing":"region_selection","targetId":screenTarget,"x":x,"y":y,"coordinateSpace":"fixture-screen-px",
                "timing":timing]]))
        }
        clock.at(2310); _ = try await runtime.run()
        clock.at(2500); _ = try await runtime.send(event:bytes(["type":"release"]))
        let view = try object(needed(await runtime.run(),"screen Collection view"))
        let frames = await acquisition.frames
        try require(view["saved"] as? Bool == true && frames == 1,"screen Collection saved \(view["phase"] ?? "missing") with \(frames) frames")
        let descriptor = try object(needed(store.contextOriginal(contextID:id),"screen manifest marker"))
        let raw = try needed(store.stagedOriginal(handle:needed(descriptor["handle"] as? String,"manifest handle")),"protected screen manifest")
        return CapturedScreen(descriptor:descriptor,raw:raw,handle:handle)
    }

    private static func screenSource(_ template: Object, _ id: String, original: Object, png: Data, atMs: Int = 300,
                                     frameSha256: String? = nil) throws -> Object {
        var source = template, content = try needed(template["content"] as? Object,"Source content")
        source["id"] = id; source["kind"] = "capture"; source["origin"] = "own_capture"; source["original"] = original
        content["purpose"] = "own_record"; content["method"] = "ocr"; content["methodVersion"] = "fixture-ocr-v1"
        content["body"] = "합성 화면 영역에 있는 기록"; content["originalSha256"] = original["sha256"]
        content["anchor"] = ["kind":"frame","atMs":atMs,"frameSha256":frameSha256 ?? hash(png)]
        source["content"] = content
        return source
    }

    private static func ingestScreen(_ store: ProtectedStore, _ template: Object, _ id: String, png: Data = screenPNG,
                                     atMs: Int = 300, frameSha256: String? = nil) async throws -> CapturedScreen {
        let captured = try await captureScreen(store,id,png:png)
        let source = try screenSource(template,id,original:captured.descriptor,png:png,atMs:atMs,frameSha256:frameSha256)
        let view = try await mutate(store,source,"ingest")
        try require(view["saved"] as? Bool == true && view["indexed"] as? Bool == true,"index acquired screen \(id)")
        return captured
    }

    private static func openPng(_ store: ProtectedStore, _ hit: Hit) throws -> MediaOriginalResolution {
        try store.openContextPngOriginal(access:bytes(hit.access),card:bytes(hit.card))
    }

    private static func openPng(_ store: ProtectedStore, _ hit: Hit,
                                verify: (Data, [String: Any]) throws -> [String: Any]?) throws -> MediaOriginalResolution {
        try store.resolveContextPngOriginal(access:bytes(hit.access),card:bytes(hit.card),processCore:MemoedNative.process,
                                            processOriginal:MemoedNative.processOriginal,verify:verify)
    }

    private static func pngTarget(_ opened: MediaOriginalResolution, png: Data = screenPNG) throws {
        let result = try wavResult(opened)
        let target = try needed(result["target"] as? Object,"screen target")
        let selection = try needed(target["selection"] as? Object,"capture selection")
        let pixels = try needed(target["pixelRange"] as? Object,"raster pixel range")
        let expectedSelection: Object = ["x":21,"y":33,"width":4,"height":3,"coordinateSpace":"fixture-screen-px"]
        let expectedPixels: Object = ["x":0,"y":0,"width":4,"height":3]
        try require(result["status"] as? String == "local" && target["kind"] as? String == "context_screen" &&
                    target["assetId"] as? String == "synthetic-frame" && target["targetId"] as? String == screenTarget &&
                    target["clockDomain"] as? String == clockDomain && target["acquiredStartMs"] as? Int == 300 &&
                    target["acquiredEndMs"] as? Int == 302 && bytes(selection) == bytes(expectedSelection) &&
                    bytes(pixels) == bytes(expectedPixels) && opened.original == png,
                    "exact selected screen PNG, capture selection and raster rectangle")
    }

    private static func pngWithheld(_ opened: MediaOriginalResolution, _ status: String) throws {
        let result = try wavResult(opened)
        try require(result["status"] as? String == status && result["target"] == nil && opened.original == nil,
                    "PNG open expected \(status), received \(result["status"] ?? "missing") and \(opened.original?.count ?? 0) bytes")
    }

    private static func exercisePng(_ vectors: URL) async throws -> Object {
        let template = try needed(object(Data(contentsOf:vectors))["source"] as? Object,"Source fixture")
        let id = "fixture-png-exact", root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-png-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = Keys()
        do {
            let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
            defer { try? writer.close() }
            try recover(writer)
            _ = try await ingestScreen(writer,template,id)
        }
        let store = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? store.close() }
        try recover(store)
        let hit = try find(store,id,"화면")
        let opened = try openPng(store,hit)
        try pngTarget(opened)
        let decoded = try needed(CGImageSourceCreateWithData(needed(opened.original,"returned PNG") as CFData,nil)
            .flatMap { CGImageSourceCreateImageAtIndex($0,0,nil) },"returned PNG decodes")
        try require(decoded.width == 4 && decoded.height == 3,"ImageIO decodes the 4×3 acquired raster")
        try wavWithheld(store.openContextWavOriginal(access:bytes(hit.access),card:bytes(hit.card)),"unverified_anchor")
        let eventResult = try object(store.openContextEventOriginal(access:bytes(hit.access),card:bytes(hit.card)))["result"] as? Object
        try require(eventResult?["status"] as? String == "unverified_anchor","the event opener does not open a frame member")
        var checks = ["reopened Store returns the exact 4×3 PNG with selection (21,33,4,3) and raster pixelRange (0,0,4,3) at [300,302]",
                      "WAV and event openers return unverified_anchor for the frame card"]

        for (name,png) in [("damaged-deflate",damagedDeflatePNG),("short-raster",shortRasterPNG)] {
            let decoded = try needed(CGImageSourceCreateWithData(png as CFData,nil).flatMap {
                CGImageSourceCreateThumbnailAtIndex($0,0,[kCGImageSourceCreateThumbnailFromImageAlways:true,
                                                          kCGImageSourceThumbnailMaxPixelSize:4] as CFDictionary)
            },"ImageIO tolerates the \(name) fixture")
            try require(decoded.width == 4 && decoded.height == 3,"ImageIO decodes the \(name) fixture as 4×3")
        }
        for (name,png,atMs) in [("shifted",screenPNG,301),("truncated",screenPNG.prefix(45),300),("missing-end",screenPNG.dropLast(12),300),
                                ("damaged-deflate",damagedDeflatePNG,300),("short-raster",shortRasterPNG,300)] {
            let other = "fixture-png-" + name
            _ = try await ingestScreen(store,template,other,png:Data(png),atMs:atMs)
            try pngWithheld(openPng(store,find(store,other,"화면")),"unverified_anchor")
        }
        let foreignHash = "fixture-png-frame-hash"
        _ = try await ingestScreen(store,template,foreignHash,frameSha256:String(repeating:"f",count:64))
        try pngWithheld(openPng(store,find(store,foreignHash,"화면")),"unverified_anchor")
        checks.append("a selection shifted to 301 ms, another frame hash, a truncated PNG and a PNG without IEND return unverified_anchor")
        checks.append("complete PNG containers with a damaged deflate stream or a short raster, which ImageIO decodes as 4×3, return unverified_anchor")

        try pngWithheld(openPng(store,hit.with(access:["generation":try store.generation() + 1])),"stale")
        try pngWithheld(openPng(store,hit.with(access:["ownerId":"foreign-owner"])),"denied")
        checks.append("stale generation and foreign owner return no bytes")

        let ordinary = "ordinary-screen-import"
        try store.putOriginal(sourceID:ordinary,handle:ordinary,bytes:screenPNG)
        let ordinaryOriginal: Object = ["sha256":hash(screenPNG),"bytes":screenPNG.count,"availability":"local","handle":ordinary]
        _ = try await mutate(store,screenSource(template,ordinary,original:ordinaryOriginal,png:screenPNG),"ingest")
        try require(store.contextOriginal(contextID:ordinary) == nil,"ordinary staging acquired screen provenance")
        let ordinaryHit = try find(store,ordinary,"화면")
        try pngWithheld(openPng(store,ordinaryHit),"unverified_anchor")
        try pngWithheld(openPng(store,ordinaryHit) { _, _ in throw ProbeError.expected("ordinary PNG reached original validation") },
                        "unverified_anchor")
        checks.append("ordinary staging of the same PNG bytes returns unverified_anchor before decoding")

        let writer = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? writer.close() }
        try recover(writer)
        func during(_ hit: Hit, _ removed: String, _ action: String) throws -> (MediaOriginalResolution, Data) {
            var seen = Data()
            let opened = try openPng(store,hit) { raw, target in
                let decoded = contextPngTarget(raw,target)
                try require(decoded != nil && raw == screenPNG,"ImageIO validated the selected PNG")
                seen = raw
                let durable = try blocking {
                    let source = try object(needed(writer.source(removed),"current screen Source"))
                    let view = try await mutate(writer,source,action,changes:action == "correct_text" ? ["body":"합성 화면 내용을 정정했습니다."] : [:])
                    return view[action == "correct_text" ? "indexed" : "purged"] as? Bool == true
                }
                try require(durable,"durable peer \(action)")
                return decoded
            }
            return (opened,seen)
        }
        let (raced,racedBytes) = try during(hit,id,"correct_text")
        try pngWithheld(raced,"stale")
        try require(racedBytes.count == screenPNG.count && racedBytes.allSatisfy { $0 == 0 },"stale PNG was not zeroed")
        let corrected = try find(store,id,"정정했습니다")
        try require(corrected.card["matchOrigin"] as? String == "user_correction","screen search uses the current correction")
        try pngTarget(openPng(store,corrected))
        checks.append("a peer correction after ImageIO validation returns stale with zeroed bytes; the corrected card opens the same PNG")

        let revokedID = "fixture-png-revoked"
        _ = try await ingestScreen(store,template,revokedID)
        let revokedHit = try find(store,revokedID,"화면")
        try pngTarget(openPng(store,revokedHit))
        let (deleted,deletedBytes) = try during(corrected,id,"delete")
        try pngWithheld(deleted,"denied")
        try require(deletedBytes.allSatisfy { $0 == 0 } && store.contextOriginal(contextID:id) == nil &&
                    store.stagedOriginal(handle:id + "-frame") == nil,"deletion during validation purged and zeroed")
        let revoked = try await mutate(writer,object(needed(writer.source(revokedID),"current revoked screen")),"revoke")
        try require(revoked["purged"] as? Bool == true,"durable PNG revoke")
        try pngWithheld(openPng(store,revokedHit),"denied")
        try store.close()
        let reopened = try ProtectedStore(root:root,ownerID:owner,keys:keys)
        defer { try? reopened.close() }
        try recover(reopened)
        try pngWithheld(openPng(reopened,corrected),"denied")
        try pngWithheld(openPng(reopened,revokedHit),"denied")
        try require(reopened.contextOriginal(contextID:revokedID) == nil && reopened.stagedOriginal(handle:revokedID + "-frame") == nil,
                    "revoke purged the screen ContextSet")
        checks.append("deletion during validation and revocation return denied with zeroed bytes, also after reopening")
        return ["status":"passed","checks":checks,"pngSha256":hash(screenPNG),"raster":[4,3],"selection":[21,33,4,3],
                "acquiredMs":[300,302]]
    }

    private static func run(_ vectors: URL, only: String? = nil) async throws -> Object {
        let host: Object = ["os":ProcessInfo.processInfo.operatingSystemVersionString,"sqlite":String(cString:sqlite3_libversion())]
        if only == "context-event" { return try await exerciseEvent(vectors).merging(host) { $1 } }
        if only == "context-wav" { return try await exerciseWav(vectors).merging(host) { $1 } }
        if only == "context-png" { return try await exercisePng(vectors).merging(host) { $1 } }
        if only == "same-runtime" { return try await exercise(vectors,beforeOutcome:true,sameRuntime:"same-run") }
        if only == "mixed" { return try await mixed() }
        let outcomes = try await [exercise(vectors,beforeOutcome:true),exercise(vectors,beforeOutcome:false)]
        let same = try await [exercise(vectors,beforeOutcome:true,sameRuntime:"same-run"),
                              exercise(vectors,beforeOutcome:true,sameRuntime:"same-refresh")]
        return ["status":"passed","outcomes":outcomes,"sameRuntime":same,"mixed":try await mixed(),
                "contextEvent":try await exerciseEvent(vectors),"contextWav":try await exerciseWav(vectors),
                "contextPng":try await exercisePng(vectors),"os":ProcessInfo.processInfo.operatingSystemVersionString,
                "sqlite":String(cString:sqlite3_libversion())]
    }

    static func main() async throws {
        #if os(iOS)
        let vectors = try needed(Bundle.main.url(forResource:"store-vectors",withExtension:"json"),"bundled vectors")
        let result: Object
        do { result = try await run(vectors,only:CommandLine.arguments.dropFirst().first) }
        catch { result = ["status":"failed","error":String(describing:error)] }
        try bytes(result).write(to:URL.documentsDirectory.appendingPathComponent("result.json"),options:.atomic)
        #else
        let result = try await run(URL(fileURLWithPath:CommandLine.arguments[1]),only:CommandLine.arguments.dropFirst(2).first)
        FileHandle.standardOutput.write(try bytes(result) + Data([10]))
        #endif
    }
}
