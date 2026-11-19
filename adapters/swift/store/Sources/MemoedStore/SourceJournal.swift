import Foundation

func tombstoneJournal(_ result: Object, _ sourceID: String) -> Bool {
    func source(_ s: Object?) -> Bool {
        guard let s, s["id"] as? String == sourceID, removed(s) else { return false }
        return ["original","content","correction","sourceDeclaredAt"].allSatisfy { s[$0] == nil || s[$0] is NSNull }
    }
    func effect(_ e: Object?) -> Bool {
        guard let e else { return true }
        switch e["kind"] as? String {
        case "query_receipt": return true
        case "commit_source":
            guard source(e["source"] as? Object), let exact = e["sourceJson"] as? String,
                  source(try? json(Data(exact.utf8))), let o = e["outbox"] as? Object, let p = o["projection"] as? Object else { return false }
            return p["searchKey"] as? String == "" && p["indexable"] as? Bool == false
        case "apply_index":
            guard let p = e["projection"] as? Object else { return false }
            return e["sourceId"] as? String == sourceID && e["removeOriginal"] as? Bool == true && p["searchKey"] as? String == "" && p["indexable"] as? Bool == false
        default: return false
        }
    }
    guard let state = result["state"] as? Object, source(state["source"] as? Object) else { return false }
    let commands = (state["outbox"] as? [Object] ?? []).compactMap { $0["effect"] as? Object }
    return [state["pending"] as? Object,state["uncertain"] as? Object,state["retry"] as? Object,result["effect"] as? Object].allSatisfy(effect)
        && (commands + (result["effects"] as? [Object] ?? [])).allSatisfy { effect($0) }
}

func journalEffects(_ result: Object) -> [Object] {
    let s = result["state"] as? Object ?? [:]
    return [s["pending"] as? Object,s["uncertain"] as? Object,s["retry"] as? Object,result["effect"] as? Object].compactMap { $0 }
        + (result["effects"] as? [Object] ?? []) + (s["outbox"] as? [Object] ?? []).compactMap { $0["effect"] as? Object }
}
func deletionReceipt(_ e: Object) throws -> Object? {
    let receiptID = "r:" + hash(Data(try text(e["idempotencyKey"]).utf8))
    switch e["kind"] as? String {
    case "commit_source": return ["kind":"source_committed","sourceSha256":e["sourceSha256"] as Any,"outboxSha256":e["outboxSha256"] as Any,"version":(e["outbox"] as! Object)["version"] as Any,"receiptId":receiptID]
    case "apply_index": return ["kind":"index_applied","projectionSha256":e["projectionSha256"] as Any,"version":e["version"] as Any,"receiptId":receiptID,"purgedScopes":e["purgeScopes"] as Any]
    default: return nil
    }
}
func controlOutcome(_ record: Object,_ effects: [String:Object],_ receipts: [String:Object]) -> Bool {
    guard let e = record["effect"] as? Object,let event = record["event"] as? Object,let id = e["id"] as? String,same(effects[id],e),event["effectId"] as? String == id else { return false }
    let query = e["kind"] as? String == "query_receipt"
    if query && same(event,["type":"receipt_absent","effectId":id]) { return true }
    guard let key = e[query ? "targetKey" : "idempotencyKey"] as? String,let receipt = receipts[key] else { return false }
    return same(event,["type":query ? "receipt_found" : "receipt","effectId":id,"receipt":receipt])
}

enum JournalScope: Sendable {
    case source, collection

    func owns(_ state: Object, owner: String, run: String, source: String) -> Bool {
        guard let spec = state["spec"] as? Object, spec["ownerId"] as? String == owner,
              spec["runId"] as? String == run else { return false }
        switch self {
        case .source: return (state["source"] as? Object)?["id"] as? String == source
        case .collection: return run == source && state["source"] == nil && spec["audioAllowed"] is Bool
        }
    }
}

/// Structurally matches MemoedJournal; the Shell adds its nominal conformance
/// in StoreRuntime.swift so this package stays independent of Core/pump I/O.
public final class SourceJournal: @unchecked Sendable {
    let store: ProtectedStore; let runID: String; let sourceID: String; let generation: Int64
    private let scope: JournalScope
    init(store: ProtectedStore, runID: String, sourceID: String, generation: Int64, scope: JournalScope = .source) {
        self.store=store; self.runID=runID; self.sourceID=sourceID; self.generation=generation
        self.scope=scope
    }
    public func commit(expectedRevision: UInt64, result: Data) async throws -> Bool {
        guard expectedRevision <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
        return try store.journalOperation("commit",runID,sourceID,generation,["expected":expectedRevision,"result":json(result)],scope:scope) as? Bool ?? false
    }
    public func claim(effectID: String, expectedRevision: UInt64) async throws -> Bool {
        try store.journalOperation("claim",runID,sourceID,generation,["effectID":effectID,"expected":expectedRevision],scope:scope) as? Bool ?? false
    }
    public func recordOutcome(effect: Data, event: Data) async throws {
        _ = try store.journalOperation("recordOutcome",runID,sourceID,generation,["effect":json(effect),"event":json(event)],scope:scope)
    }
    public func load(runID: String) async throws -> Data? {
        guard runID == self.runID else { throw StoreError.invalidInput }
        return try store.journalOperation("load",runID,sourceID,generation,[:],scope:scope) as? Data
    }
    public func loadOutcome(effectID: String, kind: String) async throws -> Data? {
        try store.journalOperation("loadOutcome",runID,sourceID,generation,["effectID":effectID,"kind":kind],scope:scope) as? Data
    }
}

extension ProtectedStore {
    func putJournalOutcomeLocked(_ effectID: String, sourceID: String, generation: Int64?, effect: Object, event: Object) throws {
        let outcome: Object = ["effect":effect,"event":event]
        if let row = try stored("outcome",effectID) {
            guard row.source == sourceID, generation == nil || row.generation == generation,
                  same(try json(unseal(row)), outcome) else { throw StoreError.conflict }
            return
        }
        try put("outcome",effectID,source:sourceID,revision:1,payload:bytes(outcome))
    }

    func journalOperation(_ operation: String,_ runID: String,_ sourceID: String,_ generation: Int64,_ input: Object,
                          scope: JournalScope = .source) throws -> Any? {
        func owns(_ row: Row) -> Bool { row.source == sourceID && (scope == .source || row.generation == generation) }
        func perform() throws -> Any? {
            try checkGeneration(generation); let source = try sourceMetadataLocked(sourceID)?.value
            if let row = try stored("journal",runID), !owns(row) { throw StoreError.conflict }
            let saved = try object("journal",runID), marker = try tombstoneLocked(sourceID)
            let dead = marker != nil || source.map(removed) == true
            if let saved {
                guard let state = saved["state"] as? Object, scope.owns(state, owner: ownerID, run: runID, source: sourceID)
                else { throw StoreError.conflict }
            }
            if dead, let saved, !tombstoneJournal(saved,sourceID) { throw StoreError.removed }
            if operation == "load" { return try saved.map(bytes) }
            if operation == "commit" {
                guard let result = input["result"] as? Object, let state = result["state"] as? Object,
                      scope.owns(state, owner: ownerID, run: runID, source: sourceID) else { throw StoreError.invalidInput }
                let expected = try integer(input["expected"],zero:true), revision = try integer(state["revision"])
                guard revision == expected + 1 else { throw StoreError.invalidInput }
                if dead && !tombstoneJournal(result,sourceID) { throw StoreError.removed }
                let prior = try saved.map { try integer(($0["state"] as? Object)?["revision"]) } ?? 0
                if prior != expected { return false }
                if let saved, (saved["state"] as? Object)?["source"] is Object,
                   ((saved["state"] as? Object)?["source"] as? Object)?["id"] as? String != sourceID { throw StoreError.conflict }
                try put("journal",runID,source:sourceID,revision:revision,payload:bytes(result)); return true
            }
            let effect = input["effect"] as? Object
            let effectID = try text(input["effectID"] ?? effect?["id"])
            try opaque(effectID); guard effectID.hasPrefix(runID + ":") else { throw StoreError.invalidInput }
            if operation == "claim" {
                let expected = try integer(input["expected"])
                guard let state = saved?["state"] as? Object, try integer(state["revision"]) == expected,
                      (state["pending"] as? Object)?["id"] as? String == effectID else { return false }
                if let row = try stored("claim",effectID) { guard owns(row) else { throw StoreError.conflict }; return false }
                try put("claim",effectID,source:sourceID,revision:expected,payload:bytes(["runId":runID,"effect":state["pending"] as Any])); return true
            }
            if operation == "recordOutcome" {
                guard let effect, let event = input["event"] as? Object, event["effectId"] as? String == effectID else { throw StoreError.invalidInput }
                guard saved != nil, let row = try stored("claim",effectID), owns(row),
                      let claim = try object("claim",effectID), claim["runId"] as? String == runID, same(claim["effect"],effect) else { throw StoreError.conflict }
                if dead { guard let saved, tombstoneJournal(saved,sourceID) else { throw StoreError.removed } }
                if scope == .collection && effect["kind"] as? String == "store_context" &&
                    event["type"] as? String == "command_completed" && event["success"] as? Bool == true {
                    // Only the atomic ContextSet write can establish a successful StoreContext outcome.
                    guard let outcome = try stored("outcome",effectID), owns(outcome),
                          same(try json(unseal(outcome)), input) else { throw StoreError.conflict }
                    return nil
                }
                try putJournalOutcomeLocked(effectID, sourceID: sourceID, generation: scope == .collection ? generation : nil,
                                            effect: effect, event: event)
                return nil
            }
            if operation == "loadOutcome" {
                if let row = try stored("outcome",effectID), !owns(row) { throw StoreError.conflict }
                let old = try object("outcome",effectID)
                if let old { guard saved != nil, (old["effect"] as? Object)?["id"] as? String == effectID, (old["event"] as? Object)?["effectId"] as? String == effectID else { throw StoreError.conflict } }
                guard (old?["effect"] as? Object)?["kind"] as? String == input["kind"] as? String else { return nil }
                return try (old?["event"] as? Object).map(bytes)
            }
            throw StoreError.invalidInput
        }
        if operation == "load" || operation == "loadOutcome" { return try snapshot(checkingActiveKey:true,perform) }
        return try write(reserving:1,perform)
    }
}
