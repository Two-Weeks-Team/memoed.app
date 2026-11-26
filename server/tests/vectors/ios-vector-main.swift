// Driver for generate-ios-vector.py. Runs the iOS client's enrollment, two proven
// commands and one signed receipt against a recording HTTP stand-in and prints the
// exchanged bytes as JSON. Synthetic identifiers; a fresh software P-256 key.
import CryptoKit
import Foundation

let nowMs: Int64 = 1_795_000_000_000
let ownerID = "synthetic-owner-ios"
let workspaceID = "synthetic-workspace-ios"
let sessionID = "synthetic-ios-session"
let firebaseAppID = "1:000000000000:ios:0123456789abcdef"
let runID = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
let scopeDigest = String(repeating: "a", count: 64)
let inputSHA256 = WireJSON.sha256(Data("Where is the synthetic lighthouse?".utf8))

actor Recorder {
    struct Exchange: Sendable {
        let path: String; let body: Data; let proof: String?; let resultJSON: Data
        var result: [String: Any] { (try? WireJSON.object(resultJSON)) ?? [:] }
    }
    var exchanges: [Exchange] = []
    var counter: UInt8 = 0
    var keyID = ""

    func setKeyID(_ value: String) { keyID = value }

    func handle(_ path: String, _ body: Data, _ proof: String?) throws -> Data {
        let command = try WireJSON.object(body)
        counter += 1
        let nonce = WireJSON.base64url(Data(repeating: counter, count: 32))
        let result: [String: Any]
        switch command["operation"] as? String {
        case "issue_ios_enrollment_challenge":
            result = ["challenge": nonce, "issuedAtMs": nowMs, "expiresAtMs": nowMs + 120_000]
        case "register_ios_device":
            result = ["workspaceId": workspaceID, "sessionId": sessionID, "firebaseAppId": firebaseAppID,
                      "requesterId": "device-synthetic-ios", "generation": 1]
        case "issue_device_challenge":
            result = ["nonce": nonce, "keyId": keyID, "generation": 1, "issuedAtMs": nowMs, "expiresAtMs": nowMs + 30_000]
        default:
            result = ["recorded": true]
        }
        exchanges.append(Exchange(path: path, body: body, proof: proof, resultJSON: try WireJSON.encode(result)))
        return try WireJSON.encode(["result": result])
    }
}

let recorder = Recorder()
let signer = try SoftwareSigner()
let client = try IOSAuthorityClient(
    ownerID: ownerID, workspaceID: workspaceID, sessionID: sessionID, signer: signer,
    credentials: { IOSAuthorityCredentials(idToken: "synthetic.id.token", appCheck: "synthetic.app.check") },
    send: { path, body, _, proof in try await recorder.handle(path, body, proof) },
    clock: { nowMs }, monotonic: { 0 })
await recorder.setKeyID(client.keyID)

let policy = { (id: String, digit: String) in ["id": id, "digest": String(repeating: digit, count: 64)] }
let configJSON: [String: Any] = [
    "authorityOrigin": "https://authority.example", "workspaceId": workspaceID, "sessionId": sessionID,
    "policies": ["ptt_asr": policy("ios-voice-ptt_asr", "1"), "plan": policy("ios-voice-plan", "2"),
                 "explain": policy("ios-voice-explain", "3")],
    "textPolicies": ["plan": policy("ios-text-plan", "4"), "explain": policy("ios-text-explain", "5")],
]
let config = try JSONDecoder().decode(IOSEnrollment.Config.self, from: try WireJSON.encode(configJSON))
let registration = try await IOSEnrollment.register(client: client, config: config, firebaseAppID: firebaseAppID, signer: signer)

_ = try await client.post(IOSAuthorityHTTP.controlPath, [
    "operation": "register_scope", "workspaceId": workspaceID, "scopeId": runID, "runId": runID, "scopeDigest": scopeDigest,
    "sourceRevision": 1, "sourceVersions": [Any](), "cloudAi": true, "sync": false, "share": false,
    "policyIds": ["ios-text-explain", "ios-text-plan"], "textInputSha256": inputSHA256,
])
_ = try await client.post(IOSAuthorityHTTP.controlPath, [
    "operation": "snapshot", "workspaceId": workspaceID, "scopeId": runID, "runId": runID,
])
let host = ReceiptHost(registration: registration, client: client,
                       question: .init(runID: runID, scopeDigest: scopeDigest, inputSHA256: inputSHA256), clock: { nowMs + 1_234 })
let effectID = runID + ":invoke-1"
let effectSHA256 = String(repeating: "b", count: 64)
let receipt = try await host.deviceReceipt(effectID: effectID, effectSHA256: effectSHA256, kind: "invoke_sdk", outcome: "sdk_returned")
_ = try await client.post(IOSAuthorityHTTP.verificationPath, [
    "operation": "question_verify_invocation", "workspaceId": workspaceID, "scopeId": runID, "runId": runID,
    "scopeDigest": scopeDigest, "effectId": effectID, "effectSha256": effectSHA256,
    "receiptSha256": WireJSON.sha256(Data(receipt.utf8)), "deviceReceipt": receipt,
])

let exchanges = await recorder.exchanges
let text = { (data: Data) in String(decoding: data, as: UTF8.self) }
let enrollmentChallenge = exchanges.first { (try? WireJSON.object($0.body))?["operation"] as? String == "issue_ios_enrollment_challenge" }!
let enrollment = exchanges.first { (try? WireJSON.object($0.body))?["operation"] as? String == "register_ios_device" }!
var proofs: [[String: Any]] = []
for (index, exchange) in exchanges.enumerated() where exchange.proof != nil {
    proofs.append(["path": exchange.path, "body": text(exchange.body), "proof": exchange.proof!,
                   "challenge": exchanges[index - 1].result])
}
// The client's own byte construction, for comparison with the server's.
let selection = try WireJSON.object(enrollment.body)["selection"] as! [String: Any]
let challenge = enrollmentChallenge.result["challenge"] as! String
let enrollmentSigned = try WireJSON.stringifyArray(["memoed-ios-enrollment@1", ownerID, workspaceID, sessionID, firebaseAppID,
                                                    selection["publicKey"]!, challenge, "debug"])
let receiptValues: [Any] = [ownerID, workspaceID, sessionID, Int64(1), runID, scopeDigest, effectID, effectSHA256,
                            "invoke_sdk", inputSHA256, "sdk_returned", nowMs + 1_234]
let receiptSigned = try WireJSON.stringifyArray([ReceiptHost.receiptVersion] + receiptValues)
// Capture tuples come from the same Swift builders used by the normal app.
func captureVector(_ label: String, audio: Bool) throws -> [String: Any] {
    let id = runID + "-capture-" + label
    let segments: [[String: Any]] = audio ? [
        ["id": id + ":audio:0", "sha256": String(repeating: "a", count: 64), "mimeType": "audio/wav",
         "startMs": 0, "endMs": 10_000, "serializedBytes": 320_044],
        ["id": id + ":audio:1", "sha256": String(repeating: "b", count: 64), "mimeType": "audio/wav",
         "startMs": 10_000, "endMs": 10_001, "serializedBytes": 46],
    ] : []
    let frames: [[String: Any]] = audio ? [] : [
        ["id": id + ":image", "sha256": String(repeating: "c", count: 64), "mimeType": "image/png",
         "acquiredStartMs": 0, "acquiredEndMs": 0, "serializedBytes": 100],
    ]
    let media = IOSCaptureInput.manifest(runID: id, audio: segments, frames: frames, durationMs: audio ? 10_001 : nil)
    let task = audio ? "capture_asr" : "vision"
    var selected = media
    if audio { selected["audioSegments"] = [segments[0]] }
    let digest = try WireJSON.digest(selected)
    let measurement = try IOSCaptureInput.claim(runID: id, selected: WireJSON.encode(media),
        input: ["runId": id, "task": task, "stepIndex": 0, "media": selected])
    let reservation = try IOSCaptureInput.claim(runID: id, selected: WireJSON.encode(media),
        input: ["runId": id, "task": task, "stepIndex": 0, "mediaSha256": digest])
    return ["kind": label, "runId": id, "media": media, "task": task,
            "measurement": ["capture": measurement], "reservation": ["capture": reservation],
            "dispatch": ["mediaSha256": digest]]
}
let captureVectors = try [captureVector("audio", audio: true), captureVector("photo", audio: false)]

let output: [String: Any] = [
    "description": "Synthetic iOS question vector produced by the iOS client code (IOSCloudQuestions.swift, IOSCloudHost.swift)",
    "nowMs": nowMs, "ownerId": ownerID, "workspaceId": workspaceID, "sessionId": sessionID, "firebaseAppId": firebaseAppID,
    "requesterId": "device-synthetic-ios", "publicKey": WireJSON.base64url(signer.spki), "keyStorage": signer.storage,
    "enrollment": ["challenge": challenge, "issuedAtMs": nowMs, "expiresAtMs": nowMs + 120_000, "body": text(enrollment.body),
                   "signedJson": text(enrollmentSigned)],
    "proofs": proofs,
    "capture": captureVectors,
    "receipt": ["version": ReceiptHost.receiptVersion, "ownerId": ownerID, "workspaceId": workspaceID,
                "requesterSessionId": sessionID, "generation": 1, "runId": runID, "scopeDigest": scopeDigest,
                "effectId": effectID, "effectSha256": effectSHA256, "kind": "invoke_sdk", "inputSha256": inputSHA256,
                "outcome": "sdk_returned", "observedAtMs": nowMs + 1_234, "deviceReceipt": receipt,
                "receiptSha256": WireJSON.sha256(Data(receipt.utf8)), "signedJson": text(receiptSigned),
                "textInputSha256": inputSHA256],
]
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys, .withoutEscapingSlashes]))
