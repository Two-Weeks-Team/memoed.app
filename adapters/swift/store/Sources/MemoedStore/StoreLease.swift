import Foundation
import Darwin

/// Shared for each live Store connection; exclusive only while closing and
/// replacing cache/sidecars. Another process cannot open a new Store during
/// that interval. This lock contains no user data and is excluded from backup.
final class StoreLease {
    private var descriptor: Int32 = -1
    init(root: URL) throws {
        descriptor = Darwin.open(root.appendingPathComponent("coordinator.lock").path,O_RDWR | O_CREAT,0o600)
        guard descriptor >= 0 else { throw StoreError.conflict }
        guard flock(descriptor,LOCK_SH | LOCK_NB) == 0 else { _ = Darwin.close(descriptor); descriptor = -1; throw StoreError.conflict }
    }
    func assertHeld() throws { guard descriptor >= 0 else { throw StoreError.closed } }
    func exclusive() throws {
        guard descriptor >= 0 else { throw StoreError.closed }
        guard flock(descriptor,LOCK_EX | LOCK_NB) == 0 else {
            guard flock(descriptor,LOCK_SH | LOCK_NB) == 0 else { close(); throw StoreError.conflict }
            throw StoreError.incompletePurge
        }
    }
    func shared() throws { guard descriptor >= 0, flock(descriptor,LOCK_SH | LOCK_NB) == 0 else { throw StoreError.conflict } }
    func close() { if descriptor >= 0 { _ = flock(descriptor,LOCK_UN); _ = Darwin.close(descriptor); descriptor = -1 } }
    deinit { close() }
}
