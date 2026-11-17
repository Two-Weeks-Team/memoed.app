import Foundation

/// M1-02 consumes these current encrypted projection snapshots and may build
/// memory-only FTS. This package never persists a plaintext search index.
public struct ProjectionIndex: Sendable {
    let store: ProtectedStore
    public func current() throws -> [Data] { try store.projections() }
}
