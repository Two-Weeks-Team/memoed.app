import CryptoKit
import FirebaseAILogic
import Foundation
import MemoedFirebase
import os
import Testing
@testable import Memoed

/// The iOS question route against a synthetic server double that implements
/// docs/execution/v5.5/ios-question-authority-contract.md: device proofs, grant, scope,
/// lease, permits, claims and signed receipts, each signature checked with CryptoKit.
/// Synthetic data only; no Firebase, network or model.
@Suite("iOS cloud question route (synthetic authority)")
struct IOSCloudQuestionsTests {
    @Test func textQuestionRunsThroughGrantClaimsAndSignedReceipts() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en)

        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 2 && result.ledger.committed == 2)
        let server = harness.server
        #expect(await server.rejectedProofs == 0)
        #expect(await server.count("question_scope_ready") == 1)
        #expect(await server.count("register_scope") == 1)
        #expect(await server.count("acquire_lease") == 1)
        #expect(await server.count("reserve") == 2)
        #expect(await server.count("claim_measurement") == 2)
        #expect(await server.count("claim_dispatch") == 2)
        #expect(await server.verifiedReceipts == 4)
        #expect(await server.count("settle_question") == 1)
        #expect(await server.explicitOperations == ["question_scope_ready", "register_scope", "acquire_lease"])
        #expect(await harness.model.payloads.map(\.kind) == ["measure", "generate", "measure", "generate"])
        try await app.close()
    }

    @Test func voiceQuestionRegistersItsTranscriptBeforeThePlanStep() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let result = try await app.startQuestion(.voice(Self.wave()), locale: .ko)

        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 3)
        let operations = await harness.server.operations
        let registered = try #require(operations.firstIndex(of: "register_ptt_query"))
        let planReserve = try #require(operations.indices.filter { operations[$0] == "reserve" }.dropFirst().first)
        #expect(registered < planReserve)
        #expect(await harness.server.verifiedReceipts == 6)
        #expect(await harness.server.rejectedProofs == 0)
        try await app.close()
    }

    @Test func deniedConsentSendsNothing() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status == "deferred")
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        #expect(await harness.model.payloads.isEmpty)
        // No Firebase ID token or App Check token was requested.
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    /// C2: only the harness G1 launch (`MEMOED_ROUTE_PROBE=1`) exchanges App Check and signs in.
    /// Every other launch, consent on or off, makes no Firebase request.
    @Test func launchWithoutTheOperatorProbeMakesNoFirebaseRequest() {
        let probes = OSAllocatedUnfairLock(initialState: 0)
        let probe: @Sendable ([String: Any], IOSRegistration?) -> Void = { _, _ in probes.withLock { $0 += 1 } }
        RouteStatus.write(firebase: "configured", environment: [:], probe: probe)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_PROBE": "0"], probe: probe)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_RUN": "ios-cloud-1"], probe: probe)
        #expect(probes.withLock { $0 } == 0)
        RouteStatus.write(firebase: "missing", environment: ["MEMOED_ROUTE_PROBE": "1"], probe: probe)
        #expect(probes.withLock { $0 } == 0)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_PROBE": "1"], probe: probe)
        #expect(probes.withLock { $0 } == 1)
    }

    /// D-18: the in-app withdrawal turns the run into a withdrawn run: one server revoke, no
    /// claim or SDK call after it, and the answer is never returned.
    @Test func inAppWithdrawalRevokesOnceStopsTheSDKAndHidesTheAnswer() async throws {
        let harness = try Harness()
        let app = try harness.services()
        #expect(!app.withdrawCloudQuestion())
        let question = OSAllocatedUnfairLock<Task<AppServices.QuestionRun, any Error>?>(initialState: nil)
        let withdrew = OSAllocatedUnfairLock(initialState: false)
        await harness.model.setWithdrawConsentAfterFirstMeasure {
            // What MemoryModel.withdrawCloudConsent does: consent off, withdraw, stop the SDK call.
            harness.consent.withLock { $0 = false }
            withdrew.withLock { $0 = app.withdrawCloudQuestion() }
            question.withLock { $0?.cancel() }
        }
        let task = Task { try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en) }
        question.withLock { $0 = task }
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) { try await task.value }

        #expect(withdrew.withLock { $0 })
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        #expect(!app.withdrawCloudQuestion())
        try await app.close()
    }

    /// D-18: a withdrawal without cancelling still revokes once and never returns the answer.
    @Test func inAppWithdrawalWithoutCancelDoesNotReturnTheAnswer() async throws {
        let harness = try Harness()
        let app = try harness.services()
        await harness.model.setWithdrawConsentAfterFirstMeasure {
            harness.consent.withLock { $0 = false }
            _ = app.withdrawCloudQuestion()
        }
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) {
            _ = try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en)
        }
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        try await app.close()
    }

    /// D-18: the button exists only for a question that can take the cloud route.
    @MainActor @Test func withdrawalButtonNeedsConsentAndACloudQuestion() {
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: false, mode: .cloudWithConsent))
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: true, mode: .onDeviceOnly))
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: false, consent: true, mode: .cloudWithConsent))
        #expect(MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: true, mode: .cloudWithConsent))
        let model = MemoryModel(questionRoute: nil)
        #expect(!model.offersCloudWithdrawal)
        model.withdrawCloudConsent()
        #expect(!model.offersCloudWithdrawal)
    }

    @Test func onDeviceOnlyHoldsWithoutAskingTheProvider() async throws {
        let harness = try Harness()
        let app = try harness.services(mode: .onDeviceOnly)
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(!["ready", "in_flight", "completed"].contains(result.status))
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        #expect(await harness.model.payloads.isEmpty)
        try await app.close()
    }

    @Test func consentWithdrawnBeforeDispatchRevokesAndSendsNoGeneration() async throws {
        let harness = try Harness()
        await harness.model.setWithdrawConsentAfterFirstMeasure { harness.consent.withLock { $0 = false } }
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status != "completed")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        try await app.close()
    }

    @Test func rejectedAppCheckLeavesTheQuestionLocal() async throws {
        let harness = try Harness(rejectAppCheck: true)
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status == "deferred")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.denied >= 1)
        #expect(await harness.model.payloads.isEmpty)
        try await app.close()
    }

    @Test func enrollmentProvesPossessionOfTheDeviceKey() async throws {
        let harness = try Harness()
        let client = try IOSAuthorityClient(ownerID: Harness.owner, workspaceID: Harness.workspace, sessionID: "ios-session-2",
                                            signer: harness.signer, credentials: { .init(idToken: "synthetic", appCheck: "synthetic") },
                                            send: harness.server.send)
        let config = IOSEnrollmentConfigFixture.config(sessionID: "ios-session-2")
        let registration = try await IOSEnrollmentConfigFixture.register(client: client, config: config, signer: harness.signer)
        #expect(registration.isValid)
        #expect(registration.requesterId == "device-synthetic-2")
        #expect(registration.keyStorage == "software_simulator")
        #expect(await harness.server.enrolled == 1)
    }

    @Test func signedBytesMatchJavaScriptStringify() throws {
        let bytes = try WireJSON.stringifyArray(["memoed-ios-question-receipt@1", "owner", Int64(1), true, "a\"b\\c\n"])
        #expect(String(decoding: bytes, as: UTF8.self) == #"["memoed-ios-question-receipt@1","owner",1,true,"a\"b\\c\n"]"#)
        let canonical = try WireJSON.canonical(["b": [1, NSNull(), false] as [Any], "a": ["z": "y"]])
        #expect(canonical == #"{"a":{"z":"y"},"b":[1,null,false]}"#)
        #expect(try WireJSON.digest(["a": 1]) == WireJSON.sha256(Data(#"{"a":1}"#.utf8)))
        let signer = try SoftwareSigner()
        let keyID = WireJSON.sha256(Data(("\"" + WireJSON.base64url(signer.spki) + "\"").utf8))
        let client = try IOSAuthorityClient(ownerID: "o", workspaceID: "w", sessionID: "s", signer: signer,
                                            credentials: { .init(idToken: "", appCheck: "") }, send: { _, _, _, _ in Data() })
        #expect(client.keyID == keyID)
    }

    @Test func registrationRejectsUnsafeOriginsAndPolicies() throws {
        let valid = Harness.registration(signer: try SoftwareSigner())
        #expect(valid.isValid)
        for origin in ["http://api.memoed.example", "https://api.memoed.example/path", "https://user@api.memoed.example"] {
            #expect(!Harness.registration(signer: try SoftwareSigner(), origin: origin).isValid, "\(origin)")
        }
        let missing = IOSRegistration(schemaVersion: 1, authorityOrigin: valid.authorityOrigin, firebaseAppId: valid.firebaseAppId,
                                      ownerId: valid.ownerId, workspaceId: valid.workspaceId, requesterId: valid.requesterId,
                                      sessionId: valid.sessionId, policies: [:], textPolicies: valid.textPolicies,
                                      keyTag: valid.keyTag, keyStorage: valid.keyStorage, attestationStage: valid.attestationStage)
        #expect(!missing.isValid)
    }

    static func wave(payloadSize: UInt32 = 320) -> Data {
        var bytes = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ number: T) {
            var value = number.littleEndian
            Swift.withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
        }
        append(36 + payloadSize)
        bytes.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(16_000)); append(UInt32(32_000))
        append(UInt16(2)); append(UInt16(16))
        bytes.append(contentsOf: "data".utf8)
        append(payloadSize)
        bytes.append(Data(repeating: 0, count: Int(payloadSize)))
        return bytes
    }
}

// MARK: - Harness

private struct Harness {
    static let owner = "synthetic-owner-uid"
    static let workspace = "ios-workspace-synthetic"
    static let session = "ios-session-1"

    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let signer: SoftwareSigner
    let server: SyntheticAuthority
    let model = SyntheticModel()
    let consent: OSAllocatedUnfairLock<Bool>
    let credentialCalls = OSAllocatedUnfairLock(initialState: 0)
    let registration: IOSRegistration

    init(consent: Bool = true, rejectAppCheck: Bool = false) throws {
        signer = try SoftwareSigner()
        server = SyntheticAuthority(owner: Self.owner, rejectAppCheck: rejectAppCheck)
        self.consent = OSAllocatedUnfairLock(initialState: consent)
        registration = Self.registration(signer: signer)
    }

    static func registration(signer: SoftwareSigner, origin: String = "https://authority.memoed.example") -> IOSRegistration {
        let policy = { (name: String) in IOSRegistration.Policy(id: "policy-" + name, digest: WireJSON.sha256(Data(name.utf8))) }
        return IOSRegistration(
            schemaVersion: 1, authorityOrigin: origin, firebaseAppId: "1:000000000000:ios:0000000000000000",
            ownerId: owner, workspaceId: workspace, requesterId: "device-synthetic", sessionId: session,
            policies: ["ptt_asr": policy("ptt_asr"), "plan": policy("voice-plan"), "explain": policy("voice-explain")],
            textPolicies: ["plan": policy("text-plan"), "explain": policy("text-explain")],
            keyTag: IOSRegistration.keyTag(sessionId: session), keyStorage: signer.storage, attestationStage: "debug")
    }

    func services(mode: AppServices.QuestionMode = .cloudWithConsent) throws -> AppServices {
        let registration = registration, signer = signer, server = server, model = model, consent = consent
        let credentialCalls = credentialCalls
        Task { await server.register(spki: signer.spki, session: Self.session) }
        return try AppServices(root: root, questionRoute: { identity in
            await server.register(spki: signer.spki, session: Self.session)
            return try await IOSCloudQuestions.route(
                for: identity, registration: registration, signer: signer, sdk: model.port(),
                credentials: {
                    credentialCalls.withLock { $0 += 1 }
                    return .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check")
                },
                send: server.send, consent: { consent.withLock { $0 } })
        }, questionMode: { mode })
    }
}

private enum IOSEnrollmentConfigFixture {
    static func config(sessionID: String) -> IOSEnrollment.Config {
        let reg = Harness.registration(signer: try! SoftwareSigner())
        let data = try! JSONSerialization.data(withJSONObject: [
            "authorityOrigin": reg.authorityOrigin, "workspaceId": Harness.workspace, "sessionId": sessionID,
            "policies": reg.policies.mapValues { ["id": $0.id, "digest": $0.digest] },
            "textPolicies": reg.textPolicies.mapValues { ["id": $0.id, "digest": $0.digest] },
        ])
        return IOSEnrollment.decode(WireJSON.base64url(data))!
    }

    static func register(client: IOSAuthorityClient, config: IOSEnrollment.Config,
                         signer: SoftwareSigner) async throws -> IOSRegistration {
        try await IOSEnrollment.register(client: client, config: config,
                                         firebaseAppID: "1:000000000000:ios:0000000000000000", signer: signer)
    }
}

// MARK: - Synthetic model transport

private actor SyntheticModel {
    struct Payload: Sendable {
        let kind: String
        let audio: Int
    }

    private(set) var payloads: [Payload] = []
    private var withdraw: (@Sendable () -> Void)?

    func setWithdrawConsentAfterFirstMeasure(_ action: @escaping @Sendable () -> Void) { withdraw = action }

    nonisolated func port() -> MemoedAppleSdkPort {
        MemoedAppleSdkPort(transport: { _, _, _ in
            .init(countTokens: { await self.measure($0) }, generate: { await self.generate($0) })
        })
    }

    private func measure(_ contents: [ModelContent]) -> Int {
        payloads.append(.init(kind: "measure", audio: contents.flatMap(\.parts).filter { $0 is InlineDataPart }.count))
        if let withdraw { withdraw(); self.withdraw = nil }
        return 24
    }

    private func generate(_ contents: [ModelContent]) -> MemoedAppleSdkPort.ModelResponse {
        let parts = contents.flatMap(\.parts)
        let audio = parts.filter { $0 is InlineDataPart }.count
        let plans = payloads.filter { $0.kind == "generate" && $0.audio == 0 }.count
        payloads.append(.init(kind: "generate", audio: audio))
        if audio > 0 {
            let prompt = parts.compactMap { ($0 as? TextPart)?.text }.joined()
            let ref = prompt.range(of: #"[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}"#, options: .regularExpression)
                .map { String(prompt[$0]) } ?? ""
            return .init(rawOutput: #"{"type":"transcript","inputRef":"\#(ref)","text":"등대에 무엇을 챙길까요?","uncertainty":"low","method":"speech_transcription"}"#,
                         finishReason: "stop", modelVersion: "gemini-3.5-flash-lite", usage: ["inputTokens": 24])
        }
        let raw = plans == 0 ? #"{"type":"plan","steps":[]}"#
            : #"{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"#
        return .init(rawOutput: raw, finishReason: "stop", modelVersion: "gemini-3.5-flash-lite", usage: ["inputTokens": 24])
    }
}

// MARK: - Synthetic authority

/// Server double for the iOS contract. It recomputes every proof and receipt byte
/// string and verifies the P-256 signature against the enrolled SPKI.
private actor SyntheticAuthority {
    let owner: String
    let rejectAppCheck: Bool
    private(set) var operations: [String] = []
    private(set) var explicitOperations: [String] = []
    private(set) var rejectedProofs = 0
    private(set) var verifiedReceipts = 0
    private(set) var denied = 0
    private(set) var enrolled = 0
    private(set) var claimsAfterRevoke = 0
    private var keys: [String: Data] = [:]
    private var nonces: [String: (session: String, issued: Int64, expires: Int64)] = [:]
    private var enrollmentChallenges: Set<String> = []
    private var sequence: Int64 = 0
    private var epoch: Int64 = 1
    private var lease: Int64 = 0
    private var leaseExpires: Int64 = 0
    private var revoked = false
    private var scopeDigest = ""
    private var grantInput = ""
    private var admitted: [String: Int64] = [:]

    init(owner: String, rejectAppCheck: Bool) {
        self.owner = owner
        self.rejectAppCheck = rejectAppCheck
    }

    func register(spki: Data, session: String) { keys[session] = spki }
    func count(_ operation: String) -> Int { operations.filter { $0 == operation }.count }

    private static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
    private static func nonce() -> String { WireJSON.base64url(Data((0..<32).map { _ in UInt8.random(in: 0...255) })) }
    private func ok(_ result: [String: Any]) throws -> Data { try WireJSON.encode(["result": result]) }
    private func fail(_ code: String) throws -> Data { try WireJSON.encode(["error": code]) }

    nonisolated func send(_ path: String, _ body: Data, _ credentials: IOSAuthorityCredentials, _ proof: String?) async throws -> Data {
        try await handle(path, body, credentials, proof)
    }

    private func handle(_ path: String, _ body: Data, _ credentials: IOSAuthorityCredentials, _ proof: String?) throws -> Data {
        guard !rejectAppCheck else { denied += 1; return try fail("authority_denied") }
        let command = try WireJSON.object(body)
        let operation = command["operation"] as? String ?? ""
        switch operation {
        case "issue_device_challenge":
            guard command["role"] as? String == "ios_requester", let session = command["sessionId"] as? String,
                  let spki = keys[session] else { return try fail("invalid_proof_scope") }
            let nonce = Self.nonce(), issued = Self.now()
            nonces[nonce] = (session, issued, issued + 30_000)
            return try ok(["nonce": nonce, "keyId": WireJSON.sha256(Data(WireJSON.quote(WireJSON.base64url(spki)).utf8)),
                           "generation": 1, "issuedAtMs": issued, "expiresAtMs": issued + 30_000])
        case "issue_ios_enrollment_challenge":
            let challenge = Self.nonce()
            enrollmentChallenges.insert(challenge)
            return try ok(["challenge": challenge, "issuedAtMs": Self.now(), "expiresAtMs": Self.now() + 300_000])
        case "register_ios_device":
            return try enroll(command)
        default: break
        }
        guard let proof, try verifyProof(proof, body: body, operation: operation, workspace: command["workspaceId"] as? String)
        else { rejectedProofs += 1; return try fail("authority_denied") }
        operations.append(operation)
        let runID = command["runId"] as? String ?? ""
        switch operation {
        case "question_scope_ready":
            scopeDigest = command["scopeDigest"] as? String ?? ""
            grantInput = (command["textInputSha256"] ?? command["pttAudioSha256"]) as? String ?? ""
            let expected = command["textInputSha256"] != nil
                ? ["operation", "workspaceId", "scopeId", "runId", "scopeDigest", "deadlineMs", "textInputSha256",
                   "sourceVersions", "policyIds"]
                : ["operation", "workspaceId", "scopeId", "runId", "scopeDigest", "deadlineMs", "pttAudioSha256", "policyIds"]
            guard Set(command.keys) == Set(expected) else { return try fail("invalid_request") }
            return try ok(["verified": true, "runId": runID, "scopeDigest": scopeDigest])
        case "register_scope":
            sequence += 1
            return try ok(snapshot())
        case "acquire_lease":
            lease = 7
            leaseExpires = ((command["deadlineMs"] as? NSNumber)?.int64Value ?? 0) + 30_000
            return try ok(["runId": runID, "deadlineMs": command["deadlineMs"]!, "generation": lease, "expiresAtMs": leaseExpires])
        case "snapshot":
            return try ok(snapshot())
        case "register_ptt_query":
            sequence += 1
            return try ok(["queryDigest": command["queryDigest"]!, "queryGeneration": 1, "serverSequence": sequence])
        case "reserve":
            guard !revoked, let binding = command["binding"] as? [String: Any],
                  (binding["leaseGeneration"] as? NSNumber)?.int64Value == lease
            else { return try fail("authority_denied") }
            return try ok(["ownerId": owner, "reservationId": command["coreReservationId"]!, "binding": binding,
                           "expiresAtMs": min((command["permitExpiresAtMs"] as? NSNumber)?.int64Value ?? 0, leaseExpires),
                           "receiptId": "receipt-" + (command["coreReservationId"] as? String ?? "")])
        case "claim_measurement", "claim_dispatch":
            if revoked { claimsAfterRevoke += 1; return try fail("authority_denied") }
            if command["textInputSha256"] is String, command["textInputSha256"] as? String != grantInput {
                return try fail("binding_mismatch")
            }
            let id = operation == "claim_dispatch" ? command["effectId"] as? String
                : (command["binding"] as? [String: Any])?["effectId"] as? String
            admitted[id ?? ""] = Self.now()
            return try ok(["dispatch": true, "status": "claimed", "expiresAtMs": leaseExpires])
        case "question_verify_measurement", "question_verify_invocation":
            guard try verifyReceipt(command, kind: operation == "question_verify_measurement" ? "measure_input" : "invoke_sdk")
            else { return try fail("question_observation_unverified") }
            verifiedReceipts += 1
            return try ok(["verified": true, "runId": runID, "scopeDigest": scopeDigest, "effectId": command["effectId"]!,
                           "observation": ["evidence": "device_signed_receipt", "providerUsageObservedByServer": false,
                                           "deviceKeyAttestation": "debug"]])
        case "release":
            return try ok(["released": true])
        case "settle_question":
            return try ok(["complete": true])
        case "revoke":
            revoked = true
            epoch += 1
            sequence += 1
            return try ok(["revoked": true, "epoch": epoch])
        default:
            return try fail("invalid_request")
        }
    }

    private func snapshot() -> [String: Any] {
        ["ownerId": owner, "scopeDigest": scopeDigest, "epoch": epoch, "sourceRevision": 1, "cloudAi": !revoked,
         "sync": false, "share": false, "deleted": false, "observedAtMs": Self.now(), "leaseGeneration": lease,
         "serverSequence": sequence, "sourceVersions": [Any]()]
    }

    private func verifyProof(_ raw: String, body: Data, operation: String, workspace: String?) throws -> Bool {
        guard let data = decode(raw), var proof = try? WireJSON.object(data),
              let signature = (proof.removeValue(forKey: "signature") as? String).flatMap(decode),
              let session = proof["sessionId"] as? String, let spki = keys[session],
              let nonce = proof["nonce"] as? String, let issued = nonces.removeValue(forKey: nonce),
              issued.session == session, proof["bodySha256"] as? String == WireJSON.sha256(body),
              proof["ownerId"] as? String == owner, proof["workspaceId"] as? String == workspace,
              proof["role"] as? String == "ios_requester", proof.count == 11 else { return false }
        if proof["explicitRequest"] as? Bool == true { explicitOperations.append(operation) }
        let fields = ["ownerId", "workspaceId", "role", "sessionId", "generation", "keyId", "nonce", "bodySha256",
                      "issuedAtMs", "expiresAtMs", "explicitRequest"]
        let bytes = try WireJSON.stringifyArray(["memoed-pair-proof@1"] + fields.map { proof[$0]! })
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        return key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes)
    }

    private func verifyReceipt(_ command: [String: Any], kind: String) throws -> Bool {
        guard let receipt = command["deviceReceipt"] as? String,
              command["receiptSha256"] as? String == WireJSON.sha256(Data(receipt.utf8)),
              let data = decode(receipt), var signed = try? WireJSON.object(data),
              let signature = (signed.removeValue(forKey: "signature") as? String).flatMap(decode),
              signed.count == 12, let spki = keys[signed["requesterSessionId"] as? String ?? ""],
              signed["kind"] as? String == kind,
              signed["outcome"] as? String == (kind == "measure_input" ? "input_measured" : "sdk_returned"),
              signed["effectId"] as? String == command["effectId"] as? String,
              signed["effectSha256"] as? String == command["effectSha256"] as? String,
              signed["inputSha256"] as? String == grantInput, signed["ownerId"] as? String == owner else { return false }
        let fields = ["ownerId", "workspaceId", "requesterSessionId", "generation", "runId", "scopeDigest",
                      "effectId", "effectSha256", "kind", "inputSha256", "outcome", "observedAtMs"]
        let bytes = try WireJSON.stringifyArray(["memoed-ios-question-receipt@1"] + fields.map { signed[$0]! })
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        return key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes)
    }

    private func enroll(_ command: [String: Any]) throws -> Data {
        guard let selection = command["selection"] as? [String: Any], selection.count == 5,
              let publicKey = selection["publicKey"] as? String, let spki = decode(publicKey),
              let proofData = (selection["enrollmentProof"] as? String).flatMap(decode),
              let proof = try? WireJSON.object(proofData), proof["stage"] as? String == "debug",
              let challenge = proof["challenge"] as? String, enrollmentChallenges.remove(challenge) != nil,
              let signature = (proof["keySignature"] as? String).flatMap(decode),
              let workspace = selection["workspaceId"] as? String, let session = selection["sessionId"] as? String,
              let appID = selection["firebaseAppId"] as? String else { return try fail("provisioning_denied") }
        let bytes = try WireJSON.stringifyArray(["memoed-ios-enrollment@1", owner, workspace, session, appID, publicKey,
                                                 challenge, "debug"])
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        guard key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes) else {
            return try fail("provisioning_denied")
        }
        enrolled += 1
        keys[session] = spki
        return try ok(["workspaceId": workspace, "sessionId": session, "firebaseAppId": appID,
                       "requesterId": "device-synthetic-2", "generation": 1])
    }

    private func decode(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}
