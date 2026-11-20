import Foundation
import CryptoKit
import FirebaseCore
import FirebaseAILogic

public enum MemoedApplePortError: Error { case unsupported, invalidPayload, deadline }
/// Firebase Apple13.2 cloud-only port. OS27 hybrid previews are deliberately
/// separate capability registrations. Instantiate only after Core admission.
public struct MemoedAppleSdkPort: Sendable {
    public typealias InputAuthorizer = @Sendable (Data) async throws -> Data
    public typealias MediaResolver = @Sendable (Data) async throws -> Data
    public typealias AppProvider = @Sendable () async throws -> FirebaseApp
    private let app: AppProvider
    private let media: MediaResolver
    private let authorizeInput: @Sendable (Data) async throws -> Data
    private let beforeDispatch: @Sendable () async throws -> Void
    private let useLimitedUseAppCheckTokens: Bool
    public init(app: @escaping AppProvider,
                media: @escaping MediaResolver = { _ in throw MemoedApplePortError.unsupported },
                authorizeInput: @escaping @Sendable (Data) async throws -> Data = { _ in Data("{\"permitted\":false}".utf8) },
                beforeDispatch: @escaping @Sendable () async throws -> Void = {},
                useLimitedUseAppCheckTokens: Bool = false) {
        self.app = app; self.media = media; self.authorizeInput = authorizeInput; self.beforeDispatch = beforeDispatch
        self.useLimitedUseAppCheckTokens = useLimitedUseAppCheckTokens
    }
    private func object(_ data: Data) throws -> [String: Any] {
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw MemoedApplePortError.invalidPayload }
        return value
    }
    private func encode(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
    }
    private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    /// A1 versioned task schemas (inference-contract.md). The identity copy must
    /// equal the hashed payload copy, prompt/validator versions and the output
    /// discriminator; an unknown id fails closed. Like Core
    /// `request_contract_matches`, a pre-A1 request is legacy only if every A1
    /// field is absent (Core also checks spec.memoTargets, which no effect carries).
    public static let taskSchemaIDs = ["plan": "plan@1", "ptt_asr": "asr@1", "capture_asr": "asr@1", "vision": "ocr@1",
                                       "explain": "explain@1", "prepare": "explain@1", "memo": "memo-draft@2", "extract": "extract@1"]
    private static let schemaOutputTypes = ["plan@1": "plan", "asr@1": "transcript", "ocr@1": "vision", "explain@1": "explain",
                                            "memo-draft@2": "memo", "extract@1": "extract"]
    static func schemaIdentityError(_ r: [String: Any], _ content: [String: Any]) -> String? {
        func absent(_ value: Any?) -> Bool { value == nil || value is NSNull || (value as? String) == "" }
        if absent(r["schemaId"]) {
            let legacy = [content["schemaId"], content["locale"], content["promptVersion"], content["validatorVersion"], r["locale"],
                          r["sourceRevision"]].allSatisfy(absent) && ((r["baseRevisions"] as? [Any])?.isEmpty ?? true)
            return legacy ? nil : "invalid_response"
        }
        guard let task = r["task"] as? String, let id = taskSchemaIDs[task], r["schemaId"] as? String == id else { return "unsupported" }
        guard let locale = r["locale"] as? String, locale == "ko" || locale == "en" else { return "invalid_response" }
        let properties = (content["schema"] as? [String: Any])?["properties"] as? [String: Any]
        guard content["schemaId"] as? String == id, content["locale"] as? String == locale, r["sourceRevision"] is NSNumber,
              content["promptVersion"] as? String == "\(id):\(locale):prompt@1",
              content["validatorVersion"] as? String == "\(id):\(locale):validator@1",
              (properties?["type"] as? [String: Any])?["enum"] as? [String] == [schemaOutputTypes[id]!] else { return "invalid_response" }
        return nil
    }
    /// Mechanical schema conversion of the A1 schemas (plan@1, asr@1, ocr@1,
    /// explain@1, memo-draft@2, extract@1). Firebase's public Schema lacks integer
    /// enum (evidence/source `revision`), minLength and additionalProperties: they
    /// are dropped here and Rust revalidates all those constraints.
    private func schema(_ value: [String: Any]) throws -> Schema {
        let types = value["type"] as? [String] ?? [value["type"] as? String ?? ""]
        let nullable = types.contains("null")
        switch types.first(where: { $0 != "null" }) {
        case "string":
            if let values = value["enum"] as? [String] { return .enumeration(values: values, nullable: nullable) }
            return .string(nullable: nullable)
        case "integer": return .integer(nullable: nullable)
        case "boolean": return .boolean(nullable: nullable)
        case "array":
            guard let item = value["items"] as? [String: Any] else { throw MemoedApplePortError.invalidPayload }
            return try .array(items: schema(item), nullable: nullable,
                              minItems: value["minItems"] as? Int, maxItems: value["maxItems"] as? Int)
        case "object":
            guard let properties = value["properties"] as? [String: [String: Any]] else { throw MemoedApplePortError.invalidPayload }
            let required = Set(value["required"] as? [String] ?? [])
            return try .object(properties: properties.mapValues(schema),
                               optionalProperties: properties.keys.filter { !required.contains($0) }, nullable: nullable)
        default: throw MemoedApplePortError.invalidPayload
        }
    }
    public func measure(effect: Data) async throws -> Data { try await execute(effect: effect, measuring: true) }
    public func invoke(effect: Data, inputAdmission: InputAuthorizer? = nil) async throws -> Data { try await execute(effect: effect, measuring: false) }
    private func execute(effect: Data, measuring: Bool) async throws -> Data {
        let e = try object(effect)
        guard let id = e["id"] as? String else { throw MemoedApplePortError.invalidPayload }
        var invoked = false
        func failure(_ error: String) throws -> Data {
            if measuring { return try encode(["type":"input_measurement_failed", "effectId":id, "error":error]) }
            return try encode(["type": "sdk_failed", "effectId": id, "error": error, "noDispatchVerified": !invoked])
        }
        do {
            guard e["kind"] as? String == (measuring ? "measure_input" : "invoke_sdk"), let r = e["request"] as? [String: Any],
                  r["surface"] as? String == "firebase_apple", r["sdkVersion"] as? String == "13.2.0",
                  r["mode"] as? String == "only_in_cloud" else { return try failure("unsupported") }
            guard measuring || e["inputVerified"] as? Bool == true else { return try failure("input_rejected") }
            guard let payload = r["payload"] as? [String: Any], let content = payload["content"] as? [String: Any],
                  sha(try encode(content)) == payload["sha256"] as? String,
                  let prompt = content["prompt"] as? String, let rawSchema = content["schema"] as? [String: Any],
                  let profile = r["modelProfile"] as? [String: Any], let modelID = profile["cloudModel"] as? String,
                  let deadline = r["deadlineMs"] as? UInt64, let envelope = r["envelope"] as? [String: Any],
                  let envelopeBytes = envelope["serializedBytes"] as? Int,
                  let maxTokens = content["maxOutputTokens"] as? Int else { return try failure("invalid_response") }
            if let error = Self.schemaIdentityError(r, content) { return try failure(error) }
            func remaining() throws -> UInt64 {
                let now = UInt64(Date().timeIntervalSince1970 * 1000)
                guard deadline > now, !Task.isCancelled else { throw MemoedApplePortError.deadline }
                return deadline - now
            }
            _ = try remaining()
            var parts: [any Part] = [TextPart(prompt)]
            var actualBytes = try encode(content).count
            if let manifest = r["media"] as? [String: Any] {
                let handles = (manifest["audioSegments"] as? [[String: Any]] ?? []) + (manifest["frames"] as? [[String: Any]] ?? [])
                for handle in handles {
                    let bytes = try await media(encode(handle))
                    guard sha(bytes) == handle["sha256"] as? String, let mime = handle["mimeType"] as? String else { return try failure("invalid_response") }
                    actualBytes += ((bytes.count + 2) / 3) * 4 + mime.utf8.count + 64
                    parts.append(InlineDataPart(data: bytes, mimeType: mime))
                }
            }
            guard actualBytes + 1024 <= min(envelopeBytes, 10 * 1024 * 1024) else { return try failure("invalid_response") }
            let thinking: ThinkingConfig?
            switch content["thinkingLevel"] as? String {
            case "MINIMAL": thinking = ThinkingConfig(thinkingLevel: .minimal)
            case "LOW": thinking = ThinkingConfig(thinkingLevel: .low)
            case "MEDIUM": thinking = ThinkingConfig(thinkingLevel: .medium)
            case "HIGH": thinking = ThinkingConfig(thinkingLevel: .high)
            case nil: thinking = nil
            default: return try failure("unsupported")
            }
            let config = try GenerationConfig(maxOutputTokens: maxTokens, responseMIMEType: "application/json", responseSchema: schema(rawSchema), thinkingConfig: thinking)
            let ai = try await FirebaseAI.firebaseAI(app: app(), backend: .googleAI(), useLimitedUseAppCheckTokens: useLimitedUseAppCheckTokens)
            let left = try remaining()
            let model = ai.generativeModel(modelName: modelID, generationConfig: config, requestOptions: RequestOptions(timeout: Double(left) / 1000))
            let contents = [ModelContent(role: "user", parts: parts)]
            if measuring {
            let measuredStart = UInt64(Date().timeIntervalSince1970 * 1000)
            let count = try await withThrowingTaskGroup(of: CountTokensResponse.self) { group in
                group.addTask { try await model.countTokens(contents) }
                group.addTask { try await Task.sleep(nanoseconds: left * 1_000_000); throw MemoedApplePortError.deadline }
                defer { group.cancelAll() }
                return try await group.next()!
            }
            let measuredEnd = UInt64(Date().timeIntervalSince1970 * 1000)
            let measurement: [String: Any] = ["method": "firebase_cloud_count_tokens", "payloadSha256": payload["sha256"]!,
                "mediaSha256": try (r["media"] as? [String: Any]).map { sha(try encode($0)) } as Any? ?? NSNull(),
                "sdkVersion": "13.2.0", "modelId": modelID, "modelConfigDigest": profile["configDigest"]!,
                "totalTokens": count.totalTokens, "startedAtMs": measuredStart, "finishedAtMs": measuredEnd,
                "completeEnvelope": true, "responseSha256": sha(try encode(["totalTokens": count.totalTokens]))]
                return try encode(["type":"input_measured", "effectId":id, "measurements":[measurement]])
            }
            try await beforeDispatch()
            _ = try remaining()
            let started = UInt64(Date().timeIntervalSince1970 * 1000)
            let generationLeft = try remaining()
            invoked = true
            let response = try await withThrowingTaskGroup(of: GenerateContentResponse.self) { group in
                group.addTask {
                    do { return try await model.generateContent(contents) }
                    catch GenerateContentError.responseStoppedEarly(_, let response) { return response }
                    catch GenerateContentError.promptBlocked(let response) { return response }
                }
                group.addTask { try await Task.sleep(nanoseconds: generationLeft * 1_000_000); throw MemoedApplePortError.deadline }
                defer { group.cancelAll() }
                return try await group.next()!
            }
            let finished = UInt64(Date().timeIntervalSince1970 * 1000)
            let reason = response.candidates.first?.finishReason
            let finish = reason == .stop ? "stop" : reason == .maxTokens ? "max_tokens"
                : reason == .safety || response.promptFeedback?.blockReason != nil ? "safety" : "other"
            let usage: Any = response.usageMetadata.map { u in
                ["inputTokens": u.promptTokenCount, "outputTokens": u.candidatesTokenCount,
                 "thinkingTokens": u.thoughtsTokenCount, "cachedTokens": u.cachedContentTokenCount]
            } ?? NSNull()
            return try encode(["type": "sdk_returned", "effectId": id, "request": r, "provenance": "in_cloud",
                               "observedLocal": 0, "observedCloud": 1, "verifiedUnused": 0,
                               "finishReason": finish, "rawOutput": response.text ?? "",
                               "observation": ["sdkVersion": "13.2.0", "modelId": modelID,
                                               "returnedModelId": response.modelVersion,
                                               "startedAtMs": started, "finishedAtMs": finished,
                                               "traceId": id, "usage": usage, "rawSha256": NSNull()]])
        } catch is CancellationError { return try failure("deadline") }
        catch MemoedApplePortError.deadline { return try failure("deadline") }
        catch MemoedApplePortError.invalidPayload { return try failure("invalid_response") }
        catch MemoedApplePortError.unsupported { return try failure("unsupported") }
        catch let error as URLError {
            return try failure(error.code == .cancelled || error.code == .timedOut ? "deadline" : "network")
        }
        catch { return try failure("unknown") }
    }
}

public enum MemoedReceiptError: Error, Equatable {
    case eventMismatch, bindingInvalid, rawHashMismatch, privacyViolation, routeViolation
    /// The refusal code shared with the Web and Android receipt builders.
    public var code: String {
        switch self {
        case .eventMismatch: "receipt_event_mismatch"
        case .bindingInvalid: "receipt_binding_invalid"
        case .rawHashMismatch: "receipt_raw_hash_mismatch"
        case .privacyViolation: "privacy_violation"
        case .routeViolation: "receipt_route_violation"
        }
    }
}
public extension MemoedAppleSdkPort {
    static let routeOrigins = ["only_on_device": "core_local_only", "only_in_cloud": "core_cloud_only",
                               "prefer_on_device": "sdk_hybrid", "prefer_in_cloud": "sdk_hybrid"]
    /// Audit receipt (inference-contract.md, receipt; same definition as
    /// adapters/web/firebase-port.mjs `inferenceReceipt`): hashes and metadata
    /// only, never prompt, raw output or media bytes. `ownerId`/`requestedMode`
    /// come from the requester's RunState; the Core event is forwarded unchanged.
    static func receipt(effect: Data, event: Data, ownerId: String, requestedMode: String) throws -> Data {
        func object(_ data: Data) throws -> [String: Any] {
            guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw MemoedReceiptError.eventMismatch }
            return value
        }
        func canonical(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) }
        func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        let null = NSNull(), e = try object(effect), ev = try object(event)
        func value(_ x: Any?) -> Any { x ?? null }
        let events = ["measure_input": ["input_measured", "input_measurement_failed"], "invoke_sdk": ["sdk_returned", "sdk_failed"]]
        guard let kind = e["kind"] as? String, let id = e["id"] as? String, let r = e["request"] as? [String: Any],
              let selected = r["mode"] as? String, let origin = routeOrigins[selected], let type = ev["type"] as? String,
              events[kind]?.contains(type) == true, ev["effectId"] as? String == id, r["effectId"] as? String == id,
              e["mode"] as? String == selected, let profile = r["modelProfile"] as? [String: Any],
              let payload = r["payload"] as? [String: Any] else { throw MemoedReceiptError.eventMismatch }
        // Core narrows PREFER to an ONLY route but never widens or swaps it.
        guard !ownerId.isEmpty, routeOrigins[requestedMode] != nil,
              requestedMode == selected || (requestedMode.hasPrefix("prefer_") && selected.hasPrefix("only_")) else {
            throw MemoedReceiptError.bindingInvalid
        }
        var out: [String: Any] = ["kind": kind, "mode": selected, "modelProfileId": value(profile["id"]),
            "modelConfigDigest": value(profile["configDigest"]), "payloadSha256": value(payload["sha256"]),
            "schemaId": value(r["schemaId"]), "locale": value(r["locale"]), "sourceRevision": value(r["sourceRevision"]),
            "baseRevisions": r["baseRevisions"] ?? [Any](), "requestedMode": requestedMode, "selectedMode": selected, "routeOrigin": origin,
            "mediaSha256": try (r["media"] as? [String: Any]).map { sha(try canonical($0)) } ?? null]
        for key in ["runId", "effectId", "stepIndex", "reservationId", "leaseGeneration", "scopeDigest", "epoch", "sourceVersions",
                    "surface", "sdkVersion", "transportId", "task"] { out[key] = value(r[key]) }
        out["requestIdempotencyKey"] = sha(try canonical(["ownerId": ownerId, "runId": value(r["runId"]), "effectId": id, "kind": kind,
            "stepIndex": value(r["stepIndex"]), "leaseGeneration": value(r["leaseGeneration"]),
            "reservationId": value(r["reservationId"]), "payloadSha256": value(payload["sha256"])] as [String: Any]))
        if kind == "measure_input" {
            let fields = ["method", "payloadSha256", "mediaSha256", "sdkVersion", "modelId", "modelConfigDigest", "totalTokens",
                          "startedAtMs", "finishedAtMs", "completeEnvelope", "responseSha256"]
            out["measurements"] = (ev["measurements"] as? [[String: Any]] ?? []).map { m in
                Dictionary(uniqueKeysWithValues: fields.map { ($0, value(m[$0])) }) }
            out["error"] = value(ev["error"])
            return try canonical(out)
        }
        if type == "sdk_failed" {
            // No observation: counts are known zero only for a verified non-dispatch.
            let counted: Any = ev["noDispatchVerified"] as? Bool == true ? 0 : null
            out.merge(["provenance": "unknown", "observedLocal": counted, "observedCloud": counted, "verifiedUnused": null,
                       "finishReason": null, "error": value(ev["error"]), "observation": null,
                       "fallbackObserved": origin == "sdk_hybrid" && counted is NSNull ? null : false] as [String: Any]) { $1 }
            return try canonical(out)
        }
        let rawSha256 = sha(Data((ev["rawOutput"] as? String ?? "").utf8))
        let observation = ev["observation"] as? [String: Any] ?? [:]
        if let given = observation["rawSha256"] as? String, given != rawSha256 { throw MemoedReceiptError.rawHashMismatch }
        let provenance = ev["provenance"] as? String ?? "unknown"
        let observedLocal = ev["observedLocal"] as? Int ?? 0, observedCloud = ev["observedCloud"] as? Int ?? 0
        let fallback: Any
        switch origin {
        case "core_local_only":
            guard observedCloud == 0, provenance != "in_cloud" else { throw MemoedReceiptError.privacyViolation }
            fallback = false
        case "core_cloud_only":
            guard observedLocal == 0, provenance != "on_device" else { throw MemoedReceiptError.routeViolation }
            fallback = false
        default:
            fallback = provenance == "unknown" ? null : provenance != (selected == "prefer_on_device" ? "on_device" : "in_cloud")
        }
        var picked = Dictionary(uniqueKeysWithValues: ["sdkVersion", "modelId", "returnedModelId", "startedAtMs", "finishedAtMs", "usage",
            "traceId", "rawSha256", "outputTokenUpperBound"].map { ($0, value(observation[$0])) })
        picked["rawSha256"] = rawSha256
        out.merge(["provenance": provenance, "observedLocal": value(ev["observedLocal"]), "observedCloud": value(ev["observedCloud"]),
                   "verifiedUnused": value(ev["verifiedUnused"]), "finishReason": value(ev["finishReason"]), "error": null,
                   "observation": picked, "fallbackObserved": fallback] as [String: Any]) { $1 }
        return try canonical(out)
    }
}
