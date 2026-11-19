import Foundation

public enum ProjectionSearchError: Error, Equatable {
    case inputTooLarge
    case invalidCoreTerms
}

/// Candidate selection over the protected Store's current projections.
public struct ProjectionIndex: Sendable {
    let store: ProtectedStore
    private typealias Core = (Data) throws -> Data

    public func current() throws -> [Data] { try store.projections() }

    /// The host supplies the synchronous, pure Core JSON entry point.
    public func search(spec: Data, includeOriginalAccess: Bool = false, processCore: (Data) throws -> Data) throws -> Data {
        guard spec.count <= 65_536 else { throw StoreError.invalidInput }
        var plan = try json(spec)
        guard plan["ownerId"] as? String == store.ownerID,
              let scope = plan["sourceIds"] as? [String], scope.count <= 128, Set(scope).count == scope.count,
              let query = plan["query"] as? String, query.utf8.count <= 1024 else { throw StoreError.invalidInput }
        for id in scope {
            guard id.utf8.count <= 128 else { throw StoreError.invalidInput }
            try opaque(id)
        }
        let limit = try integer(plan["limit"])
        guard limit <= 8 else { throw StoreError.invalidInput }
        plan["candidateMode"] = "index"

        return try store.withSearchSnapshot(scope: scope) { sources, indexed, generation in
            let groups = try terms(query, processCore)
            let hits = try groups.isEmpty ? [] : selectHits(groups, from: indexed, processCore)
            let response = try searchBatches(plan, sources: sources, hits: hits, limit: limit, processCore)
            guard includeOriginalAccess else { return response }
            var envelope = try json(response)
            guard envelope["ok"] as? Bool == true else { return response }
            envelope["originalAccess"] = ["ownerId": store.ownerID, "generation": generation]
            return try bytes(envelope)
        }
    }

    private func selectHits(_ groups: [[String]], from sources: [Object], _ core: Core) throws -> [Object] {
        let matches = try MemorySearch.matches(documentCount: sources.count, groups: groups) { index in
            let source = sources[index]
            guard let content = source["correction"] as? Object ?? source["content"] as? Object else { return [] }
            return Set(try terms(text(content["body"]), core).joined()).sorted()
        }
        return matches.map { index in
            let source = sources[index]
            return ["sourceId": source["id"] as Any, "version": version(source) as Any]
        }
    }

    private func searchBatches(_ plan: Object, sources: [Object], hits: [Object], limit: Int64, _ core: Core) throws -> Data {
        func search(_ spec: Object, _ rows: [Object], _ selected: [Object]) throws -> Data {
            try request(["schemaVersion": 1, "operation": "source_search", "spec": spec,
                         "sources": rows, "indexHits": selected], core)
        }
        let batchSize = 8
        if sources.count <= batchSize { return try search(plan, sources, hits) }
        var batchPlan = plan
        batchPlan["limit"] = batchSize
        var batches: [Object] = []
        for start in stride(from: 0, to: sources.count, by: batchSize) {
            let rows = Array(sources[start..<min(start + batchSize, sources.count)])
            let ids = Set(rows.compactMap { $0["id"] as? String })
            let response = try search(batchPlan, rows, hits.filter { ids.contains($0["sourceId"] as? String ?? "") })
            let decoded = try json(response)
            guard decoded["ok"] as? Bool == true else { return response }
            guard let result = decoded["result"] as? Object else { throw StoreError.invalidInput }
            batches.append(result)
        }
        // Every batch returns all local lineage representatives before Core
        // applies the caller's limit to the globally re-ranked result.
        return try request(["schemaVersion": 1, "operation": "source_search_merge", "limit": limit,
                            "batches": batches], core)
    }

    private func terms(_ input: String, _ core: Core) throws -> [[String]] {
        let response = try json(request(["schemaVersion": 1, "operation": "source_search_terms", "text": input], core))
        guard response["ok"] as? Bool == true, let groups = response["result"] as? [[String]],
              groups.allSatisfy({ (1...2).contains($0.count) && $0.allSatisfy(validKey) }) else {
            throw ProjectionSearchError.invalidCoreTerms
        }
        return groups
    }

    private func validKey(_ key: String) -> Bool {
        let ascii = key.utf8
        return ascii.count == 65 && ascii.first == 109 &&
            ascii.dropFirst().allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private func request(_ value: Object, _ core: Core) throws -> Data {
        let input = try bytes(value)
        guard input.count <= 4 * 1024 * 1024 else { throw ProjectionSearchError.inputTooLarge }
        return try core(input)
    }
}
