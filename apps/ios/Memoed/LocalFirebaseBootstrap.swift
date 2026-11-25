#if DEBUG
import FirebaseCore
import Foundation
import MemoedFirebase

@MainActor
enum LocalFirebaseBootstrap {
    enum Result: Equatable {
        case configured
        case missing
        case rejected(String)
        case skippedForTests
    }

    enum Validation {
        case valid(FirebaseOptions)
        case missing
        case rejected(String)
    }

    static let result = bootstrap(file: Bundle.main.url(forResource: "GoogleService-Info", withExtension: "plist"),
                                  bundleIdentifier: Bundle.main.bundleIdentifier,
                                  isTesting: ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil ||
                                      NSClassFromString("XCTestCase") != nil)

    static func bootstrap(file: URL?, bundleIdentifier: String?, isTesting: Bool) -> Result {
        guard !isTesting else { return .skippedForTests }
        switch validate(file: file, bundleIdentifier: bundleIdentifier) {
        case .missing: return .missing
        case .rejected(let reason): return .rejected(reason)
        case .valid(let options):
            if FirebaseApp.app() == nil {
                // DEBUG App Check: the debug provider must be installed before configure.
                // The token comes from the FIRAAppCheckDebugToken launch environment
                // (docs/execution/v5.5/ios-question-authority-contract.md §2).
                MemoedFirebaseSession.installAppCheckProvider(.debug)
                FirebaseApp.configure(options: options)
            }
            FirebaseApp.app()?.isDataCollectionDefaultEnabled = false
            return .configured
        }
    }

    static func validate(file: URL?, bundleIdentifier: String?) -> Validation {
        guard let file, FileManager.default.fileExists(atPath: file.path) else { return .missing }
        guard let data = try? Data(contentsOf: file),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
            return .rejected("Malformed plist")
        }
        let expectedBundleIdentifier = "co.2weeks.memoedagent"
        guard bundleIdentifier == expectedBundleIdentifier,
              plist["BUNDLE_ID"] as? String == expectedBundleIdentifier else {
            return .rejected("Bundle identifier mismatch")
        }
        for key in ["GOOGLE_APP_ID", "API_KEY", "PROJECT_ID", "GCM_SENDER_ID"] {
            guard let value = plist[key] as? String,
                  !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return .rejected("Missing or empty \(key)")
            }
        }
        for (key, value) in plist {
            guard key.hasPrefix("IS_") ? value is NSNumber : value is String else {
                return .rejected("Invalid value type for \(key)")
            }
        }
        guard let appID = plist["GOOGLE_APP_ID"] as? String,
              appID.range(of: #"\A1:[0-9]+:ios:[0-9a-fA-F]+\z"#, options: .regularExpression) != nil else {
            return .rejected("Invalid GOOGLE_APP_ID format")
        }
        guard let options = FirebaseOptions(contentsOfFile: file.path) else {
            return .rejected("Invalid Firebase options")
        }
        return .valid(options)
    }
}
#endif
