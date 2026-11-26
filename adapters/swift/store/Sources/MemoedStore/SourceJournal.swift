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
    case source, collection, workflow

    func kind(_ name: String) -> String {
        self == .workflow ? "workflow_" + name : name
    }

    func owns(_ state: Object, owner: String, run: String, source: String) -> Bool {
        guard let spec = state["spec"] as? Object, spec["ownerId"] as? String == owner,
              spec["runId"] as? String == run else { return false }
        switch self {
        case .source: return (state["source"] as? Object)?["id"] as? String == source
        case .collection: return run == source && state["source"] == nil && spec["audioAllowed"] is Bool
        case .workflow:
            return source == workflowRecordSource(run) && state["source"] == nil &&
                state["artifact"] is Object && spec["kind"] is String
        }
    }
}

private func workflowRecordSource(_ runID: String) -> String {
    "workflow:" + hash(Data(runID.utf8))
}

private func requestBindingID(_ requestKey: String) -> String {
    hash(Data(("memoed-workflow-request:" + requestKey).utf8))
}

private func requestKey(in state: Object) throws -> String? {
    guard let spec = state["spec"] as? Object else { throw StoreError.invalidInput }
    guard let candidate = spec["requestKey"] else { return nil }
    let key = try text(candidate)
    try opaque(key)
    guard key.utf8.count <= 128 else { throw StoreError.invalidInput }
    return key
}

private func workflowSources(in state: Object, analysisSourceID: String? = nil) throws -> [String] {
    guard let spec = state["spec"] as? Object, let scope = spec["scope"] as? Object,
          let values = scope["sourceVersions"] as? [Object], values.count <= 128 else { throw StoreError.invalidInput }
    var ids = try values.map { value in
        let id = try text(value["sourceId"])
        try opaque(id)
        return id
    }
    guard Set(ids).count == ids.count else { throw StoreError.invalidInput }
    // The source binding belongs to the Store, independently of the server's run/context ID.
    if let id = analysisSourceID {
        try opaque(id)
        guard spec["kind"] as? String == "capture", spec["analysisOnly"] as? Bool == true,
              spec["inputRef"] as? String == spec["runId"] as? String, ids.isEmpty else { throw StoreError.invalidInput }
        ids.append(id)
    }
    return ids.sorted()
}

private func workflowLinkID(run: String, source: String) -> String {
    hash(Data((run + "/" + source).utf8))
}

/// Structurally matches MemoedJournal; the Shell adds its nominal conformance
/// in StoreRuntime.swift so this package stays independent of Core/pump I/O.
public final class SourceJournal: @unchecked Sendable {
    let store: ProtectedStore; let runID: String; let sourceID: String; let generation: Int64
    private let scope: JournalScope
    private let analysisSourceID: String?
    init(store: ProtectedStore, runID: String, sourceID: String, generation: Int64, scope: JournalScope = .source,
         analysisSourceID: String? = nil) {
        self.store=store; self.runID=runID; self.sourceID=sourceID; self.generation=generation
        self.scope=scope; self.analysisSourceID=analysisSourceID
    }
    public func commit(expectedRevision: UInt64, result: Data) async throws -> Bool {
        guard expectedRevision <= 9_007_199_254_740_991 else { throw StoreError.invalidInput }
        return try store.journalOperation("commit",runID,sourceID,generation,["expected":expectedRevision,"result":json(result)],scope:scope,analysisSourceID:analysisSourceID) as? Bool ?? false
    }
    public func claim(effectID: String, expectedRevision: UInt64) async throws -> Bool {
        try store.journalOperation("claim",runID,sourceID,generation,["effectID":effectID,"expected":expectedRevision],scope:scope,analysisSourceID:analysisSourceID) as? Bool ?? false
    }
    public func recordOutcome(effect: Data, event: Data) async throws {
        _ = try store.journalOperation("recordOutcome",runID,sourceID,generation,["effect":json(effect),"event":json(event)],scope:scope,analysisSourceID:analysisSourceID)
    }
    public func load(runID: String) async throws -> Data? {
        guard runID == self.runID else { throw StoreError.invalidInput }
        return try store.journalOperation("load",runID,sourceID,generation,[:],scope:scope,analysisSourceID:analysisSourceID) as? Data
    }
    public func loadOutcome(effectID: String, kind: String) async throws -> Data? {
        try store.journalOperation("loadOutcome",runID,sourceID,generation,["effectID":effectID,"kind":kind],scope:scope,analysisSourceID:analysisSourceID) as? Data
    }
}

extension ProtectedStore {
    public func mediaAnalysisRun(sourceID: String, generation: Int64) throws -> String? {
        try opaque(sourceID)
        return try snapshot(checkingActiveKey: true) {
            try checkGeneration(generation)
            guard let row = try stored("analysis_pointer", sourceID) else { return nil }
            guard row.source == sourceID, row.generation == generation else { throw StoreError.authentication }
            return try text(json(unseal(row))["runId"])
        }
    }

    public func mediaAnalysisRetryable(runID: String, sourceID: String, generation: Int64) throws -> Bool {
        try snapshot(checkingActiveKey: true) {
            try checkGeneration(generation)
            guard try workflowAnalysisSourceLocked(runID) == sourceID,
                  try object("analysis_pointer", sourceID)?["runId"] as? String == runID else { return false }
            return try object("workflow_journal", runID).map(Self.analysisRetryable) ?? false
        }
    }

    private static func analysisRetryable(_ saved: Object) -> Bool {
        guard let state = saved["state"] as? Object, let view = saved["view"] as? Object,
              let status = state["status"] as? String,
              ["failed", "deferred", "cancelled", "expired", "invalidated"].contains(status),
              view["status"] as? String == status, view["artifact"] is NSNull,
              view["cleanupRequired"] as? Bool == false, view["canReconcile"] as? Bool == false,
              ["pending", "cleanupTarget", "interruptedHostEffectId"].allSatisfy({ state[$0] == nil || state[$0] is NSNull }),
              (saved["effect"] == nil || saved["effect"] is NSNull), (saved["recoveryEffects"] as? [Any] ?? []).isEmpty,
              let ledger = state["ledger"] as? Object,
              ["unknown", "reserved", "cloudReserved"].allSatisfy({ (ledger[$0] as? Int) == 0 }),
              let reservations = state["reservations"] as? [Object] else { return false }
        return reservations.allSatisfy { ($0["unknown"] as? Int) == 0 && ($0["reserved"] as? Int) == 0 }
    }

    public func workflowJournal(runID: String, generation: Int64, analysisSourceID: String? = nil) throws -> SourceJournal {
        try opaque(runID)
        guard runID.utf8.count <= 128 else { throw StoreError.invalidInput }
        if let analysisSourceID { try opaque(analysisSourceID) }
        return SourceJournal(store: self, runID: runID, sourceID: workflowRecordSource(runID),
                             generation: generation, scope: .workflow, analysisSourceID: analysisSourceID)
    }

    /// A binding remains even when the dependent workflow is purged.
    public func workflowRun(requestKey: String, generation: Int64) throws -> String? {
        try opaque(requestKey)
        guard requestKey.utf8.count <= 128 else { throw StoreError.invalidInput }
        return try snapshot(checkingActiveKey: true) {
            try checkGeneration(generation)
            return try workflowBindingLocked(requestKey, generation: generation)
        }
    }

    private func workflowBindingLocked(_ key: String, generation: Int64) throws -> String? {
        guard let row = try stored("workflow_request", requestBindingID(key)) else { return nil }
        let binding = try json(unseal(row))
        let run = try text(binding["runId"])
        try opaque(run)
        guard row.source == workflowRecordSource(run), row.generation == generation,
              row.revision == 1, binding["requestKey"] as? String == key else { throw StoreError.authentication }
        return run
    }

    private func workflowAnalysisSourceLocked(_ run: String) throws -> String? {
        guard let row = try stored("workflow_started", run) else { return nil }
        let value = try json(unseal(row))
        guard row.source == workflowRecordSource(run), value["runId"] as? String == run else { throw StoreError.authentication }
        guard let id = value["analysisSourceId"] as? String else { return nil }
        try opaque(id)
        return id
    }

    func purgeWorkflowDependenciesLocked(_ sourceID: String) throws {
        for item in try rows("SELECT id FROM records WHERE kind='workflow_dependency' AND source=?", [sourceID]) {
            let id = try text(item[0])
            guard let link = try object("workflow_dependency", id) else { continue }
            let run = try text(link["runId"])
            try opaque(run)
            guard id == workflowLinkID(run: run, source: sourceID) else { throw StoreError.authentication }
            let workflowSource = workflowRecordSource(run)
            if let saved = try object("workflow_journal", run), let state = saved["state"] as? Object,
               try stored("workflow_journal", run)?.source == workflowSource {
                guard JournalScope.workflow.owns(state, owner: ownerID, run: run, source: workflowSource) else {
                    throw StoreError.authentication
                }
                for dependency in try workflowSources(in: state, analysisSourceID: workflowAnalysisSourceLocked(run)) {
                    try sql("DELETE FROM records WHERE kind='workflow_dependency' AND source=? AND id=?",
                            [dependency, workflowLinkID(run: run, source: dependency)])
                }
                try sql("DELETE FROM records WHERE source=? AND kind IN ('workflow_journal','workflow_claim','workflow_outcome')", [workflowSource])
            }
        }
    }

    func putJournalOutcomeLocked(_ effectID: String, sourceID: String, generation: Int64?, effect: Object, event: Object, kind: String = "outcome") throws {
        let outcome: Object = ["effect":effect,"event":event]
        if let row = try stored(kind,effectID) {
            guard row.source == sourceID, generation == nil || row.generation == generation,
                  same(try json(unseal(row)), outcome) else { throw StoreError.conflict }
            return
        }
        try put(kind,effectID,source:sourceID,revision:1,payload:bytes(outcome))
    }

    func journalOperation(_ operation: String,_ runID: String,_ sourceID: String,_ generation: Int64,_ input: Object,
                          scope: JournalScope = .source, analysisSourceID: String? = nil) throws -> Any? {
        func owns(_ row: Row) -> Bool { row.source == sourceID && (scope == .source || row.generation == generation) }
        func perform() throws -> Any? {
            try checkGeneration(generation)
            if let row = try stored(scope.kind("journal"),runID), !owns(row) { throw StoreError.conflict }
            let saved = try object(scope.kind("journal"),runID)
            let dead: Bool
            if scope == .workflow {
                dead = false
            } else {
                let source = try sourceMetadataLocked(sourceID)?.value
                dead = try tombstoneLocked(sourceID) != nil || source.map(removed) == true
            }
            if let saved {
                guard let state = saved["state"] as? Object, scope.owns(state, owner: ownerID, run: runID, source: sourceID)
                else { throw StoreError.conflict }
                if scope == .workflow {
                    guard try workflowAnalysisSourceLocked(runID) == analysisSourceID else { throw StoreError.conflict }
                    let keys = try workflowSources(in: state, analysisSourceID: analysisSourceID)
                    for id in keys {
                        if try tombstoneLocked(id) != nil { throw StoreError.removed }
                    }
                    if let key = try requestKey(in: state) {
                        guard try workflowBindingLocked(key, generation: generation) == runID else { throw StoreError.conflict }
                    }
                }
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
                if scope == .workflow {
                    let dependencies = try workflowSources(in: state, analysisSourceID: analysisSourceID)
                    let key = try requestKey(in: state)
                    if let previous = saved?["state"] as? Object {
                        guard key == (try requestKey(in: previous)),
                              dependencies == (try workflowSources(in: previous, analysisSourceID: analysisSourceID)) else { throw StoreError.conflict }
                    } else {
                        // A source purge may remove state after the first budget was set.
                        if let priorRun = try stored("workflow_started", runID) {
                            guard owns(priorRun), priorRun.revision == 1,
                                  try json(unseal(priorRun))["runId"] as? String == runID else {
                                throw StoreError.authentication
                            }
                            return false
                        }
                        if let key, try workflowBindingLocked(key, generation: generation) != nil { return false }
                        if let id = analysisSourceID {
                            guard let source = try sourceLocked(id), source["status"] as? String == "active",
                                  source["isSample"] as? Bool == false, source["origin"] as? String != "shared",
                                  (source["original"] as? Object)?["availability"] as? String == "local",
                                  source["content"] is NSNull, source["correction"] is NSNull else { throw StoreError.conflict }
                            let pointer = try stored("analysis_pointer", id)
                            if let pointer {
                                guard pointer.source == id, pointer.generation == generation,
                                      let previous = try object("workflow_journal", text(json(unseal(pointer))["runId"])),
                                      Self.analysisRetryable(previous) else { throw StoreError.conflict }
                            }
                            try put("analysis_pointer", id, source: id, revision: (pointer?.revision ?? 0) + 1,
                                    payload: bytes(["runId": runID]))
                        }
                        var started: Object = ["runId": runID]
                        if let analysisSourceID { started["analysisSourceId"] = analysisSourceID }
                        try put("workflow_started", runID, source: sourceID, revision: 1, payload: bytes(started))
                        for id in dependencies {
                            if try tombstoneLocked(id) != nil { throw StoreError.removed }
                            try put("workflow_dependency", workflowLinkID(run: runID, source: id), source: id,
                                    revision: 1, payload: bytes(["runId": runID]))
                        }
                        if let key {
                            try put("workflow_request", requestBindingID(key), source: sourceID, revision: 1,
                                    payload: bytes(["requestKey": key, "runId": runID]))
                        }
                    }
                }
                try put(scope.kind("journal"),runID,source:sourceID,revision:revision,payload:bytes(result)); return true
            }
            let effect = input["effect"] as? Object
            let effectID = try text(input["effectID"] ?? effect?["id"])
            try opaque(effectID); guard effectID.hasPrefix(runID + ":") else { throw StoreError.invalidInput }
            if operation == "claim" {
                let expected = try integer(input["expected"])
                guard let state = saved?["state"] as? Object, try integer(state["revision"]) == expected,
                      (state["pending"] as? Object)?["id"] as? String == effectID else { return false }
                if let row = try stored(scope.kind("claim"),effectID) { guard owns(row) else { throw StoreError.conflict }; return false }
                try put(scope.kind("claim"),effectID,source:sourceID,revision:expected,payload:bytes(["runId":runID,"effect":state["pending"] as Any])); return true
            }
            if operation == "recordOutcome" {
                guard let effect, let event = input["event"] as? Object, event["effectId"] as? String == effectID else { throw StoreError.invalidInput }
                guard saved != nil, let row = try stored(scope.kind("claim"),effectID), owns(row),
                      let claim = try object(scope.kind("claim"),effectID), claim["runId"] as? String == runID, same(claim["effect"],effect) else { throw StoreError.conflict }
                if dead { guard let saved, tombstoneJournal(saved,sourceID) else { throw StoreError.removed } }
                if scope == .collection && effect["kind"] as? String == "store_context" &&
                    event["type"] as? String == "command_completed" && event["success"] as? Bool == true {
                    // Only the atomic ContextSet write can establish a successful StoreContext outcome.
                    guard let outcome = try stored(scope.kind("outcome"),effectID), owns(outcome),
                          same(try json(unseal(outcome)), input) else { throw StoreError.conflict }
                    return nil
                }
                try putJournalOutcomeLocked(effectID, sourceID: sourceID, generation: scope == .source ? nil : generation,
                                            effect: effect, event: event, kind: scope.kind("outcome"))
                return nil
            }
            if operation == "loadOutcome" {
                if let row = try stored(scope.kind("outcome"),effectID), !owns(row) { throw StoreError.conflict }
                let old = try object(scope.kind("outcome"),effectID)
                if let old { guard saved != nil, (old["effect"] as? Object)?["id"] as? String == effectID, (old["event"] as? Object)?["effectId"] as? String == effectID else { throw StoreError.conflict } }
                guard (old?["effect"] as? Object)?["kind"] as? String == input["kind"] as? String else { return nil }
                return try (old?["event"] as? Object).map(bytes)
            }
            throw StoreError.invalidInput
        }
        if operation == "load" || operation == "loadOutcome" { return try snapshot(checkingActiveKey:true,perform) }
        if scope == .workflow, operation == "commit", try integer(input["expected"], zero: true) == 0,
           let result = input["result"] as? Object, let state = result["state"] as? Object {
            let analysis = analysisSourceID != nil
            return try write(reserving: 3 + workflowSources(in: state, analysisSourceID: analysisSourceID).count + (analysis ? 1 : 0), perform)
        }
        return try write(reserving:1,perform)
    }
}
