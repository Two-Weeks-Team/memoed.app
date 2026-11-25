#if DEBUG
import FirebaseCore
import Foundation
import Testing
@testable import Memoed

@Suite("Local Firebase configuration")
@MainActor
struct LocalFirebaseBootstrapTests {
    private let bundleIdentifier = "co.2weeks.memoedagent"
    private var validPlist: [String: Any] {
        ["BUNDLE_ID": bundleIdentifier,
         "GOOGLE_APP_ID": "1:000000000000:ios:0000000000000000",
         "API_KEY": "synthetic-not-a-real-api-key",
         "PROJECT_ID": "synthetic-local-only",
         "GCM_SENDER_ID": "000000000000",
         "IS_ANALYTICS_ENABLED": false]
    }

    @Test func missingPlist() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        if case .missing = LocalFirebaseBootstrap.validate(file: file, bundleIdentifier: bundleIdentifier) {} else {
            Issue.record("Expected missing configuration")
        }
        if case .missing = LocalFirebaseBootstrap.validate(file: nil, bundleIdentifier: bundleIdentifier) {} else {
            Issue.record("Expected missing bundle resource")
        }
    }

    @Test func bundleIdentifiersMustBothMatch() throws {
        var plist = validPlist
        plist["BUNDLE_ID"] = "invalid.bundle"
        try withPlist(plist) { file in
            expectRejected(file, bundleIdentifier: bundleIdentifier)
        }
        try withPlist(validPlist) { file in
            expectRejected(file, bundleIdentifier: "invalid.host")
            expectRejected(file, bundleIdentifier: nil)
        }
    }

    @Test func malformedPlist() throws {
        for data in [Data(), Data("not a plist".utf8),
                     try PropertyListSerialization.data(fromPropertyList: ["not a dictionary"], format: .xml, options: 0)] {
            try withFile(data) { expectRejected($0, bundleIdentifier: bundleIdentifier) }
        }
    }

    @Test func requiredKeysMustBeNonemptyStrings() throws {
        for key in ["GOOGLE_APP_ID", "API_KEY", "PROJECT_ID", "GCM_SENDER_ID"] {
            for value in ["", " \n", 42] as [Any] {
                var plist = validPlist
                plist[key] = value
                try withPlist(plist) { expectRejected($0, bundleIdentifier: bundleIdentifier) }
            }
            var plist = validPlist
            plist.removeValue(forKey: key)
            try withPlist(plist) { expectRejected($0, bundleIdentifier: bundleIdentifier) }
        }
    }

    @Test func invalidAppIDAndOptionalTypesAreRejected() throws {
        var plist = validPlist
        plist["GOOGLE_APP_ID"] = "nonempty-but-invalid"
        try withPlist(plist) { expectRejected($0, bundleIdentifier: bundleIdentifier) }
        plist = validPlist
        plist["DATABASE_URL"] = ["invalid"]
        try withPlist(plist) { expectRejected($0, bundleIdentifier: bundleIdentifier) }
    }

    @Test func validSyntheticPlistLoadsOptionsWithoutConfiguringFirebase() throws {
        try withPlist(validPlist) { file in
            guard case .valid(let options) = LocalFirebaseBootstrap.validate(file: file, bundleIdentifier: bundleIdentifier) else {
                Issue.record("Expected valid synthetic Firebase options")
                return
            }
            #expect(options.bundleID == bundleIdentifier)
            #expect(options.googleAppID == validPlist["GOOGLE_APP_ID"] as? String)
            #expect(options.apiKey == validPlist["API_KEY"] as? String)
            #expect(options.projectID == validPlist["PROJECT_ID"] as? String)
            #expect(options.gcmSenderID == validPlist["GCM_SENDER_ID"] as? String)
            #expect(NSClassFromString("XCTestCase") != nil)
            #expect(LocalFirebaseBootstrap.bootstrap(file: file, bundleIdentifier: bundleIdentifier,
                                                     isTesting: true) == .skippedForTests)
        }
    }

    @Test func noConfigurationKeepsQuestionsLocal() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let missingFile = root.appendingPathComponent("GoogleService-Info.plist")
        #expect(LocalFirebaseBootstrap.bootstrap(file: missingFile, bundleIdentifier: bundleIdentifier,
                                                 isTesting: false) == .missing)
        #expect(LocalFirebaseBootstrap.bootstrap(file: nil, bundleIdentifier: bundleIdentifier,
                                                 isTesting: false) == .missing)
        let app = try AppServices(root: root)
        let question = try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en)
        #expect(question.status == "deferred")
        #expect(question.ledger.logicalCalls == 0)
        #expect(question.ledger.observedCloud == 0)
        #expect(question.ledger.reserved == 0 && question.ledger.committed == 0)
        try await app.close()
    }

    private func expectRejected(_ file: URL, bundleIdentifier: String?) {
        if case .rejected = LocalFirebaseBootstrap.validate(file: file, bundleIdentifier: bundleIdentifier) {} else {
            Issue.record("Expected rejected configuration")
        }
    }

    private func withPlist(_ plist: [String: Any], check: (URL) throws -> Void) throws {
        try withFile(PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0), check: check)
    }

    private func withFile(_ data: Data, check: (URL) throws -> Void) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("GoogleService-Info.plist")
        try data.write(to: file)
        try check(file)
    }
}
#endif
