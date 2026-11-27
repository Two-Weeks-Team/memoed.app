import Foundation
import Security
#if DEBUG
import FirebaseCore
import MemoedFirebase
#endif

// Host activation for the iOS cloud question route. Release builds never configure
// Firebase, so they have no cloud route. DEBUG builds configure it only from the
// approved local plist (LocalFirebaseBootstrap) and route only with a registration.
extension IOSCloudQuestions {
    /// The product question route. `MemoryModel` uses it by default.
    @MainActor static let defaultRoute: AppServices.QuestionRouteProvider? = {
        #if DEBUG
        IOSReturnCleanup.runIfRequested()
        guard LocalFirebaseBootstrap.result == .configured else {
            RouteStatus.write(firebase: String(describing: LocalFirebaseBootstrap.result))
            return nil
        }
        RouteStatus.write(firebase: "configured")
        IOSEnrollment.startIfRequested()
        return { identity in try await firebaseRoute(identity) }
        #else
        return nil
        #endif
    }()

    #if DEBUG
    static func firebaseRoute(_ identity: AppServices.QuestionIdentity) async throws -> AppServices.QuestionCloudRoute? {
        let runID = identity.runID
        let events: @Sendable (String, [String: String]) async -> Void = { name, detail in
            await RouteEvidence.shared.event(runID: runID, name, detail)
        }
        // Without Cloud AI consent the route touches nothing Firebase (no token, no sign-in).
        guard (identity.requestConsent?() ?? IOSCloudQuestions.consentGranted),
              identity.sourceVersions.isEmpty || IOSCloudQuestions.originalsConsentGranted else {
            await events("consent_denied", [:])
            return nil
        }
        guard let app = FirebaseApp.app() else {
            await events("route_unavailable", ["reason": "firebase_unconfigured"])
            return nil
        }
        guard let registration = IOSRegistration.load(from: try IOSRegistration.defaultURL()),
              let origin = registration.origin, registration.firebaseAppId == app.options.googleAppID else {
            await events("route_unavailable", ["reason": "registration_missing_or_invalid"])
            return nil
        }
        do {
            let signer = try IOSDeviceKeychain.signer(tag: registration.keyTag)
            let ownerID = registration.ownerId
            return try await route(
                for: identity, registration: registration, signer: signer,
                sdk: MemoedFirebaseSession.aiPort(app: app, media: { _ in throw AppServices.Error.invalidInput }),
                credentials: {
                    guard let app = FirebaseApp.app() else { throw IOSAuthorityError.client("firebase_unconfigured") }
                    let identity = try await MemoedFirebaseSession.idToken(app: app)
                    guard identity.uid == ownerID else { throw IOSAuthorityError.client("owner_changed") }
                    return IOSAuthorityCredentials(idToken: identity.token,
                                                   appCheck: try await MemoedFirebaseSession.appCheckToken(app: app))
                },
                send: IOSAuthorityHTTP.https(origin: origin), consent: {
                    IOSCloudQuestions.consentGranted && (!identity.restoring ||
                        (try? IOSRegistration.defaultURL()).flatMap { IOSRegistration.load(from: $0) } == registration)
                },
                nativeText: IOSLocalQuestions.nativeTextSupported && identity.kind == .text, events: events)
        } catch {
            await events("route_failed", ["error": IOSQuestionRun.code(error)])
            throw error
        }
    }
    #endif
}

#if DEBUG
// MARK: - Run ledger (DEBUG)

/// Per-run app ledger for M4-01 route evidence: requested mode, consent, server
/// commands seen by the app, SDK provenance and the Core ledger. Hashes and metadata
/// only; question text, audio, prompts and model output are never written.
/// `tools/device/iphone16` copies `Application Support/MemoedRouteEvidence/` from the app container.
actor RouteEvidence {
    static let shared = RouteEvidence()
    static let directoryName = "MemoedRouteEvidence"
    private var records: [String: [String: Any]] = [:]
    private var root: URL? {
        try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent(Self.directoryName, isDirectory: true)
    }

    private static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }

    func begin(runID: String, input: AppServices.QuestionInput, mode: AppServices.QuestionMode) {
        let bytes: Data
        let kind: String
        switch input {
        case .text(let text): (bytes, kind) = (Data(text.utf8), "text")
        case .voice(let audio): (bytes, kind) = (audio, "voice")
        }
        let environment = ProcessInfo.processInfo.environment
        records[runID] = [
            "schema": "memoed-ios-app-ledger/v1", "runId": runID, "kind": kind,
            // Set by tools/device/iphone16 at launch: the harness run and its pre-committed nonce.
            "harnessRunId": environment["MEMOED_ROUTE_RUN"] ?? NSNull(),
            "nonceSha256": environment["MEMOED_ROUTE_NONCE_SHA256"] ?? NSNull(),
            "inputSha256": WireJSON.sha256(bytes), "inputBytes": bytes.count,
            "requestedMode": mode == .onDeviceOnly ? "only_on_device" : "only_in_cloud",
            "consentCloud": IOSCloudQuestions.consentGranted ? "granted" : "denied",
            "startedAtMs": Self.now(), "events": [[String: Any]](),
        ]
        flush(runID)
    }

    func beginAnalysis(runID: String, kind: String, inputSHA256: String, inputBytes: Int) {
        records[runID] = ["schema": "memoed-ios-app-ledger/v1", "runId": runID, "kind": "capture_" + kind,
            "inputSha256": inputSHA256, "inputBytes": inputBytes, "requestedMode": "only_in_cloud",
            "consentCloud": IOSCloudQuestions.consentGranted ? "granted" : "denied",
            "startedAtMs": Self.now(), "events": [[String: Any]]()]
        flush(runID)
    }

    func event(runID: String?, _ name: String, _ detail: [String: String]) {
        guard let runID, var record = records[runID] else { return }
        var events = record["events"] as? [[String: Any]] ?? []
        events.append(["at": Self.now(), "name": name, "detail": detail])
        record["events"] = events
        records[runID] = record
        flush(runID)
    }

    func finish(runID: String, run: AppServices.QuestionRun?, error: (any Error)?) {
        guard var record = records[runID] else { return }
        record["endedAtMs"] = Self.now()
        if let run {
            record["status"] = run.status
            record["ledger"] = ["limit": run.ledger.limit, "reserved": run.ledger.reserved,
                                "committed": run.ledger.committed, "observedCloud": run.ledger.observedCloud,
                                "logicalCalls": run.ledger.logicalCalls]
        }
        if let error { record["error"] = IOSQuestionRun.code(error) }
        records[runID] = record
        flush(runID)
        records.removeValue(forKey: runID)
    }

    // MARK: Sensor originals

    /// A captured original's SHA-256 (IOS-SENSOR). The original itself stays in the protected store.
    nonisolated static func captured(sourceID: String, kind: String, sha256: String, bytes: Int) {
        Task { await shared.sensor(sourceID, ["sourceId": sourceID, "kind": kind, "sha256": sha256, "bytes": bytes,
                                              "capturedAtMs": now(), "reopened": [[String: Any]]()]) }
    }

    /// Reopening an original after relaunch: the bytes' SHA-256 is compared with the capture record.
    nonisolated static func reopened(sourceID: String, original: Data) {
        let digest = WireJSON.sha256(original)
        Task { await shared.sensorReopened(sourceID, digest) }
    }

    private func sensorURL(_ sourceID: String) -> URL? { root?.appendingPathComponent("sensor-\(sourceID).json") }

    private func sensor(_ sourceID: String, _ record: [String: Any]) {
        guard let root, let url = sensorURL(sourceID),
              let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys, .prettyPrinted]) else { return }
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    private func sensorReopened(_ sourceID: String, _ digest: String) {
        guard let url = sensorURL(sourceID), let data = try? Data(contentsOf: url),
              var record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
        var reopened = record["reopened"] as? [[String: Any]] ?? []
        reopened.append(["atMs": Self.now(), "sha256Match": record["sha256"] as? String == digest])
        record["reopened"] = reopened
        sensor(sourceID, record)
    }

    private func flush(_ runID: String) {
        guard let root, let record = records[runID],
              let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys, .prettyPrinted]) else { return }
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try? data.write(to: root.appendingPathComponent(runID + ".json"), options: .atomic)
    }
}

// MARK: - Launch status (DEBUG)

/// `Application Support/memoed-route-status.json`: the G1 gate of the iPhone run
/// (Firebase, App Check, ID token, registration, consent). Never token values.
///
/// The App Check exchange and anonymous sign-in probe is an operator gate, not a product
/// path: it runs only when the harness G1 launch sets `MEMOED_ROUTE_PROBE=1`. Any other
/// launch (including every case run) writes the local status and makes no Firebase request.
enum RouteStatus {
    static let fileName = "memoed-route-status.json"
    static let probeEnvironmentKey = "MEMOED_ROUTE_PROBE"

    static func probeRequested(_ environment: [String: String]) -> Bool {
        environment[probeEnvironmentKey] == "1"
    }

    static func write(firebase: String, environment: [String: String] = ProcessInfo.processInfo.environment,
                      probe: (@Sendable ([String: Any], IOSRegistration?) -> Void)? = nil) {
        var status: [String: Any] = [
            "schema": "memoed-ios-route-status/v1", "launchedAtMs": Int64(Date().timeIntervalSince1970 * 1_000),
            "firebase": firebase, "appCheckProvider": "debug",
            "debugTokenFromEnvironment": environment["FIRAAppCheckDebugToken"]?.isEmpty == false,
            "consentCloud": IOSCloudQuestions.consentGranted ? "granted" : "denied",
            "questionMode": AppServices.QuestionMode.current.rawValue,
        ]
        let registration = (try? IOSRegistration.defaultURL()).flatMap(IOSRegistration.load(from:))
        status["registration"] = registration == nil ? "missing_or_invalid" : "present"
        status["keyStorage"] = registration?.keyStorage ?? NSNull()
        status["attestationStage"] = registration?.attestationStage ?? NSNull()
        status["probeRequested"] = probeRequested(environment)
        save(status)
        guard firebase == "configured", probeRequested(environment) else { return }
        if let probe { return probe(status, registration) }
        Task.detached {
            var probe = status
            guard let app = FirebaseApp.app() else { return }
            do {
                _ = try await MemoedFirebaseSession.appCheckToken(app: app)
                probe["appCheckToken"] = "acquired"
            } catch { probe["appCheckToken"] = "failed:" + IOSQuestionRun.code(error) }
            do {
                let identity = try await MemoedFirebaseSession.idToken(app: app)
                probe["idToken"] = "acquired"
                probe["ownerMatchesRegistration"] = registration.map { $0.ownerId == identity.uid } ?? NSNull()
            } catch { probe["idToken"] = "failed:" + IOSQuestionRun.code(error) }
            probe["probedAtMs"] = Int64(Date().timeIntervalSince1970 * 1_000)
            save(probe)
        }
    }

    private static func save(_ status: [String: Any]) {
        guard let url = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                     appropriateFor: nil, create: true).appendingPathComponent(fileName),
              let data = try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys, .prettyPrinted]) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

// MARK: - Return cleanup (DEBUG)

/// Rental return (M5): deleting the app does not delete its Keychain items, so the harness
/// launches once with `MEMOED_IOS_RETURN_CLEANUP=1` before uninstalling. It deletes the
/// question key blobs (`SecItemDelete`), the Firebase anonymous user kept in the Keychain
/// (local sign-out, no request) and the registration file, then writes
/// `memoed-ios-return-cleanup.json`.
enum IOSReturnCleanup {
    static let environmentKey = "MEMOED_IOS_RETURN_CLEANUP"
    static let resultFileName = "memoed-ios-return-cleanup.json"

    @MainActor static func runIfRequested(environment: [String: String] = ProcessInfo.processInfo.environment) {
        guard environment[environmentKey] == "1" else { return }
        var result: [String: Any] = ["schema": "memoed-ios-return-cleanup/v1",
                                     "startedAtMs": Int64(Date().timeIntervalSince1970 * 1_000)]
        result["keychainQuestionKeys"] = IOSDeviceKeychain.deleteAll() == errSecSuccess ? "deleted" : "failed"
        if LocalFirebaseBootstrap.result == .configured, let app = FirebaseApp.app() {
            result["firebaseAnonymousUser"] = (try? MemoedFirebaseSession.signOut(app: app)) != nil ? "signed_out" : "failed"
        } else {
            result["firebaseAnonymousUser"] = "firebase_unconfigured"
        }
        if let url = try? IOSRegistration.defaultURL() {
            try? FileManager.default.removeItem(at: url)
            result["registration"] = FileManager.default.fileExists(atPath: url.path) ? "present" : "deleted"
        }
        result["finishedAtMs"] = Int64(Date().timeIntervalSince1970 * 1_000)
        if let url = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true).appendingPathComponent(resultFileName),
           let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .prettyPrinted]) {
            try? data.write(to: url, options: .atomic)
        }
    }
}

// MARK: - Enrollment (DEBUG)

/// Debug-stage device enrollment (contract §3). Started only by the launch environment
/// `MEMOED_IOS_ENROLL_CONFIG` (base64url JSON `{authorityOrigin, workspaceId, sessionId,
/// policies, textPolicies}`), so no screen changes. Writes the registration file and
/// `memoed-ios-enrollment-result.json`.
enum IOSEnrollment {
    static let environmentKey = "MEMOED_IOS_ENROLL_CONFIG"
    static let resultFileName = "memoed-ios-enrollment-result.json"

    struct Config: Decodable {
        let authorityOrigin: String
        let workspaceId: String
        let sessionId: String
        let policies: [String: IOSRegistration.Policy]
        let textPolicies: [String: IOSRegistration.Policy]
    }

    static func startIfRequested() {
        guard let raw = ProcessInfo.processInfo.environment[environmentKey], !raw.isEmpty else { return }
        Task.detached { await enroll(raw) }
    }

    static func decode(_ raw: String) -> Config? {
        var base64 = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64) else { return nil }
        return try? JSONDecoder().decode(Config.self, from: data)
    }

    static func enroll(_ raw: String) async {
        var result: [String: Any] = ["schema": "memoed-ios-enrollment-result/v1", "stage": "debug",
                                     "startedAtMs": Int64(Date().timeIntervalSince1970 * 1_000)]
        do {
            guard let config = decode(raw), let origin = IOSRegistration.httpsOrigin(config.authorityOrigin),
                  IOSRegistration.identifier(config.workspaceId), IOSRegistration.identifier(config.sessionId) else {
                throw IOSAuthorityError.client("invalid_enrollment_config")
            }
            guard let app = FirebaseApp.app(), let appID = Optional(app.options.googleAppID) else {
                throw IOSAuthorityError.client("firebase_unconfigured")
            }
            let identity = try await MemoedFirebaseSession.idToken(app: app)
            let tag = IOSRegistration.keyTag(sessionId: config.sessionId)
            let signer = try IOSDeviceKeychain.signer(tag: tag)
            let credentials: @Sendable () async throws -> IOSAuthorityCredentials = {
                guard let app = FirebaseApp.app() else { throw IOSAuthorityError.client("firebase_unconfigured") }
                return IOSAuthorityCredentials(idToken: try await MemoedFirebaseSession.idToken(app: app).token,
                                               appCheck: try await MemoedFirebaseSession.appCheckToken(app: app))
            }
            let client = try IOSAuthorityClient(ownerID: identity.uid, workspaceID: config.workspaceId,
                                                sessionID: config.sessionId, signer: signer, credentials: credentials,
                                                send: IOSAuthorityHTTP.https(origin: origin))
            let registration = try await register(client: client, config: config, firebaseAppID: appID, signer: signer)
            try registration.write(to: IOSRegistration.defaultURL())
            result["status"] = "enrolled"
            result["requesterId"] = registration.requesterId
            result["sessionId"] = registration.sessionId
            result["workspaceId"] = registration.workspaceId
            result["keyStorage"] = registration.keyStorage
            result["publicKeySha256"] = WireJSON.sha256(signer.spki)
        } catch {
            result["status"] = "failed"
            result["error"] = IOSQuestionRun.code(error)
        }
        result["finishedAtMs"] = Int64(Date().timeIntervalSince1970 * 1_000)
        if let url = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true).appendingPathComponent(resultFileName),
           let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .prettyPrinted]) {
            try? data.write(to: url, options: .atomic)
        }
    }

    /// Challenge, proof of possession and registration (contract §3.2).
    static func register(client: IOSAuthorityClient, config: Config, firebaseAppID: String,
                         signer: any IOSDeviceSigner) async throws -> IOSRegistration {
        let challenge = try await client.owner(["operation": "issue_ios_enrollment_challenge",
                                                "workspaceId": config.workspaceId, "sessionId": config.sessionId])
        guard let nonce = challenge["challenge"] as? String,
              nonce.range(of: #"\A[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) != nil else {
            throw IOSAuthorityError.client("invalid_challenge")
        }
        let publicKey = WireJSON.base64url(signer.spki)
        let signed = try WireJSON.stringifyArray(["memoed-ios-enrollment@1", client.ownerID, config.workspaceId,
                                                  config.sessionId, firebaseAppID, publicKey, nonce, "debug"])
        let proof = try WireJSON.encode(["stage": "debug", "challenge": nonce,
                                         "keySignature": WireJSON.base64url(try signer.sign(signed))])
        let response = try await client.owner(["operation": "register_ios_device", "selection": [
            "workspaceId": config.workspaceId, "sessionId": config.sessionId, "firebaseAppId": firebaseAppID,
            "publicKey": publicKey, "enrollmentProof": WireJSON.base64url(proof),
        ]])
        guard response["workspaceId"] as? String == config.workspaceId, response["sessionId"] as? String == config.sessionId,
              response["firebaseAppId"] as? String == firebaseAppID, let requester = response["requesterId"] as? String,
              (response["generation"] as? NSNumber)?.int64Value == 1 else { throw IOSAuthorityError.client("enrollment_mismatch") }
        let registration = IOSRegistration(
            schemaVersion: 1, authorityOrigin: config.authorityOrigin, firebaseAppId: firebaseAppID, ownerId: client.ownerID,
            workspaceId: config.workspaceId, requesterId: requester, sessionId: config.sessionId, policies: config.policies,
            textPolicies: config.textPolicies, keyTag: IOSRegistration.keyTag(sessionId: config.sessionId),
            keyStorage: signer.storage, attestationStage: "debug")
        guard registration.isValid else { throw IOSAuthorityError.client("invalid_registration") }
        return registration
    }
}
#endif
