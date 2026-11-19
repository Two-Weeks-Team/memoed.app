import Darwin
import Foundation
import XCTest
@testable import MemoedStore

final class FileProtectionTests: XCTestCase {
    private func attributes(_ url: URL, mode: Int, excludeFromBackup: Bool) throws {
        let values = try FileManager.default.attributesOfItem(atPath:url.path)
        XCTAssertEqual(values[.posixPermissions] as? Int,mode,url.lastPathComponent)
        #if os(iOS) && !targetEnvironment(simulator)
        let protection = try url.resourceValues(forKeys:[.fileProtectionKey]).fileProtection
        XCTAssertEqual(protection,url.deletingLastPathComponent().lastPathComponent == "Media" ? .completeUnlessOpen : .completeUntilFirstUserAuthentication,url.lastPathComponent)
        #endif
        XCTAssertEqual(try url.resourceValues(forKeys:[.isExcludedFromBackupKey]).isExcludedFromBackup,excludeFromBackup,url.lastPathComponent)
    }

    func testExistingOriginalIsNotReprotectedByUnrelatedWrite() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-c4-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:FixtureKeys())
        defer { try? store.close() }
        let original = Data("synthetic".utf8)
        try store.putOriginal(sourceID:"source-media",handle:"media-test",bytes:original)
        let blob = store.mediaURL("media-test")
        try attributes(blob,mode:0o600,excludeFromBackup:false)
        func changedAt() throws -> [Int] {
            var value = stat()
            guard lstat(blob.path,&value) == 0 else { throw POSIXError(.ENOENT) }
            return [value.st_ctimespec.tv_sec, value.st_ctimespec.tv_nsec]
        }
        let before = try changedAt()
        let journal = try store.journal(runID:"unrelated",sourceID:"source-journal",generation:1)
        let payload = try bytes(["state":["revision":1,"source":["id":"source-journal"],"spec":["ownerId":"owner-synthetic","runId":"unrelated"]]])
        let committed = try await journal.commit(expectedRevision:0,result:payload)
        XCTAssertTrue(committed)
        XCTAssertEqual(try changedAt(),before,"unrelated journal operation changed the existing media file's metadata")
        XCTAssertEqual(try store.stagedOriginal(handle:"media-test"),original)
    }

    func testReopenRepairsExistingOriginalAndEraseProtectsRecreatedDatabases() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-c4-lifecycle-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at:root) }
        let keys = FixtureKeys()
        let seed = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? seed.close() }
        try seed.putOriginal(sourceID:"source-c4",handle:"media-c4",bytes:Data("synthetic".utf8))
        let blob = seed.mediaURL("media-c4")
        try seed.close()
        XCTAssertEqual(chmod(blob.path,0o644),0)
        try FileManager.default.setAttributes([.posixPermissions:0o644],ofItemAtPath:root.appendingPathComponent("cache.sqlite").path)
        let store = try ProtectedStore(root:root,ownerID:"owner-synthetic",keys:keys)
        defer { try? store.close() }
        try attributes(blob,mode:0o600,excludeFromBackup:false)
        for phase in ["reopen","erase"] {
            if phase == "erase" { _ = try store.deleteAll();XCTAssertFalse(FileManager.default.fileExists(atPath:blob.path)) }
            for name in ["main.sqlite","main.sqlite-wal","main.sqlite-shm","cache.sqlite","cache.sqlite-wal","cache.sqlite-shm"] {
                try attributes(root.appendingPathComponent(name),mode:0o600,excludeFromBackup:name != "main.sqlite")
            }
        }
    }

    func testStartupProtectionToleratesOnlyAVanishedTemporaryEntry() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-c10-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let media = root.appendingPathComponent("Media")
        try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true)
        let file = media.appendingPathComponent("staging.tmp")
        try Data("synthetic".utf8).write(to: file)
        XCTAssertEqual(chmod(file.path, 0o644), 0)
        let listed = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: media, includingPropertiesForKeys: nil).first)
        try ProtectedStore.protectListedFile(listed, cache: true, media: true)
        try attributes(listed, mode: 0o600, excludeFromBackup: true)

        try FileManager.default.removeItem(at: listed)
        XCTAssertNoThrow(try ProtectedStore.protectListedFile(listed, cache: true, media: true))
        XCTAssertThrowsError(try ProtectedStore.protect(listed, cache: true, media: true))
        XCTAssertThrowsError(try ProtectedStore.protectListedFile(root.appendingPathComponent("main.sqlite"), cache: false))
        try FileManager.default.removeItem(at: media)
        XCTAssertThrowsError(try ProtectedStore.protectListedFile(listed, cache: true, media: true))
    }
}
