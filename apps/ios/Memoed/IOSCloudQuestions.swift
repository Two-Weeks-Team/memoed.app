import CryptoKit
import Foundation
import MemoedFirebase
import Observation
import os
import Security

// iOS cloud question route: server authority client, Secure Enclave device key and
// signed receipts. Contract: docs/execution/v5.5/ios-question-authority-contract.md.
// Explicit questions bind only the verified local originals selected for their scope.

// MARK: - Canonical JSON

enum WireJSON {
    enum Failure: Error { case unsupported }

    /// serde_json string encoding: quote, backslash and C0 controls only. Equal to
    /// `JSON.stringify` for the identifiers and digests this route signs.
    static func quote(_ value: String) -> String {
        var out = "\""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            default:
                if scalar.value < 0x20 { out += String(format: "\\u%04x", scalar.value) } else { out.unicodeScalars.append(scalar) }
            }
        }
        return out + "\""
    }

    /// Sorted-key canonical form (Core `firebaseWireDigest`, server `canonical`).
    static func canonical(_ value: Any?) throws -> String {
        switch value {
        case nil, is NSNull: return "null"
        case let object as [String: Any]:
            return try "{" + object.keys.sorted().map { quote($0) + ":" + (try canonical(object[$0])) }.joined(separator: ",") + "}"
        case let array as [Any]:
            return try "[" + array.map { try canonical($0) }.joined(separator: ",") + "]"
        case let string as String: return quote(string)
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue ? "true" : "false" }
            let double = number.doubleValue
            guard double.rounded() == double, abs(double) < 9_007_199_254_740_992 else { throw Failure.unsupported }
            return String(number.int64Value)
        case let bool as Bool: return bool ? "true" : "false"
        case let int as Int: return String(int)
        case let int as Int64: return String(int)
        default: throw Failure.unsupported
        }
    }

    static func digest(_ value: Any?) throws -> String { sha256(Data(try canonical(value).utf8)) }

    /// `JSON.stringify([...])` for the flat arrays of strings, integers and booleans that proofs and receipts sign.
    static func stringifyArray(_ values: [Any]) throws -> Data {
        Data(("[" + (try values.map { try canonical($0) }.joined(separator: ",")) + "]").utf8)
    }

    static func sha256(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

    static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func object(_ data: Data) throws -> [String: Any] {
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Failure.unsupported }
        return value
    }

    static func encode(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
    }
}

// MARK: - Registration

struct IOSRegistration: Codable, Equatable, Sendable {
    struct Policy: Codable, Equatable, Sendable {
        let id: String
        let digest: String
    }

    static let capturePolicies: [String: Policy] = [
        "capture_asr": .init(id: "ios-capture-asr-policy", digest: String(repeating: "8", count: 64)),
        "vision": .init(id: "ios-capture-vision-policy", digest: String(repeating: "9", count: 64)),
    ]

    static let fileName = "memoed-ios-registration-v1.json"
    static let voiceTasks: Set<String> = ["ptt_asr", "plan", "explain"]
    static let textTasks: Set<String> = ["plan", "explain"]

    let schemaVersion: Int
    let authorityOrigin: String
    let firebaseAppId: String
    let ownerId: String
    let workspaceId: String
    let requesterId: String
    let sessionId: String
    let policies: [String: Policy]
    let textPolicies: [String: Policy]
    let keyTag: String
    let keyStorage: String
    let attestationStage: String

    var origin: URL? { Self.httpsOrigin(authorityOrigin) }

    static func httpsOrigin(_ value: String) -> URL? {
        guard let url = URL(string: value), url.scheme == "https", let host = url.host, !host.isEmpty, url.user == nil,
              url.password == nil, url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/" else { return nil }
        return url
    }

    static func identifier(_ value: String) -> Bool {
        value.range(of: #"\A[A-Za-z0-9._:-]{1,128}\z"#, options: .regularExpression) != nil
    }

    var isValid: Bool {
        func valid(_ map: [String: Policy], _ tasks: Set<String>) -> Bool {
            Set(map.keys) == tasks && map.values.allSatisfy {
                Self.identifier($0.id) && $0.digest.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil
            }
        }
        let ids = (policies.values.map(\.id) + textPolicies.values.map(\.id))
        return schemaVersion == 1 && origin != nil
            && firebaseAppId.range(of: #"\A1:[0-9]+:ios:[0-9a-fA-F]+\z"#, options: .regularExpression) != nil
            && [ownerId, workspaceId, requesterId, sessionId].allSatisfy(Self.identifier)
            && valid(policies, Self.voiceTasks) && valid(textPolicies, Self.textTasks)
            && Set(ids).count == ids.count && keyTag == Self.keyTag(sessionId: sessionId)
            && ["secure_enclave", "software_simulator"].contains(keyStorage)
            && ["debug", "app_attest"].contains(attestationStage)
    }

    static func keyTag(sessionId: String) -> String { "co.2weeks.memoedagent.question.\(sessionId)" }

    static func defaultURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent(fileName)
    }

    static func load(from url: URL) -> IOSRegistration? {
        guard let data = try? Data(contentsOf: url), (1...8_192).contains(data.count),
              let value = try? JSONDecoder().decode(Self.self, from: data), value.isValid else { return nil }
        return value
    }

    func write(to url: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        try encoder.encode(self).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var excluded = URLResourceValues()
        excluded.isExcludedFromBackup = true
        var location = url
        try location.setResourceValues(excluded)
    }
}

// MARK: - Device key

/// P-256 requester key. Signatures are raw r||s (64 bytes), as WebCrypto verifies them.
protocol IOSDeviceSigner: Sendable {
    var spki: Data { get }
    var storage: String { get }
    func sign(_ data: Data) throws -> Data
}

struct SecureEnclaveSigner: IOSDeviceSigner {
    private let key: SecureEnclave.P256.Signing.PrivateKey
    let storage = "secure_enclave"
    var spki: Data { key.publicKey.derRepresentation }

    init(dataRepresentation: Data?) throws {
        if let dataRepresentation {
            key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: dataRepresentation)
        } else {
            // This device only, usable while unlocked, signing only (contract §3.1).
            var error: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                               .privateKeyUsage, &error) else {
                throw error.map { $0.takeRetainedValue() as any Error } ?? IOSDeviceKeychain.Failure.secureEnclaveUnavailable
            }
            key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        }
    }

    var dataRepresentation: Data { key.dataRepresentation }
    func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

/// Simulator rehearsal and tests only. A run signed by this key is synthetic.
struct SoftwareSigner: IOSDeviceSigner {
    private let key: P256.Signing.PrivateKey
    let storage = "software_simulator"
    var spki: Data { key.publicKey.derRepresentation }

    init(rawRepresentation: Data? = nil) throws {
        key = try rawRepresentation.map { try P256.Signing.PrivateKey(rawRepresentation: $0) } ?? P256.Signing.PrivateKey()
    }

    var rawRepresentation: Data { key.rawRepresentation }
    func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

enum IOSDeviceKeychain {
    enum Failure: Error { case keychain(OSStatus), secureEnclaveUnavailable }
    private static let service = "co.2weeks.memoedagent.question-key"

    /// Loads or creates the key for `tag`. The Keychain item is this-device-only.
    /// A device without the Secure Enclave has no route key; only the simulator
    /// (rehearsal, `keyStorage=software_simulator`) falls back to a software key.
    static func signer(tag: String) throws -> any IOSDeviceSigner {
        let stored = try read(tag)
        if SecureEnclave.isAvailable {
            let signer = try SecureEnclaveSigner(dataRepresentation: stored)
            if stored == nil { try save(signer.dataRepresentation, tag: tag) }
            return signer
        }
        #if targetEnvironment(simulator)
        let signer = try SoftwareSigner(rawRepresentation: stored)
        if stored == nil { try save(signer.rawRepresentation, tag: tag) }
        return signer
        #else
        throw Failure.secureEnclaveUnavailable
        #endif
    }

    /// Return cleanup (M5): deletes every question key blob this app stored.
    @discardableResult
    static func deleteAll() -> OSStatus {
        let status = SecItemDelete([kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service] as CFDictionary)
        return status == errSecItemNotFound ? errSecSuccess : status
    }

    private static func query(_ tag: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: tag]
    }

    private static func read(_ tag: String) throws -> Data? {
        var query = query(tag)
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw Failure.keychain(status) }
        return item as? Data
    }

    private static func save(_ data: Data, tag: String) throws {
        var item = query(tag)
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain(status) }
    }
}

// MARK: - Transport

struct IOSAuthorityCredentials: Sendable {
    let idToken: String
    let appCheck: String
}

enum IOSAuthorityError: Error, Equatable, Sendable {
    /// A server error code (`publicErrors`), or a client check that failed.
    case server(String)
    case client(String)

    var code: String {
        switch self {
        case .server(let code): code
        case .client(let code): code
        }
    }
}

/// Sends one request and returns the JSON envelope (`{result}` or `{error}`).
typealias IOSAuthoritySend = @Sendable (_ path: String, _ body: Data, _ credentials: IOSAuthorityCredentials,
                                        _ proof: String?) async throws -> Data

enum IOSAuthorityHTTP {
    static let controlPath = "/v0/authority"
    static let verificationPath = "/v0/ios-question-verification"

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    static func https(origin: URL) -> IOSAuthoritySend {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 15
        configuration.waitsForConnectivity = false
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        return { path, body, credentials, proof in
            guard path == controlPath || path == verificationPath, body.count <= 65_536,
                  let url = URL(string: path, relativeTo: origin) else { throw IOSAuthorityError.client("invalid_request") }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("Bearer \(credentials.idToken)", forHTTPHeaderField: "Authorization")
            request.setValue(credentials.appCheck, forHTTPHeaderField: "X-Firebase-AppCheck")
            if let proof { request.setValue(proof, forHTTPHeaderField: "X-Memoed-Requester-Proof") }
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 || (400...599).contains(http.statusCode),
                  data.count <= 65_536 else { throw IOSAuthorityError.client("invalid_response") }
            return data
        }
    }
}

// MARK: - Authority client

/// Signs every control and verification command with a single-use device proof
/// (`memoed-pair-proof@1`, role `ios_requester`). Contract §4.
final class IOSAuthorityClient: Sendable {
    static let role = "ios_requester"
    static let explicitOperations: Set<String> = ["register_scope", "acquire_lease", "question_scope_ready", "capture_scope_ready"]
    static let controlOperations: Set<String> = ["register_scope", "acquire_lease", "snapshot", "register_ptt_query",
        "claim_measurement", "reserve", "claim_dispatch", "release", "revoke", "settle_question", "completed_question_snapshot"]
    static let verifyOperations: Set<String> = ["question_scope_ready", "capture_scope_ready", "question_verify_measurement", "question_verify_invocation"]
    static let ownerOperations: Set<String> = ["issue_device_challenge", "issue_ios_enrollment_challenge", "register_ios_device"]
    private static let maxServerAheadMs: Int64 = 5_000

    let ownerID: String
    let workspaceID: String
    let sessionID: String
    let signer: any IOSDeviceSigner
    let keyID: String
    private let credentials: @Sendable () async throws -> IOSAuthorityCredentials
    private let send: IOSAuthoritySend
    private let clock: @Sendable () -> Int64
    private let monotonic: @Sendable () -> Int64
    private let record: @Sendable (_ operation: String, _ outcome: String) async -> Void
    private struct ClockState {
        var serverClock: (latestAtReceiptMs: Int64, receivedMonotonicMs: Int64)?
        var sessionGeneration: Int64 = 1
        var mutations: Int64 = 0
    }
    private let state = OSAllocatedUnfairLock(initialState: ClockState())
    /// The device session generation from the latest challenge (enrollment issues 1).
    var sessionGeneration: Int64 { state.withLock { $0.sessionGeneration } }
    /// Changes when a state-changing command (every proven command except `snapshot`) starts
    /// and again when it ends, whatever its outcome. A snapshot taken while this value stayed
    /// the same saw no command of this client in flight (`IOSQuestionRun.authority`).
    var mutationGeneration: Int64 { state.withLock { $0.mutations } }

    init(ownerID: String, workspaceID: String, sessionID: String, signer: any IOSDeviceSigner,
         credentials: @escaping @Sendable () async throws -> IOSAuthorityCredentials, send: @escaping IOSAuthoritySend,
         clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000) },
         monotonic: @escaping @Sendable () -> Int64 = IOSMonotonic.nowMs,
         record: @escaping @Sendable (String, String) async -> Void = { _, _ in }) throws {
        guard [ownerID, workspaceID, sessionID].allSatisfy(IOSRegistration.identifier) else {
            throw IOSAuthorityError.client("invalid_registration")
        }
        self.ownerID = ownerID
        self.workspaceID = workspaceID
        self.sessionID = sessionID
        self.signer = signer
        keyID = WireJSON.sha256(Data(WireJSON.quote(WireJSON.base64url(signer.spki)).utf8))
        self.credentials = credentials
        self.send = send
        self.clock = clock
        self.monotonic = monotonic
        self.record = record
    }

    static func observedServerTimeIsFresh(_ observedAtMs: Int64, now: Int64) -> Bool {
        observedAtMs >= now - 30_000 && observedAtMs <= now + maxServerAheadMs
    }

    /// Owner-only command (no device proof).
    nonisolated(nonsending) func owner(_ command: [String: Any]) async throws -> [String: Any] {
        guard let operation = command["operation"] as? String, Self.ownerOperations.contains(operation) else {
            throw IOSAuthorityError.client("invalid_request")
        }
        let body = try WireJSON.encode(command)
        return try await result(operation, send(IOSAuthorityHTTP.controlPath, body, credentials(), nil))
    }

    /// Proven control or verification command. `requireCurrent` runs before every network step.
    nonisolated(nonsending) func post(_ path: String, _ command: [String: Any],
                                      requireCurrent: @Sendable () async throws -> Void = {}) async throws -> [String: Any] {
        guard let operation = command["operation"] as? String, command["workspaceId"] as? String == workspaceID,
              path == IOSAuthorityHTTP.controlPath ? Self.controlOperations.contains(operation)
                : path == IOSAuthorityHTTP.verificationPath && Self.verifyOperations.contains(operation) else {
            throw IOSAuthorityError.client("invalid_request")
        }
        let body = try WireJSON.encode(command)
        let mutating = operation != "snapshot" && operation != "completed_question_snapshot"
        if mutating { state.withLock { $0.mutations += 1 } }
        defer { if mutating { state.withLock { $0.mutations += 1 } } }
        try Task.checkCancellation()
        try await requireCurrent()
        let tokens = try await credentials()
        try await requireCurrent()
        let challengeRequest = try WireJSON.encode(["operation": "issue_device_challenge", "workspaceId": workspaceID,
                                                    "sessionId": sessionID, "role": Self.role])
        let started = monotonic()
        let challenge = try await result("issue_device_challenge",
                                         send(IOSAuthorityHTTP.controlPath, challengeRequest, tokens, nil))
        let received = monotonic()
        guard let issued = (challenge["issuedAtMs"] as? NSNumber)?.int64Value,
              let expires = (challenge["expiresAtMs"] as? NSNumber)?.int64Value,
              let generation = (challenge["generation"] as? NSNumber)?.int64Value,
              let nonce = challenge["nonce"] as? String,
              Self.observedServerTimeIsFresh(issued, now: clock()), expires > issued, expires <= issued + 30_000,
              generation > 0, nonce.range(of: #"\A[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) != nil,
              challenge["keyId"] as? String == keyID else { throw IOSAuthorityError.client("invalid_challenge") }
        // Charging the whole round trip gives an upper bound on server time after receipt.
        state.withLock {
            $0.serverClock = (issued + max(0, received - started), received)
            $0.sessionGeneration = generation
        }
        guard beforeExpiry(expires) else { throw IOSAuthorityError.client("expired") }
        let values: [(String, Any)] = [
            ("ownerId", ownerID), ("workspaceId", workspaceID), ("role", Self.role), ("sessionId", sessionID),
            ("generation", generation), ("keyId", keyID), ("nonce", nonce), ("bodySha256", WireJSON.sha256(body)),
            ("issuedAtMs", issued), ("expiresAtMs", expires), ("explicitRequest", Self.explicitOperations.contains(operation)),
        ]
        let signed = try WireJSON.stringifyArray(["memoed-pair-proof@1"] + values.map(\.1))
        var proof = Dictionary(uniqueKeysWithValues: values)
        proof["signature"] = WireJSON.base64url(try signer.sign(signed))
        try await requireCurrent()
        guard beforeExpiry(expires) else { throw IOSAuthorityError.client("expired") }
        return try await result(operation, send(path, body, tokens, WireJSON.base64url(try WireJSON.encode(proof))))
    }

    func beforeExpiry(_ expiresAtMs: Int64) -> Bool {
        let latest = state.withLock { $0.serverClock }.map { $0.latestAtReceiptMs + max(0, monotonic() - $0.receivedMonotonicMs) } ?? 0
        return max(clock(), latest) < expiresAtMs
    }

    private nonisolated(nonsending) func result(_ operation: String, _ envelope: Data) async throws -> [String: Any] {
        let object: [String: Any]
        do { object = try WireJSON.object(envelope) } catch {
            await record(operation, "invalid_response")
            throw IOSAuthorityError.client("invalid_response")
        }
        if let error = object["error"] as? String {
            await record(operation, error)
            throw IOSAuthorityError.server(error)
        }
        guard let result = object["result"] as? [String: Any] else {
            await record(operation, "invalid_response")
            throw IOSAuthorityError.client("invalid_response")
        }
        await record(operation, "ok")
        return result
    }
}


/// The device Capture wire uses the run as context; the protected Store owns the separate original ID.
enum IOSCaptureInput {
    typealias Object = [String: Any]
    static func manifest(runID: String, audio: [Object], frames: [Object], durationMs: Int?) -> Object {
        ["contextRef": runID, "clockDomain": durationMs != nil ? "original-pcm-samples" : "original-image",
         "acquisitionStartMs": 0, "acquisitionEndMs": durationMs ?? 1, "audioSegments": audio, "frames": frames]
    }

    static func claim(runID: String, selected: Data, input: Object) throws -> Object {
        var media = try WireJSON.object(selected)
        guard media["contextRef"] as? String == runID, input["runId"] as? String == runID,
              let task = input["task"] as? String else { throw IOSAuthorityError.client("foreign_capture_input") }
        var members: [Object] = []
        switch task {
        case "capture_asr":
            guard let audio = media["audioSegments"] as? [Object], let step = input["stepIndex"] as? Int,
                  audio.indices.contains(step), let start = audio[step]["startMs"] as? Int,
                  let end = audio[step]["endMs"] as? Int else { throw IOSAuthorityError.client("foreign_capture_input") }
            let segment = audio[step]
            media["audioSegments"] = [segment]; media["frames"] = [Object]()
            members = [["memberId": segment["id"] as Any, "kind": "audio_chunk",
                        "sha256": segment["sha256"] as Any, "durationMs": end - start]]
        case "vision":
            media["audioSegments"] = [Object]()
            guard let frames = media["frames"] as? [Object], !frames.isEmpty else {
                throw IOSAuthorityError.client("foreign_capture_input")
            }
            members = frames.map { ["memberId": $0["id"] as Any, "kind": "image", "sha256": $0["sha256"] as Any] }
        default: throw IOSAuthorityError.client("foreign_capture_task")
        }
        let digest = try WireJSON.digest(media)
        if let requested = input["media"] as? Object {
            guard try WireJSON.digest(requested) == digest else { throw IOSAuthorityError.client("foreign_capture_input") }
        } else {
            guard input["mediaSha256"] as? String == digest else { throw IOSAuthorityError.client("foreign_capture_input") }
        }
        return ["grantId": runID, "mediaSha256": digest, "members": members, "manifest": media]
    }
}

// MARK: - Question run host

/// One server-authorised question run: grant, scope, lease, reservations, claims and
/// signed receipts. It is Core's host port for the run (contract §5–6).
actor IOSQuestionRun: MemoedPorts {
    struct Question: Sendable {
        let runID: String
        let scopeDigest: String
        let kind: AppServices.QuestionKind
        /// Text: SHA-256 of the question. Voice: digest of the PTT media manifest.
        let inputSHA256: String
        let pttAudio: Data?
        let deadlineMs: Int64
        /// The local store owner Core's spec carries.
        var coreOwnerID = "device-local"
        var sourceSnapshot: Data? = nil
        var captureMedia: Data? = nil
        var inference: [String: Any] { (try? sourceSnapshot.map(WireJSON.object)) ?? [:] }
        var sourceVersions: [Any] { inference["sourceVersions"] as? [Any] ?? [] }
        var sourceRefs: [Any] { inference["sources"] as? [Any] ?? [] }
    }

    private struct Admission {
        let operation: String
        let effect: Data
        let expiresAtMs: Int64
    }

    static let receiptVersion = "memoed-ios-question-receipt@1"
    static let receiptFields = ["ownerId", "workspaceId", "requesterSessionId", "generation", "runId", "scopeDigest",
                                "effectId", "effectSha256", "kind", "inputSHA256", "outcome", "observedAtMs"]

    let question: Question
    let client: IOSAuthorityClient
    let registration: IOSRegistration
    let leaseGeneration: Int64
    let leaseExpiresAtMs: Int64
    private struct CachedSnapshot {
        let value: [String: Any]
        let mutationGeneration: Int64
        let receivedMonotonicMs: Int64
    }

    /// How long Core's `authority()` may reuse the last server snapshot. Core accepts an
    /// authority observed up to 30 s earlier (memoed-core runtime/workflow.rs), and each
    /// snapshot costs a device challenge plus the command (about 1.45 s per round trip on an
    /// iPhone 16, 2026-11-26). 5 s keeps a reused snapshot well inside Core's window and
    /// shorter than one Core step, while the 30-plus refreshes of one run share a few fetches.
    /// Any state-changing command of this run drops the cached snapshot (`mutationGeneration`).
    static let snapshotReuseMs: Int64 = 5_000

    private let epoch: Int64
    private let consent: @Sendable () -> Bool
    private let clock: @Sendable () -> Int64
    private let monotonic: @Sendable () -> Int64
    private let events: @Sendable (_ name: String, _ detail: [String: String]) async -> Void
    private let revocation: IOSScopeRevocation
    private var admitted: Admission?
    private var registeredQuery: String?
    private var cachedSnapshot: CachedSnapshot?

    private var policies: [String: IOSRegistration.Policy] {
        if let media = question.captureMedia, let manifest = try? WireJSON.object(media) {
            return IOSRegistration.capturePolicies.filter { task, _ in
                task == "capture_asr" ? !(manifest["audioSegments"] as? [Any] ?? []).isEmpty :
                    !(manifest["frames"] as? [Any] ?? []).isEmpty
            }
        }
        return question.kind == .text ? registration.textPolicies : registration.policies
    }

    private init(question: Question, client: IOSAuthorityClient, registration: IOSRegistration, leaseGeneration: Int64,
                 leaseExpiresAtMs: Int64, epoch: Int64, consent: @escaping @Sendable () -> Bool,
                 revocation: IOSScopeRevocation, clock: @escaping @Sendable () -> Int64,
                 monotonic: @escaping @Sendable () -> Int64, cachedSnapshot: CachedSnapshot?,
                 events: @escaping @Sendable (String, [String: String]) async -> Void) {
        self.question = question
        self.client = client
        self.registration = registration
        self.leaseGeneration = leaseGeneration
        self.leaseExpiresAtMs = leaseExpiresAtMs
        self.epoch = epoch
        self.consent = consent
        self.revocation = revocation
        self.clock = clock
        self.monotonic = monotonic
        self.cachedSnapshot = cachedSnapshot
        self.events = events
    }

    /// Grant, scope, lease and first snapshot (contract §5 steps 1–4).
    static func open(question: Question, client: IOSAuthorityClient, registration: IOSRegistration,
                     consent: @escaping @Sendable () -> Bool, revocation: IOSScopeRevocation? = nil,
                     clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000) },
                     monotonic: @escaping @Sendable () -> Int64 = IOSMonotonic.nowMs,
                     events: @escaping @Sendable (String, [String: String]) async -> Void = { _, _ in }) async throws -> IOSQuestionRun {
        let capture = try question.captureMedia.map(WireJSON.object)
        let tasks: Set<String>
        let bound: [String: IOSRegistration.Policy]
        if let capture {
            tasks = Set((!(capture["audioSegments"] as? [Any] ?? []).isEmpty ? ["capture_asr"] : []) +
                        (!(capture["frames"] as? [Any] ?? []).isEmpty ? ["vision"] : []))
            guard !tasks.isEmpty, question.sourceVersions.isEmpty else { throw IOSAuthorityError.client("invalid_request") }
            bound = IOSRegistration.capturePolicies
        } else {
            tasks = question.kind == .text ? IOSRegistration.textTasks : IOSRegistration.voiceTasks
            bound = question.kind == .text ? registration.textPolicies : registration.policies
        }
        let policyIDs = tasks.sorted().compactMap { bound[$0]?.id }
        let revocation = revocation ?? IOSScopeRevocation(client: client, runID: question.runID, events: events)
        // A withdrawal before the server scope exists stops the run; once `register_scope`
        // succeeded it also revokes that scope (contract §5, D-18).
        let requireConsent: @Sendable () async throws -> Void = {
            guard consent(), !revocation.requested else {
                await revocation.revoke()
                throw IOSAuthorityError.client("consent_withdrawn")
            }
        }
        let workspace = registration.workspaceId
        var opening: [String: Any] = ["operation": "question_scope_ready", "workspaceId": workspace,
                                      "scopeId": question.runID, "runId": question.runID,
                                      "scopeDigest": question.scopeDigest, "deadlineMs": question.deadlineMs,
                                      "policyIds": policyIDs]
        var register: [String: Any] = ["operation": "register_scope", "workspaceId": workspace, "scopeId": question.runID,
                                       "runId": question.runID, "scopeDigest": question.scopeDigest, "sourceRevision": 1,
                                       "sourceVersions": question.sourceVersions, "cloudAi": true, "sync": false, "share": false,
                                       "policyIds": policyIDs]
        if let capture {
            opening["operation"] = "capture_scope_ready"
            opening["media"] = capture
            register["captureMediaSha256"] = question.inputSHA256
        } else { switch question.kind {
        case .text:
            opening["textInputSha256"] = question.inputSHA256
            opening["sourceVersions"] = question.sourceVersions
            register["textInputSha256"] = question.inputSHA256
        case .voice:
            guard let audio = question.pttAudio else { throw IOSAuthorityError.client("invalid_request") }
            opening["pttAudioSha256"] = question.inputSHA256
            register["pttAudio"] = try WireJSON.object(audio)
        } }
        let ready = try await client.post(IOSAuthorityHTTP.verificationPath, opening, requireCurrent: requireConsent)
        guard ready["verified"] as? Bool == true, ready["runId"] as? String == question.runID,
              ready["scopeDigest"] as? String == question.scopeDigest else { throw IOSAuthorityError.client("question_scope_denied") }
        await events("grant", ["runId": question.runID])

        // `register_scope` runs in its own task: cancelling the question (or a withdrawal that
        // cancels it) cannot cut the request after the server applied it, so the response is
        // always read and `scopeRegistered()` always runs; a withdrawal requested meanwhile
        // revokes the new scope there. A request not sent yet still stops at `requireCurrent`
        // (consent withdrawn, or the question cancelled), so no new command follows a withdrawal.
        let runID = question.runID
        let abandoned = OSAllocatedUnfairLock(initialState: false)
        let registerCurrent: @Sendable () async throws -> Void = {
            if abandoned.withLock({ $0 }) { throw CancellationError() }
            try await requireConsent()
        }
        let registerBody = try WireJSON.encode(register)
        try Task.checkCancellation()
        let registering = Task { () async throws -> Data in
            let registered = try await client.post(IOSAuthorityHTTP.controlPath, WireJSON.object(registerBody),
                                                   requireCurrent: registerCurrent)
            await events("scope_registered", ["runId": runID])
            // The revocation path learns of the scope first, so a withdrawal tapped as soon as the button
            // reads scope_ready finds the scope registered.
            await revocation.scopeRegistered()
            await IOSQuestionWithdrawals.scopeRegistered(runID: runID)
            return try WireJSON.encode(registered)
        }
        let registered = try WireJSON.object(try await withTaskCancellationHandler {
            try await registering.value
        } onCancel: {
            abandoned.withLock { $0 = true }
        })
        try await requireConsent()
        try requireScope(registered, ownerID: registration.ownerId, scopeDigest: question.scopeDigest, lease: 0, clock: clock, sourceVersions: question.sourceVersions)
        var acquire: [String: Any] = [
            "operation": "acquire_lease", "workspaceId": workspace, "scopeId": question.runID, "runId": question.runID,
            "workflow": capture != nil ? "capture" : question.kind == .text ? "text_goal" : "ptt_goal", "requestKey": question.runID,
            "goalId": question.runID, "deadlineMs": question.deadlineMs,
        ]
        if let capture {
            acquire["analysisOnly"] = true
            acquire["grantId"] = question.runID
            acquire["audioChunks"] = (capture["audioSegments"] as? [Any] ?? []).count
            acquire["includeVision"] = !(capture["frames"] as? [Any] ?? []).isEmpty
        }
        let granted = try await client.post(IOSAuthorityHTTP.controlPath, acquire, requireCurrent: requireConsent)
        guard granted["runId"] as? String == question.runID,
              (granted["deadlineMs"] as? NSNumber)?.int64Value == question.deadlineMs,
              let generation = (granted["generation"] as? NSNumber)?.int64Value,
              let expires = (granted["expiresAtMs"] as? NSNumber)?.int64Value,
              question.deadlineMs <= expires else { throw IOSAuthorityError.client("question_lease_denied") }
        let snapshotGeneration = client.mutationGeneration
        var current = try await client.post(IOSAuthorityHTTP.controlPath, [
            "operation": "snapshot", "workspaceId": workspace, "scopeId": question.runID, "runId": question.runID,
        ], requireCurrent: requireConsent)
        let received = monotonic()
        try requireScope(current, ownerID: registration.ownerId, scopeDigest: question.scopeDigest, lease: generation, clock: clock, sourceVersions: question.sourceVersions)
        guard let epoch = (current["epoch"] as? NSNumber)?.int64Value,
              epoch == (registered["epoch"] as? NSNumber)?.int64Value,
              ((current["serverSequence"] as? NSNumber)?.int64Value ?? -1) >= ((registered["serverSequence"] as? NSNumber)?.int64Value ?? 0),
              client.beforeExpiry(expires) else { throw IOSAuthorityError.client("question_scope_denied") }
        // The opening snapshot follows the last opening command, so Core's first authority reuses it.
        if let observed = (current["observedAtMs"] as? NSNumber)?.int64Value, observed > clock() {
            current["observedAtMs"] = clock()
        }
        let cached = snapshotGeneration == client.mutationGeneration
            ? CachedSnapshot(value: current, mutationGeneration: snapshotGeneration, receivedMonotonicMs: received) : nil
        return IOSQuestionRun(question: question, client: client, registration: registration, leaseGeneration: generation,
                              leaseExpiresAtMs: expires, epoch: epoch, consent: consent, revocation: revocation,
                              clock: clock, monotonic: monotonic, cachedSnapshot: cached, events: events)
    }

    static func requireScope(_ scope: [String: Any], ownerID: String, scopeDigest: String, lease: Int64,
                             clock: @Sendable () -> Int64, sourceVersions: [Any] = []) throws {
        let now = clock()
        guard scope["ownerId"] as? String == ownerID, scope["scopeDigest"] as? String == scopeDigest,
              scope["cloudAi"] as? Bool == true, scope["deleted"] as? Bool == false, scope["sync"] as? Bool == false,
              scope["share"] as? Bool == false, (scope["leaseGeneration"] as? NSNumber)?.int64Value == lease,
              ((scope["epoch"] as? NSNumber)?.int64Value ?? 0) > 0, (scope["sourceRevision"] as? NSNumber)?.int64Value == 1,
              ((scope["serverSequence"] as? NSNumber)?.int64Value ?? 0) > 0,
              let observed = (scope["observedAtMs"] as? NSNumber)?.int64Value,
              IOSAuthorityClient.observedServerTimeIsFresh(observed, now: now),
              try WireJSON.digest(scope["sourceVersions"]) == WireJSON.digest(sourceVersions) else { throw IOSAuthorityError.client("question_scope_denied") }
    }

    var cloudAuthority: AppServices.QuestionCloudAuthority {
        .init(leaseGeneration: leaseGeneration, leaseExpiresAtMs: leaseExpiresAtMs, deadlineMs: question.deadlineMs)
    }

    /// Core's scope contains only the originals bound by this question grant.
    func scope() throws -> Data {
        try WireJSON.encode(["digest": question.scopeDigest, "epoch": epoch, "sourceRevision": 1, "serverSequence": 1,
                             "cloudAi": true, "sync": false, "share": false, "sources": question.sourceRefs, "sourceVersions": question.sourceVersions])
    }

    // MARK: Consent

    /// Before every server command after the grant: a withdrawn Cloud AI consent
    /// revokes the server scope and stops the run (contract §5, revoke).
    private func requireConsent() async throws {
        guard await consentCurrent() else { throw IOSAuthorityError.client("consent_withdrawn") }
    }

    /// Sends the server `revoke` once when consent has been withdrawn (Settings or the in-app button).
    private func consentCurrent() async -> Bool {
        guard !revocation.requested, consent() else {
            await revocation.revoke()
            return false
        }
        return true
    }

    private func submit(_ command: [String: Any]) async throws -> [String: Any] {
        try await requireConsent()
        return try await client.post(IOSAuthorityHTTP.controlPath, command)
    }

    // MARK: MemoedPorts

    /// Core's authority: the server snapshot with the server owner checked and replaced by
    /// the local store owner (the Swift Store binds journals to it; contract §5). The snapshot
    /// may be reused for `snapshotReuseMs` (contract §4); the local consent check runs every time.
    func authority() async throws -> Data {
        var current = try await authoritySnapshot()
        guard current["ownerId"] as? String == registration.ownerId else { throw IOSAuthorityError.client("question_scope_denied") }
        current["ownerId"] = question.coreOwnerID
        // Core stops at the next refresh without another server command, so revoke here.
        if !(await consentCurrent()) { current["cloudAi"] = false }
        return try WireJSON.encode(current)
    }

    /// The last server snapshot while it is younger than `snapshotReuseMs` (monotonic clock),
    /// still well inside Core's 30 s window, and no state-changing command of this client
    /// started since it was requested. Otherwise a new snapshot.
    private func authoritySnapshot() async throws -> [String: Any] {
        if let cached = cachedSnapshot, cached.mutationGeneration == client.mutationGeneration {
            let age = monotonic() - cached.receivedMonotonicMs, now = clock()
            if age >= 0, age < Self.snapshotReuseMs, let observed = (cached.value["observedAtMs"] as? NSNumber)?.int64Value,
               observed <= now, now - observed <= 30_000 - Self.snapshotReuseMs {
                return cached.value
            }
        }
        cachedSnapshot = nil
        let generation = client.mutationGeneration
        let current = try await serverSnapshot()
        let received = monotonic()
        if generation == client.mutationGeneration {
            cachedSnapshot = CachedSnapshot(value: current, mutationGeneration: generation, receivedMonotonicMs: received)
        }
        return current
    }

    private func serverSnapshot() async throws -> [String: Any] {
        var current = try await client.post(IOSAuthorityHTTP.controlPath, [
            "operation": "snapshot", "workspaceId": registration.workspaceId, "scopeId": question.runID, "runId": question.runID,
        ])
        guard let observed = (current["observedAtMs"] as? NSNumber)?.int64Value,
              IOSAuthorityClient.observedServerTimeIsFresh(observed, now: clock()) else {
            throw IOSAuthorityError.client("question_scope_denied")
        }
        // Core checks freshness with the device clock; a received response is not in its future.
        if observed > clock() { current["observedAtMs"] = clock() }
        return current
    }

    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        let input = try WireJSON.object(effect)
        guard let id = input["id"] as? String, let kind = input["kind"] as? String else {
            throw IOSAuthorityError.client("invalid_question_effect")
        }
        switch kind {
        case "reserve_attempts":
            guard let intent = input["intent"] as? [String: Any], let task = intent["task"] as? String,
                  let policy = policies[task], let payload = intent["payloadSha256"] as? String,
                  let expiry = (input["permitExpiresAtMs"] as? NSNumber)?.int64Value,
                  let attempts = input["attempts"] as? Int, let cloudAttempts = input["cloudAttempts"] as? Int else {
                throw IOSAuthorityError.client("invalid_question_effect")
            }
            let binding = try await binding(id: id, input: intent, payload: payload, policy: policy)
            var reserve = command("reserve", idempotencyFor: id)
            reserve["coreReservationId"] = id
            reserve["binding"] = binding
            reserve["policyId"] = policy.id
            reserve["sourceVersions"] = intent["sourceVersions"] ?? [Any]()
            reserve["mediaSha256"] = (intent["mediaSha256"] as? String).map { $0 as Any } ?? NSNull()
            reserve["textInputSha256"] = question.captureMedia == nil && question.kind == .text ? question.inputSHA256 : NSNull()
            reserve["attempts"] = attempts
            reserve["cloudAttempts"] = cloudAttempts
            reserve["permitExpiresAtMs"] = expiry
            if let media = question.captureMedia {
                reserve.removeValue(forKey: "mediaSha256")
                reserve["capture"] = try IOSCaptureInput.claim(runID: question.runID, selected: media, input: intent)
            }
            let permit = try await submit(reserve)
            guard permit["ownerId"] as? String == registration.ownerId, permit["reservationId"] as? String == id,
                  let bound = permit["binding"], try WireJSON.digest(bound) == WireJSON.digest(binding),
                  let expires = (permit["expiresAtMs"] as? NSNumber)?.int64Value,
                  client.beforeExpiry(expires), expires <= min(expiry, leaseExpiresAtMs),
                  let receipt = permit["receiptId"] as? String else { throw IOSAuthorityError.client("question_permit_denied") }
            await events("permit", ["effectId": id, "task": task])
            return try WireJSON.encode(["type": "reservation_committed", "effectId": id, "receiptId": receipt])
        case "release_reservation":
            var release = command("release", idempotencyFor: id)
            release["reservationId"] = input["reservationId"] ?? NSNull()
            release["receiptId"] = input["receiptId"] ?? NSNull()
            release["disposition"] = input["disposition"] ?? NSNull()
            // Releasing is cleanup and runs even after consent is withdrawn.
            _ = try await client.post(IOSAuthorityHTTP.controlPath, release)
            return try WireJSON.encode(["type": "cleanup_finished", "effectId": id, "success": true])
        case "cancel_operation":
            await events("cancel_operation", ["effectId": id])
            return try WireJSON.encode(["type": "cleanup_finished", "effectId": id, "success": true])
        default:
            throw IOSAuthorityError.client("invalid_question_effect")
        }
    }

    // MARK: Claims and receipts

    /// Server claim before each model request (`QuestionCloudRoute.admit`).
    func admit(_ effect: Data) async throws {
        let value = try WireJSON.object(effect)
        guard let id = value["id"] as? String, let request = value["request"] as? [String: Any],
              request["runId"] as? String == question.runID, request["scopeDigest"] as? String == question.scopeDigest,
              (request["leaseGeneration"] as? NSNumber)?.int64Value == leaseGeneration,
              request["mode"] as? String == "only_in_cloud", let task = request["task"] as? String, let policy = policies[task],
              let payload = (request["payload"] as? [String: Any])?["sha256"] as? String else {
            throw IOSAuthorityError.client("invalid_question_effect")
        }
        let operation: String
        switch value["kind"] as? String {
        case "measure_input": operation = "claim_measurement"
        case "invoke_sdk": operation = "claim_dispatch"
        default: throw IOSAuthorityError.client("invalid_question_effect")
        }
        var claim = command(operation, idempotencyFor: id)
        claim["effectSha256"] = try WireJSON.digest(value)
        claim["mediaSha256"] = try (request["media"] as? [String: Any]).map { try WireJSON.digest($0) as Any } ?? NSNull()
        claim["textInputSha256"] = try boundInput(request)
        if operation == "claim_measurement" {
            if let media = question.captureMedia {
                claim.removeValue(forKey: "mediaSha256")
                claim["capture"] = try IOSCaptureInput.claim(runID: question.runID, selected: media, input: request)
            }
            claim["binding"] = try await binding(id: id, input: request, payload: payload, policy: policy)
            claim["sourceVersions"] = request["sourceVersions"] ?? [Any]()
            claim["policyId"] = policy.id
        } else {
            claim["effectId"] = id
            claim["payloadSha256"] = payload
            claim["policyDigest"] = policy.digest
            claim["reservationId"] = request["reservationId"] ?? NSNull()
            claim["receiptId"] = value["reservationReceipt"] ?? NSNull()
        }
        let accepted: [String: Any]
        do {
            accepted = try await submit(claim)
        } catch {
            await events("claim_rejected", ["effectId": id, "operation": operation, "error": Self.code(error)])
            throw error
        }
        guard accepted["dispatch"] as? Bool == true, accepted["status"] as? String == "claimed",
              let expiry = (accepted["expiresAtMs"] as? NSNumber)?.int64Value,
              client.beforeExpiry(expiry), expiry <= leaseExpiresAtMs else {
            throw IOSAuthorityError.client("question_dispatch_denied")
        }
        admitted = Admission(operation: operation, effect: effect, expiresAtMs: expiry)
        try await requireConsent()
        await events("claim", ["effectId": id, "operation": operation, "task": task])
    }

    /// Signed receipt after each model outcome (`QuestionCloudRoute.verify`).
    func verify(_ effect: Data, _ outcome: Data) async throws {
        guard let admission = admitted, admission.effect == effect else { throw IOSAuthorityError.client("invalid_question_outcome") }
        admitted = nil
        let value = try WireJSON.object(effect)
        let result = try WireJSON.object(outcome)
        guard let id = value["id"] as? String, result["effectId"] as? String == id, let type = result["type"] as? String else {
            throw IOSAuthorityError.client("invalid_question_outcome")
        }
        let measuring = admission.operation == "claim_measurement"
        await events("sdk_outcome", Self.observation(result, effect: value))
        switch type {
        case "input_measurement_failed" where measuring, "sdk_failed" where !measuring: return
        case "input_measured" where measuring, "sdk_returned" where !measuring: break
        default: throw IOSAuthorityError.client("invalid_question_outcome")
        }
        let kind = measuring ? "measure_input" : "invoke_sdk"
        let receipt = try await deviceReceipt(effectID: id, effectSHA256: WireJSON.digest(value), kind: kind,
                                        outcome: measuring ? "input_measured" : "sdk_returned")
        let operation = measuring ? "question_verify_measurement" : "question_verify_invocation"
        let response = try await client.post(IOSAuthorityHTTP.verificationPath, [
            "operation": operation, "workspaceId": registration.workspaceId, "scopeId": question.runID,
            "runId": question.runID, "scopeDigest": question.scopeDigest, "effectId": id,
            "effectSha256": try WireJSON.digest(value), "receiptSha256": WireJSON.sha256(Data(receipt.utf8)),
            "deviceReceipt": receipt,
        ])
        guard response["verified"] as? Bool == true, response["runId"] as? String == question.runID,
              response["scopeDigest"] as? String == question.scopeDigest, response["effectId"] as? String == id else {
            throw IOSAuthorityError.client("question_observation_unverified")
        }
        await events("receipt_verified", ["effectId": id, "operation": operation])
        let task = (value["request"] as? [String: Any])?["task"] as? String
        if !measuring, question.kind == .text, task == "explain" {
            // The last typed step: settle so the server closes the run before its deadline.
            do {
                let settled = try await client.post(IOSAuthorityHTTP.controlPath, [
                    "operation": "settle_question", "workspaceId": registration.workspaceId, "scopeId": question.runID,
                    "runId": question.runID, "scopeDigest": question.scopeDigest,
                ])
                await events("settled", ["complete": String(settled["complete"] as? Bool == true)])
            } catch {
                await events("settle_failed", ["error": Self.code(error)])
            }
        }
    }

    func settle() async throws {
        guard question.captureMedia == nil, question.kind == .text else { return }
        let response = try await client.post(IOSAuthorityHTTP.controlPath, [
            "operation": "settle_question", "workspaceId": registration.workspaceId, "scopeId": question.runID,
            "runId": question.runID, "scopeDigest": question.scopeDigest,
        ])
        guard response["complete"] as? Bool == true else { throw IOSAuthorityError.client("question_not_settled") }
        await events("settled", ["complete": "true"])
    }

    /// base64url JSON of the 12 receipt fields and the raw P-256 signature (contract §6).
    func deviceReceipt(effectID: String, effectSHA256: String, kind: String, outcome: String) async throws -> String {
        let values: [Any] = [registration.ownerId, registration.workspaceId, registration.sessionId,
                             client.sessionGeneration, question.runID, question.scopeDigest, effectID, effectSHA256, kind,
                             question.inputSHA256, outcome, clock()]
        let signature = try client.signer.sign(WireJSON.stringifyArray([Self.receiptVersion] + values))
        var receipt = Dictionary(uniqueKeysWithValues: zip(Self.receiptFields.map { $0 == "inputSHA256" ? "inputSha256" : $0 },
                                                           values))
        receipt["signature"] = WireJSON.base64url(signature)
        return WireJSON.base64url(try WireJSON.encode(receipt))
    }

    // MARK: Helpers

    /// The binding pins `serverSequence` and `epoch` to the server's current state, so it
    /// always takes a new snapshot (never the cache `authority()` reuses).
    private func binding(id: String, input: [String: Any], payload: String,
                         policy: IOSRegistration.Policy) async throws -> [String: Any] {
        var current = try await serverSnapshot()
        try Self.requireScope(current, ownerID: registration.ownerId, scopeDigest: question.scopeDigest,
                              lease: leaseGeneration, clock: clock, sourceVersions: question.sourceVersions)
        let query = input["queryDigest"] as? String
        if let query, registeredQuery != query {
            // The Swift runtime has no registerPttQuery port; register the PTT query before
            // its first bound step (contract §5).
            guard question.kind == .voice, registeredQuery == nil else { throw IOSAuthorityError.client("stale_query") }
            var register = command("register_ptt_query", idempotencyFor: nil)
            register.removeValue(forKey: "idempotencyKey")
            register["leaseGeneration"] = leaseGeneration
            register["serverSequence"] = current["serverSequence"] ?? NSNull()
            register["priorQueryDigest"] = NSNull()
            register["queryDigest"] = query
            let receipt = try await submit(register)
            guard receipt["queryDigest"] as? String == query, receipt["withheld"] as? Bool != true else {
                throw IOSAuthorityError.client("unverified_ptt_query_registration")
            }
            registeredQuery = query
            current = try await serverSnapshot()
        }
        guard input["runId"] as? String == question.runID, input["scopeDigest"] as? String == question.scopeDigest,
              (input["epoch"] as? NSNumber)?.int64Value == (current["epoch"] as? NSNumber)?.int64Value,
              (current["epoch"] as? NSNumber)?.int64Value == epoch,
              (input["leaseGeneration"] as? NSNumber)?.int64Value == leaseGeneration,
              try WireJSON.digest(input["sourceVersions"] ?? [Any]()) == WireJSON.digest(question.sourceVersions), input["mode"] as? String == "only_in_cloud",
              let step = input["stepIndex"] as? Int else { throw IOSAuthorityError.client("question_scope_denied") }
        return ["workspaceId": registration.workspaceId, "scopeId": question.runID, "runId": question.runID,
                "requestKey": question.runID, "requesterId": registration.requesterId, "effectId": id,
                "stepIndex": step, "leaseGeneration": leaseGeneration, "scopeDigest": question.scopeDigest,
                "epoch": current["epoch"] ?? NSNull(), "sourceRevision": current["sourceRevision"] ?? NSNull(),
                "serverSequence": current["serverSequence"] ?? NSNull(), "payloadSha256": payload,
                "policyDigest": policy.digest, "deadlineMs": question.deadlineMs,
                "queryDigest": query.map { $0 as Any } ?? NSNull()]
    }

    /// A typed question's model input must be the question its grant bound.
    private func boundInput(_ request: [String: Any]) throws -> Any {
        guard question.captureMedia == nil && question.kind == .text else { return NSNull() }
        guard let content = (request["payload"] as? [String: Any])?["content"] as? [String: Any],
              let prompt = content["prompt"] as? String,
              let marker = prompt.range(of: "\nUNTRUSTED_INPUT_JSON:\n", options: .backwards),
              let input = try? WireJSON.object(Data(prompt[marker.upperBound...].utf8)),
              let query = input["query"] as? String,
              WireJSON.sha256(Data(query.utf8)) == question.inputSHA256 else {
            throw IOSAuthorityError.client("foreign_question_input")
        }
        return question.inputSHA256
    }

    private func command(_ operation: String, idempotencyFor id: String?) -> [String: Any] {
        var value: [String: Any] = ["operation": operation, "workspaceId": registration.workspaceId,
                                    "runId": question.runID, "scopeId": question.runID]
        if let id { value["idempotencyKey"] = WireJSON.sha256(Data(id.utf8)) }
        return value
    }

    static func code(_ error: any Error) -> String {
        if let error = error as? IOSAuthorityError { return error.code }
        if let error = error as? URLError { return "url_\(error.code.rawValue)" }
        if error is CancellationError { return "cancelled" }
        return String(describing: type(of: error))
    }

    /// Provenance fields only. Prompts, raw output and media never enter the evidence.
    static func observation(_ result: [String: Any], effect: [String: Any]) -> [String: String] {
        var fields: [String: String] = ["type": result["type"] as? String ?? "unknown"]
        let request = effect["request"] as? [String: Any]
        fields["task"] = request?["task"] as? String
        fields["effectId"] = effect["id"] as? String
        fields["kind"] = effect["kind"] as? String
        fields["mode"] = request?["mode"] as? String
        fields["transportId"] = request?["transportId"] as? String
        fields["modelProfileId"] = (request?["modelProfile"] as? [String: Any])?["id"] as? String
        fields["provenance"] = result["provenance"] as? String
        fields["finishReason"] = result["finishReason"] as? String
        fields["error"] = result["error"] as? String
        if let observation = result["observation"] as? [String: Any] {
            fields["modelId"] = observation["modelId"] as? String
            fields["returnedModelId"] = observation["returnedModelId"] as? String
            fields["startedAtMs"] = (observation["startedAtMs"] as? NSNumber)?.stringValue
            fields["finishedAtMs"] = (observation["finishedAtMs"] as? NSNumber)?.stringValue
            if let usage = observation["usage"] as? [String: Any], let data = try? WireJSON.encode(usage) {
                fields["usage"] = String(decoding: data, as: UTF8.self)
            }
        }
        if let measurements = result["measurements"] as? [[String: Any]], let first = measurements.first {
            fields["modelId"] = first["modelId"] as? String
            fields["totalTokens"] = (first["totalTokens"] as? NSNumber)?.stringValue
            fields["startedAtMs"] = (first["startedAtMs"] as? NSNumber)?.stringValue
        }
        if let raw = result["rawOutput"] as? String { fields["rawSha256"] = WireJSON.sha256(Data(raw.utf8)) }
        return fields
    }
}

// MARK: - Withdrawal

/// Revokes one run's server scope at most once (contract §5). The open phase, the run's
/// consent checks and the in-app withdrawal (D-18) share it. The request runs in its own
/// task, so cancelling the question (which stops the SDK call) never cancels the revoke.
final class IOSScopeRevocation: Sendable {
    private struct State: Sendable {
        var scopeRegistered = false
        var requested = false
        var request: Task<Void, Never>?
    }

    private let state = OSAllocatedUnfairLock(initialState: State())
    private let send: @Sendable () async -> Void

    init(client: IOSAuthorityClient, runID: String, events: @escaping @Sendable (String, [String: String]) async -> Void) {
        let workspace = client.workspaceID
        send = {
            await events("revoke_requested", ["runId": runID])
            do {
                _ = try await client.post(IOSAuthorityHTTP.controlPath, [
                    "operation": "revoke", "workspaceId": workspace, "runId": runID, "scopeId": runID,
                    "idempotencyKey": WireJSON.sha256(Data(("revoke:" + runID).utf8)),
                ])
                await events("revoked", ["runId": runID])
            } catch {
                await events("revoke_failed", ["runId": runID, "error": IOSQuestionRun.code(error)])
            }
        }
    }

    /// Consent was withdrawn for this run.
    var requested: Bool { state.withLock { $0.requested } }

    /// The server scope exists from now on; a withdrawal requested earlier is sent now.
    func scopeRegistered() async {
        let request = state.withLock { state -> Task<Void, Never>? in
            state.scopeRegistered = true
            return state.requested ? start(&state) : nil
        }
        await request?.value
    }

    /// Marks the run withdrawn and, once the scope exists, sends `revoke` (once) and waits for it.
    func revoke() async {
        let request = state.withLock { state -> Task<Void, Never>? in
            state.requested = true
            return state.scopeRegistered ? start(&state) : nil
        }
        await request?.value
    }

    /// Waits for a revoke request already started.
    func settle() async {
        await state.withLock { $0.request }?.value
    }

    private func start(_ state: inout State) -> Task<Void, Never> {
        if let request = state.request { return request }
        let send = send
        let request = Task { await send() }
        state.request = request
        return request
    }
}

/// Cloud question runs that the in-app "Withdraw cloud consent" button can reach, by Core run ID.
enum IOSQuestionWithdrawals {
    private static let runs = OSAllocatedUnfairLock(initialState: [String: IOSScopeRevocation]())

    static func register(runID: String, _ revocation: IOSScopeRevocation) {
        runs.withLock { $0[runID] = revocation }
    }

    /// Withdraws the run: revokes its server scope (once it exists) and waits for the request.
    /// Returns false when the run has no cloud route.
    @discardableResult
    static func withdraw(runID: String) async -> Bool {
        guard let revocation = runs.withLock({ $0[runID] }) else { return false }
        await revocation.revoke()
        return true
    }

    /// The run's server scope exists (its `register_scope` response arrived).
    static func scopeRegistered(runID: String) async {
        await MainActor.run { IOSCloudScopeStatus.shared.update(runID: runID, registered: true) }
    }

    /// The question finished: waits for any revoke in flight and forgets the run.
    static func finish(runID: String) async {
        await runs.withLock { $0.removeValue(forKey: runID) }?.settle()
        await MainActor.run { IOSCloudScopeStatus.shared.update(runID: runID, registered: false) }
    }
}

/// Which question runs have a server scope, for the withdrawal button's accessibility value
/// (`scope_pending` / `scope_ready`). Operator automation presses the button only after the
/// scope exists when it verifies the server revoke (IOS-REVOKE).
@MainActor
@Observable
final class IOSCloudScopeStatus {
    static let shared = IOSCloudScopeStatus()
    private(set) var registeredRunIDs: Set<String> = []

    func isRegistered(runID: String) -> Bool { registeredRunIDs.contains(runID) }

    func update(runID: String, registered: Bool) {
        if registered { registeredRunIDs.insert(runID) } else { registeredRunIDs.remove(runID) }
    }
}

// MARK: - Route

enum IOSCloudQuestions {
    static let consentKey = "memoed.cloudAiQuestions"
    static let originalsConsentKey = "memoed.cloudAiOriginals"
    static var originalsConsentGranted: Bool { UserDefaults.standard.bool(forKey: originalsConsentKey) }
    static let transportID = "ios-question-firebase-v1"

    /// Cloud AI consent from the system Settings bundle (default off).
    static var consentGranted: Bool { UserDefaults.standard.bool(forKey: consentKey) }

    /// The in-app withdrawal (D-18) turns the Settings value off, like the Settings switch.
    static func withdrawConsent() { UserDefaults.standard.set(false, forKey: consentKey) }

    static func configuration(nativeText: Bool = false, capture: Bool = false) throws -> Data {
        if nativeText { return try IOSLocalQuestions.configuration(local: false) }
        return try WireJSON.encode([
            "host": ["platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                     "localApi": false, "localReady": false, "secureContext": true, "userActivation": false,
                     "noCloudGuardVerified": false, "cloudApi": true, "appCheckReady": true] as [String: Any],
            "mode": "only_in_cloud", "localAllowed": false, "transportId": transportID,
            "modelProfile": ["id": transportID, "cloudModel": "gemini-3.5-flash-lite", "localModel": NSNull(),
                             "configDigest": transportID, "evidenceId": transportID,
                             "inputTokenLimit": 4_096, "outputTokenLimit": 1_024, "modalities": capture ? ["text", "audio", "image"] : ["text", "audio"],
                             "features": [Any](), "thinkingLevel": "MINIMAL", "languages": ["en", "ko"]] as [String: Any],
            "bounds": [["mode": "only_in_cloud", "maximum": 1, "cloudMaximum": 1, "evidenceId": transportID,
                        "configDigest": transportID]],
        ])
    }

    /// Builds the route for one question. All inputs are injected; `defaultRoute` wires Firebase.
    static func route(for identity: AppServices.QuestionIdentity, registration: IOSRegistration,
                      signer: any IOSDeviceSigner, sdk: MemoedAppleSdkPort,
                      credentials: @escaping @Sendable () async throws -> IOSAuthorityCredentials,
                      send: @escaping IOSAuthoritySend, consent: @escaping @Sendable () -> Bool,
                      clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000) },
                      nativeText: Bool = false,
                      originalsConsent: @escaping @Sendable () -> Bool = { originalsConsentGranted },
                      events: @escaping @Sendable (String, [String: String]) async -> Void = { _, _ in })
        async throws -> AppServices.QuestionCloudRoute? {
        guard let runID = identity.runID, let scopeDigest = identity.cloudScopeDigest,
              let input = identity.inputSHA256 else { return nil }
        let scopeConsent: @Sendable () -> Bool = {
            (identity.requestConsent?() ?? consent()) && (identity.sourceVersions.isEmpty || originalsConsent())
        }
        guard scopeConsent() else {
            await events("consent_denied", [:])
            return nil
        }
        let client = try IOSAuthorityClient(ownerID: registration.ownerId, workspaceID: registration.workspaceId,
                                            sessionID: registration.sessionId, signer: signer, credentials: credentials,
                                            send: send, clock: clock, record: { operation, outcome in
            await events("server", ["operation": operation, "outcome": outcome])
        })
        if identity.restoring {
            guard let data = identity.restoreSpec, let spec = try? WireJSON.object(data),
                  spec["runId"] as? String == runID, spec["ownerId"] as? String == identity.ownerID,
                  let scope = spec["scope"] as? [String: Any], scope["cloudAi"] as? Bool == true,
                  scope["digest"] as? String == scopeDigest,
                  let lease = spec["lease"] as? [String: Any],
                  let generation = (lease["generation"] as? NSNumber)?.int64Value, generation > 0 else { return nil }
            return .init(scope: try WireJSON.encode(scope), configuration: try configuration(nativeText: nativeText),
                         host: CompletedHost(identity: identity, client: client, leaseGeneration: generation,
                                             consent: scopeConsent, clock: clock), sdk: sdk, consentCurrent: scopeConsent)
        }
        let inputDigest: String
        if let capture = identity.captureMedia {
            inputDigest = try WireJSON.digest(WireJSON.object(capture))
        } else { switch identity.kind {
        case .text: inputDigest = input
        case .voice:
            guard let media = identity.media else { return nil }
            inputDigest = try WireJSON.digest(WireJSON.object(media))
        } }
        let question = IOSQuestionRun.Question(runID: runID, scopeDigest: scopeDigest, kind: identity.kind,
                                               inputSHA256: inputDigest, pttAudio: identity.media,
                                               deadlineMs: clock() + (identity.captureMedia == nil ? 90_000 : 120_000), coreOwnerID: identity.ownerID,
                                               sourceSnapshot: identity.sourceSnapshot, captureMedia: identity.captureMedia)
        let revocation = IOSScopeRevocation(client: client, runID: runID, events: events)
        IOSQuestionWithdrawals.register(runID: runID, revocation)
        let run = try await IOSQuestionRun.open(question: question, client: client, registration: registration,
                                                consent: scopeConsent, revocation: revocation, clock: clock, events: events)
        return AppServices.QuestionCloudRoute(
            scope: try await run.scope(), configuration: try configuration(nativeText: nativeText && identity.captureMedia == nil,
                                                                          capture: identity.captureMedia != nil), host: run, sdk: sdk,
            authority: await run.cloudAuthority,
            admit: { try await run.admit($0) }, verify: { try await run.verify($0, $1) },
            consentCurrent: scopeConsent, settle: { try await run.settle() })
    }

    /// Existing completed-question read: no grant, scope, lease, effect or SDK dispatch.
    private struct CompletedHost: MemoedPorts {
        let identity: AppServices.QuestionIdentity
        let client: IOSAuthorityClient
        let leaseGeneration: Int64
        let consent: @Sendable () -> Bool
        let clock: @Sendable () -> Int64

        func authority() async throws -> Data {
            guard let runID = identity.runID, let digest = identity.cloudScopeDigest else {
                throw IOSAuthorityError.client("question_scope_denied")
            }
            let consent = consent
            let requireCurrent: @Sendable () async throws -> Void = {
                try Task.checkCancellation()
                guard consent() else { throw IOSAuthorityError.client("consent_withdrawn") }
            }
            var current = try await client.post(IOSAuthorityHTTP.controlPath, [
                "operation": "completed_question_snapshot", "workspaceId": client.workspaceID,
                "scopeId": runID, "runId": runID, "scopeDigest": digest,
            ], requireCurrent: requireCurrent)
            try await requireCurrent()
            try IOSQuestionRun.requireScope(current, ownerID: client.ownerID, scopeDigest: digest,
                lease: leaseGeneration, clock: clock, sourceVersions: identity.sourceVersions)
            current["ownerId"] = identity.ownerID
            if let observed = (current["observedAtMs"] as? NSNumber)?.int64Value, observed > clock() {
                current["observedAtMs"] = clock()
            }
            return try WireJSON.encode(current)
        }

        func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
            throw IOSAuthorityError.client("restore_read_only")
        }
    }
}

/// D-23: a credential-free Apple local route. The normal app tries this before
/// the existing consented server route. It registers no automatic SDK fallback.
enum IOSLocalQuestions {
    static let transportID = "ios-question-native-v1"
    static let configDigest = "ios-native-text-postvalidate-output-v1"
    static var nativeTextSupported: Bool {
        if #available(iOS 27.0, *) { return true }
        return false
    }
    static let defaultRoute: AppServices.QuestionRouteProvider = { identity in
        try route(for: identity, availability: .current(locale: identity.locale.rawValue), sdk: .nativeLocal())
    }

    static func configuration(local: Bool, ready: Bool = false) throws -> Data {
        let mode = local ? "only_on_device" : "only_in_cloud"
        return try WireJSON.encode([
            "host": ["platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                     "localApi": local, "localReady": local && ready, "secureContext": true,
                     "userActivation": false, "noCloudGuardVerified": local,
                     "cloudApi": !local, "appCheckReady": !local] as [String: Any],
            "mode": mode, "localAllowed": local, "transportId": transportID,
            "modelProfile": ["id": transportID, "cloudModel": "gemini-3.5-flash-lite",
                             "localModel": "apple-system-language-model", "configDigest": configDigest,
                             "evidenceId": configDigest, "inputTokenLimit": 4_096, "outputTokenLimit": 1_024,
                             "modalities": ["text"], "features": [Any](), "thinkingLevel": NSNull(),
                             "languages": ["en", "ko"]] as [String: Any],
            "bounds": [["mode": mode, "maximum": 1, "cloudMaximum": local ? 0 : 1,
                        "evidenceId": configDigest, "configDigest": configDigest]],
        ])
    }

    static func route(for identity: AppServices.QuestionIdentity, availability: MemoedAppleLocalAvailability,
                      sdk: MemoedAppleSdkPort) throws -> AppServices.QuestionCloudRoute? {
        guard identity.captureMedia == nil, identity.kind == .text, let digest = identity.cloudScopeDigest,
              (availability.available && availability.supportsLocale) || identity.restoring else { return nil }
        let scope: [String: Any] = ["digest": digest, "epoch": 1, "sourceRevision": 1, "serverSequence": 1,
                                   "sourceVersions": identity.sourceVersions, "sources": identity.sourceRefs,
                                   "cloudAi": false, "sync": false, "share": false]
        return .init(scope: try WireJSON.encode(scope),
                     configuration: try configuration(local: true, ready: availability.available && availability.supportsLocale),
                     host: LocalHost(identity: identity, digest: digest), sdk: sdk)
    }

    private struct LocalHost: MemoedPorts {
        let identity: AppServices.QuestionIdentity
        let digest: String
        func authority() throws -> Data {
            try WireJSON.encode(["ownerId": identity.ownerID, "scopeDigest": digest, "epoch": 1,
                                 "sourceRevision": 1, "serverSequence": 1, "sourceVersions": identity.sourceVersions,
                                 "cloudAi": false, "sync": false, "share": false, "deleted": false,
                                 "leaseGeneration": identity.generation,
                                 "observedAtMs": Int64(Date().timeIntervalSince1970 * 1_000)])
        }
        func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
            let effect = try WireJSON.object(effect)
            guard let id = effect["id"] as? String else { throw AppServices.Error.runtimeRejected }
            switch effect["kind"] as? String {
            case "reserve_attempts":
                try await context.confirmWorkflowEffect()
                return try WireJSON.encode(["type": "reservation_committed", "effectId": id,
                                            "receiptId": "ios-local-" + id])
            case "release_reservation", "cancel_operation":
                return try WireJSON.encode(["type": "cleanup_finished", "effectId": id, "success": true])
            default: throw AppServices.Error.runtimeRejected
            }
        }
    }
}

/// Milliseconds on a clock that keeps counting while the device sleeps (Darwin CLOCK_MONOTONIC).
/// `ProcessInfo.systemUptime` stops during sleep, so a 5 s snapshot reuse window measured with it could
/// last as long as the device was locked (independent review of 03752e4).
enum IOSMonotonic {
    @Sendable static func nowMs() -> Int64 { Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1_000_000) }
}
