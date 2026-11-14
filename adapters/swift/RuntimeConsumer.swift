import Foundation

private func encode(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) }
private func object(_ data: Data) throws -> [String: Any] { try JSONSerialization.jsonObject(with: data) as! [String: Any] }
private actor SyntheticJournal: MemoedJournal {
    var saved: Data?, claims = Set<String>(), outcomes = [Data]()
    var rejectCommit = false
    init(rejectCommit: Bool = false) { self.rejectCommit = rejectCommit }
    func commit(expectedRevision: UInt64, result: Data) throws -> Bool {
        let revision = try saved.map { (try object($0)["state"] as! [String: Any])["revision"] as! UInt64 } ?? 0
        guard !rejectCommit, revision == expectedRevision else { return false }
        saved = result; return true
    }
    func claim(effectID: String) -> Bool { claims.insert(effectID).inserted }
    func recordOutcome(effect: Data, event: Data) { outcomes.append(event) }
    func load(runID: String) -> Data? { saved }
    func outcomeCount() -> Int { outcomes.count }
}
private actor SyntheticPorts: MemoedPorts {
    var calls = 0
    var epoch = 1, observedAt = 1100
    func setAuthority(epoch: Int, observedAt: Int) { self.epoch = epoch; self.observedAt = observedAt }
    let lostReservation: Bool
    init(lostReservation: Bool = false) { self.lostReservation = lostReservation }
    func authority() throws -> Data {
        try encode(["ownerId": "synthetic-owner", "scopeDigest": "synthetic-scope-1", "epoch": epoch,
                    "sourceRevision": 1, "cloudAi": true, "sync": false, "share": false,
                    "deleted": false, "observedAtMs": observedAt, "leaseGeneration": 1,
                    "serverSequence": 1, "sourceVersions": []] as [String: Any])
    }
    func execute(effect: Data) throws -> Data {
        let e = try object(effect), id = e["id"] as! String
        switch e["kind"] as! String {
        case "refresh_authority": return try encode(["type": "authority_refreshed", "effectId": id])
        case "reserve_attempts":
            if lostReservation { throw MemoedRuntimeError.missingRun }
            return try encode(["type": "reservation_committed", "effectId": id, "receiptId": "synthetic-" + id])
        case "invoke_sdk":
            calls += 1
            let request = e["request"] as! [String: Any]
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
        case "cancel_operation": return try encode(["type": "cleanup_finished", "effectId": id, "success": true])
        default: throw MemoedRuntimeError.invalidJSON
        }
    }
    func sdkCalls() -> Int { calls }
}
@main struct RuntimeConsumer {
    static func main() async throws {
        let fixture = try object(Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
        for lost in [false, true] {
            let ports = SyntheticPorts(lostReservation: lost), journal = SyntheticJournal()
            let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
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
                let count = await journal.outcomeCount(); precondition(count == 7)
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
        let ports = SyntheticPorts(), journal = SyntheticJournal(rejectCommit: true)
        let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1100 })
        do {
            _ = try await runtime.start(spec: encode(fixture["spec"]!), configuration: encode(fixture["configuration"]!))
            fatalError("CAS conflict accepted")
        } catch MemoedRuntimeError.stateConflict { }
        let calls = await ports.sdkCalls(); precondition(calls == 0)
        print("Swift actor + actual Rust dylib: full task, lost ACK, restore/no replay, CAS rejection PASS (synthetic ports)")
    }
}
