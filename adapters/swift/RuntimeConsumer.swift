import Foundation
import CryptoKit

private func encode(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) }
private func object(_ data: Data) throws -> [String: Any] { try JSONSerialization.jsonObject(with: data) as! [String: Any] }
private actor SyntheticJournal: MemoedJournal {
    var saved: Data?, claims = Set<String>(), outcomes = [Data]()
    var completed = [String: Data]()
    var rejectCommit = false
    var crashOnCompletion = false
    init(rejectCommit: Bool = false) { self.rejectCommit = rejectCommit }
    func commit(expectedRevision: UInt64, result: Data) throws -> Bool {
        let revision = try saved.map { (try object($0)["state"] as! [String: Any])["revision"] as! UInt64 } ?? 0
        guard !rejectCommit, revision == expectedRevision else { return false }
        let state = try object(result)["state"] as! [String: Any]
        guard state["revision"] as? UInt64 == expectedRevision + 1 else { return false }
        if crashOnCompletion && (state["ledger"] as! [String: Any])["committed"] as? Int == 1 {
            crashOnCompletion = false; throw MemoedRuntimeError.busy
        }
        saved = result; return true
    }
    func claim(effectID: String, expectedRevision: UInt64) throws -> Bool {
        guard let saved, let state=try object(saved)["state"] as? [String:Any],
              state["revision"] as? UInt64 == expectedRevision,
              (state["pending"] as? [String:Any])?["id"] as? String == effectID else { return false }
        return claims.insert(effectID).inserted
    }
    func recordOutcome(effect: Data, event: Data) throws {
        let e = try object(effect)
        completed[(e["id"] as! String) + "|" + (e["kind"] as! String)] = event
        outcomes.append(event)
    }
    func loadOutcome(effectID: String, kind: String) -> Data? { completed[effectID + "|" + kind] }
    func load(runID: String) -> Data? { saved }
    func outcomeCount() -> Int { outcomes.count }
    func crashNextCompletion() { crashOnCompletion = true }
}
private actor SyntheticPorts: MemoedPorts {
    var calls = 0
    var epoch = 1, observedAt = 1100
    func setAuthority(epoch: Int, observedAt: Int) { self.epoch = epoch; self.observedAt = observedAt }
    let lostReservation: Bool
    let inputTokens: Int?
    init(lostReservation: Bool = false, inputTokens: Int? = nil) { self.lostReservation = lostReservation; self.inputTokens = inputTokens }
    func authority() throws -> Data {
        try encode(["ownerId": "synthetic-owner", "scopeDigest": "synthetic-scope-1", "epoch": epoch,
                    "sourceRevision": 1, "cloudAi": true, "sync": false, "share": false,
                    "deleted": false, "observedAtMs": observedAt, "leaseGeneration": 1,
                    "serverSequence": 1, "sourceVersions": []] as [String: Any])
    }
    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        let e = try object(effect), id = e["id"] as! String
        switch e["kind"] as! String {
        case "refresh_authority": return try encode(["type": "authority_refreshed", "effectId": id])
        case "reserve_attempts":
            if lostReservation { throw MemoedRuntimeError.missingRun }
            return try encode(["type": "reservation_committed", "effectId": id, "receiptId": "synthetic-" + id])
        case "measure_input":
            let request = e["request"] as! [String: Any]
            let profile = request["modelProfile"] as! [String: Any], payload = request["payload"] as! [String: Any]
            let measurement: [String: Any] = ["method":"firebase_cloud_count_tokens", "sdkVersion":request["sdkVersion"]!,
                "modelId":profile["cloudModel"]!, "modelConfigDigest":profile["configDigest"]!, "payloadSha256":payload["sha256"]!,
                "mediaSha256":NSNull(), "totalTokens":inputTokens ?? 1, "startedAtMs":1100, "finishedAtMs":1100,
                "completeEnvelope":true, "responseSha256":String(repeating:"a", count:64)]
            return try encode(["type":"input_measured", "effectId":id, "measurements":[measurement]])
        case "invoke_sdk":
            let request = e["request"] as! [String: Any]
            calls += 1
            let output: [String: Any] = e["task"] as? String == "plan"
                ? ["type": "plan", "steps": []]
                : ["type": "explain", "claim": ["placeId": NSNull(), "visited": false, "sources": []]]
            return try encode(["type": "sdk_completed", "effectId": id, "request": request,
                               "provenance": "in_cloud", "observedLocal": 0, "observedCloud": 1,
                               "verifiedUnused": 0, "finishReason": "stop", "output": output,
                               "observation": ["sdkVersion": "13.3.0", "modelId": "gemini-3.5-flash-lite",
                                               "startedAtMs": request["dispatchedAtMs"]!, "finishedAtMs": 1100,
                                               "traceId": id, "usage": NSNull()]])
        case "commit_artifact": return try encode(["type": "host_completed", "effectId": id, "success": true, "receiptId": id, "records": []])
        case "cancel_operation", "release_reservation": return try encode(["type": "cleanup_finished", "effectId": id, "success": true])
        default: throw MemoedRuntimeError.invalidJSON
        }
    }
    func sdkCalls() -> Int { calls }
}
private actor SyntheticCollectionPorts: MemoedPorts {
    let fixture: Data
    private var executed=0
    init(_ fixture:Data) {self.fixture=fixture}
    func authority() throws -> Data {try encode(object(fixture)["authority"]!)}
    func count()->Int {executed}
    func execute(effect:Data,context:MemoedExecutionContext) throws -> Data {
        let e=try object(effect);let kind=e["kind"] as! String;executed+=1
        guard ["start_acquisition","capture_frame","stop_acquisition","store_context"].contains(kind) else {throw MemoedRuntimeError.invalidCoreResponse}
        if kind=="store_context" {
            let text=e["manifestJson"] as! String
            let digest=SHA256.hash(data:Data(text.utf8)).map{String(format:"%02x",$0)}.joined()
            guard digest==e["manifestSha256"] as? String,
                  (try JSONSerialization.jsonObject(with:Data(text.utf8)) as! NSDictionary).isEqual(to:e["manifest"] as! [AnyHashable:Any]) else {throw MemoedRuntimeError.invalidCoreResponse}
        }
        if kind=="capture_frame" {return try encode(["type":"frame_received","effectId":e["id"]!,"asset":object(fixture)["frameAsset"]!])}
        return try encode(["type":"command_completed","effectId":e["id"]!,"success":true,"receiptId":"synthetic-os-or-store-receipt"])
    }
}
@main struct RuntimeConsumer {
    static func main() async throws {
        let fixture = try object(Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
        for lost in [false, true] {
            let ports = SyntheticPorts(lostReservation: lost), journal = SyntheticJournal()
            let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
            _ = try await runtime.send(event: encode(["type":"tick"]))
            guard try object(await runtime.snapshot()!)["state"].map({ ($0 as! [String:Any])["revision"] as! UInt64 }) == 1, await ports.sdkCalls() == 0 else { throw MemoedRuntimeError.invalidJSON }
            _ = try await runtime.run()
            let result = try object(await runtime.snapshot()!)
            let state = result["state"] as! [String: Any], ledger = state["ledger"] as! [String: Any]
            if lost {
                precondition(state["reason"] as? String == "host_reservation_unknown")
                precondition(ledger["unknown"] as? Int == 1)
                let calls = await ports.sdkCalls(); precondition(calls == 0)
            } else {
                precondition(state["status"] as? String == "completed")
                let calls = await ports.sdkCalls(); precondition(calls == 2)
                let count = await journal.outcomeCount(); precondition(count == 9)
                let restored = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
                try await restored.restore(runID: "synthetic-goal-1")
                _ = try await restored.run()
                let after = await ports.sdkCalls(); precondition(after == 2)
                await ports.setAuthority(epoch: 1, observedAt: 100000)
                let fresh = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 100000 })
                let freshView = try object(await fresh.restore(runID: "synthetic-goal-1"))
                precondition(freshView["status"] as? String == "completed")
                precondition(freshView["verifiedAtMs"] as? Int == 100000)
                await ports.setAuthority(epoch: 2, observedAt: 100000)
                let hidden = try object(await fresh.refresh())
                precondition(hidden["status"] as? String == "invalidated")
                precondition(hidden["artifact"] is NSNull)
                let stillTwo = await ports.sdkCalls(); precondition(stillTwo == 2)

            }
        }
        for tokens in [1, 99999] {
            let ports = SyntheticPorts(inputTokens: tokens), journal = SyntheticJournal()
            let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
            let view = try object(await runtime.run()!)
            precondition(view["status"] as? String == (tokens == 1 ? "completed" : "failed"))
            let calls = await ports.sdkCalls(); precondition(calls == (tokens == 1 ? 2 : 0))
            let count = await journal.outcomeCount(); precondition(count == (tokens == 1 ? 9 : 2))
        }
        do {
            let ports = SyntheticPorts(), journal = SyntheticJournal()
            let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
            _ = try await runtime.step(); _ = try await runtime.step(); _ = try await runtime.step()
            await journal.crashNextCompletion()
            do { _ = try await runtime.step(); fatalError("Crash was not injected") } catch MemoedRuntimeError.busy { }
            let restored = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
            _ = try await restored.restore(runID: "synthetic-goal-1")
            let view = try object(await restored.run()!)
            precondition(view["status"] as? String == "completed")
            let calls = await ports.sdkCalls(); precondition(calls == 2)
            let count = await journal.outcomeCount(); precondition(count == 9)
        }
        let ports = SyntheticPorts(), journal = SyntheticJournal(rejectCommit: true)
        let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
        do {
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
            fatalError("CAS conflict accepted")
        } catch MemoedRuntimeError.stateConflict { }
        let calls = await ports.sdkCalls(); precondition(calls == 0)
        do {
            let collectionURL=URL(fileURLWithPath:CommandLine.arguments[1]).deletingLastPathComponent().appendingPathComponent("collection.json")
            let data=try Data(contentsOf:collectionURL);let f=try object(data)
            let journal=SyntheticJournal();let ports=SyntheticCollectionPorts(data)
            let missingClock=MemoedRuntime(core:MemoedNative.process,ports:ports,journal:SyntheticJournal(),engine:.collection,clockDomain:"host-monotonic")
            do {_=try await missingClock.start(spec:encode(f["spec"]!));fatalError("COLLECTION_MISSING_CLOCK_ACCEPTED")}catch{}
            let r=MemoedRuntime(core:MemoedNative.process,ports:ports,journal:journal,engine:.collection,clockDomain:"host-monotonic",clock:{2300})
            _=try await r.start(spec:encode(f["spec"]!));_=try await r.run()
            let before=await ports.count();precondition(before==0)
            _=try await r.send(event:encode(["type":"tick"]));_=try await r.run()
            _=try await r.send(event:encode(["type":"request_frame","targetId":"synthetic-window"]));_=try await r.run()
            _=try await r.send(event:encode(["type":"release"]));let view=try object(await r.run()!)
            precondition(view["phase"] as? String=="saved" && view["imageCount"] as? Int==1)
            let restored=MemoedRuntime(core:MemoedNative.process,ports:ports,journal:journal,engine:.collection,clockDomain:"host-monotonic",clock:{3000})
            _=try await restored.restore(runID:"synthetic-collection");_=try await restored.run()
            let count=await ports.count();precondition(count==4)
            print("Swift shared collection pump + actual Rust: hold/no early OS, one frame, release/drain/Store ACK, saved restore/no replay PASS; synthetic OS/Store, SDK0")
        }
        print("Swift actor + actual Rust dylib: full task, lost ACK, restore/no replay, recorded outcome crash recovery, CAS rejection PASS (synthetic ports)")
    }
}
