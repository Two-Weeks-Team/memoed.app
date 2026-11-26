import Foundation
import CryptoKit
import FirebaseCore
import FirebaseAILogic

public enum MemoedApplePortError: Error { case unsupported, invalidPayload, deadline }
/// Core-authorized Apple port. iOS 27 native text sessions are a separate
/// registration; older OS versions and media retain the Firebase cloud port.
public struct MemoedAppleSdkPort: Sendable {
    public typealias InputAuthorizer = @Sendable (Data) async throws -> Data
    public typealias MediaResolver = @Sendable (Data) async throws -> Data
    public typealias AppProvider = @Sendable () async throws -> FirebaseApp
    public typealias EffectConfirmation = @Sendable () async throws -> Void
    public typealias TransportProvider = @Sendable (String, GenerationConfig, TimeInterval) async throws -> Transport
    public struct NativeRequest: Sendable {
        public let mode: String
        public let modelID: String
        public let prompt: String
        public let schema: Data
        public let locale: String
        public let maximumOutputTokens: Int
    }
    public typealias NativeTransportProvider = @Sendable (NativeRequest, Transport?) async throws -> Transport?

    public struct ModelResponse: Sendable {
        let rawOutput: String
        let finishReason: String
        let modelVersion: String?
        let usage: [String: Int]?

        public init(rawOutput: String, finishReason: String, modelVersion: String? = nil, usage: [String: Int]? = nil) {
            self.rawOutput = rawOutput
            self.finishReason = finishReason
            self.modelVersion = modelVersion
            self.usage = usage
        }
    }

    public struct Transport: Sendable {
        let countTokens: @Sendable ([ModelContent]) async throws -> Int
        let generate: @Sendable ([ModelContent]) async throws -> ModelResponse

        public init(countTokens: @escaping @Sendable ([ModelContent]) async throws -> Int,
                    generate: @escaping @Sendable ([ModelContent]) async throws -> ModelResponse) {
            self.countTokens = countTokens
            self.generate = generate
        }
    }

    private let transport: TransportProvider
    private let nativeTransport: NativeTransportProvider?
    private let media: MediaResolver
    private let beforeDispatch: EffectConfirmation

    private final class Invocation: @unchecked Sendable {
        private let lock = NSLock()
        private var started = false

        var didStart: Bool { lock.withLock { started } }
        func start() { lock.withLock { started = true } }
    }
    public init(app: @escaping AppProvider,
                media: @escaping MediaResolver = { _ in throw MemoedApplePortError.unsupported },
                authorizeInput: @escaping @Sendable (Data) async throws -> Data = { _ in Data("{\"permitted\":false}".utf8) },
                beforeDispatch: @escaping @Sendable () async throws -> Void = {},
                useLimitedUseAppCheckTokens: Bool = false) {
        self.init(transport: { modelID, configuration, timeout in
            let firebaseApp = try await app()
            let ai = FirebaseAI.firebaseAI(app: firebaseApp, backend: .googleAI(),
                                           useLimitedUseAppCheckTokens: useLimitedUseAppCheckTokens)
            let model = ai.generativeModel(modelName: modelID, generationConfig: configuration,
                                           requestOptions: RequestOptions(timeout: timeout))
            return Transport(countTokens: { try await model.countTokens($0).totalTokens }, generate: { contents in
                let response: GenerateContentResponse
                do { response = try await model.generateContent(contents) }
                catch GenerateContentError.responseStoppedEarly(_, let partial) { response = partial }
                catch GenerateContentError.promptBlocked(let blocked) { response = blocked }
                return Self.modelResponse(response)
            })
        }, media: media, beforeDispatch: beforeDispatch,
           nativeTransport: Self.platformNativeTransport(app: app))
    }

    public init(transport: @escaping TransportProvider,
                media: @escaping MediaResolver = { _ in throw MemoedApplePortError.unsupported },
                beforeDispatch: @escaping EffectConfirmation = {},
                nativeTransport: NativeTransportProvider? = nil) {
        self.transport = transport
        self.nativeTransport = nativeTransport
        self.media = media
        self.beforeDispatch = beforeDispatch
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
    public func measure(effect: Data, mediaResolver: MediaResolver? = nil,
                        confirmEffect: @escaping EffectConfirmation = {}) async throws -> Data {
        try await execute(effect: effect, measuring: true, media: mediaResolver ?? media, confirmEffect: confirmEffect)
    }

    public func invoke(effect: Data, inputAdmission: InputAuthorizer? = nil, mediaResolver: MediaResolver? = nil,
                       confirmEffect: @escaping EffectConfirmation = {}) async throws -> Data {
        try await execute(effect: effect, measuring: false, media: mediaResolver ?? media, confirmEffect: confirmEffect)
    }

    private func execute(effect: Data, measuring: Bool, media: MediaResolver,
                         confirmEffect: @escaping EffectConfirmation) async throws -> Data {
        let e = try object(effect)
        guard let id = e["id"] as? String else { throw MemoedApplePortError.invalidPayload }
        let invocation = Invocation()
        func failure(_ error: String) throws -> Data {
            if measuring { return try encode(["type":"input_measurement_failed", "effectId":id, "error":error]) }
            return try encode(["type": "sdk_failed", "effectId": id, "error": error,
                               "noDispatchVerified": !invocation.didStart])
        }
        do {
            guard e["kind"] as? String == (measuring ? "measure_input" : "invoke_sdk"), let r = e["request"] as? [String: Any],
                  r["surface"] as? String == "firebase_apple", r["sdkVersion"] as? String == "13.2.0",
                  let mode = r["mode"] as? String,
                  mode == "only_in_cloud" || mode == "only_on_device" else { return try failure("unsupported") }
            let local = mode == "only_on_device"
            let nativeText = r["transportId"] as? String == "ios-question-native-v1"
                && (r["media"] == nil || r["media"] is NSNull)
            guard !nativeText || nativeTransport != nil else { return try failure("unsupported") }
            guard !local || (nativeTransport != nil && r["transportId"] as? String == "ios-question-native-v1"
                            && (r["media"] == nil || r["media"] is NSNull)) else { return try failure("unsupported") }
            guard measuring || e["inputVerified"] as? Bool == true else { return try failure("input_rejected") }
            guard let payload = r["payload"] as? [String: Any], let content = payload["content"] as? [String: Any],
                  sha(try encode(content)) == payload["sha256"] as? String,
                  let prompt = content["prompt"] as? String, let rawSchema = content["schema"] as? [String: Any],
                  let profile = r["modelProfile"] as? [String: Any],
                  let modelID = profile[local ? "localModel" : "cloudModel"] as? String,
                  let deadline = r["deadlineMs"] as? UInt64, let envelope = r["envelope"] as? [String: Any],
                  let envelopeBytes = envelope["serializedBytes"] as? Int,
                  let maxTokens = content["maxOutputTokens"] as? Int else { return try failure("invalid_response") }
            if let error = Self.schemaIdentityError(r, content) { return try failure(error) }
            // This pinned native Gemini adapter does not forward thinking settings.
            // The native profile must describe that omission, rather than claiming MINIMAL.
            guard !nativeText || content["thinkingLevel"] == nil || content["thinkingLevel"] is NSNull else {
                return try failure("unsupported")
            }
            guard !nativeText || profile["thinkingLevel"] == nil || profile["thinkingLevel"] is NSNull else {
                return try failure("unsupported")
            }
            _ = try Self.remaining(until: deadline)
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
            guard !local || modelID == "apple-system-language-model" else { return try failure("unsupported") }
            // A local request never constructs the cloud transport or resolves a Firebase app.
            let fallback = local ? nil : try await transport(modelID, config, Double(try Self.remaining(until: deadline)) / 1_000)
            var sender = fallback
            if nativeText, let nativeTransport {
                sender = try await nativeTransport(NativeRequest(mode: mode, modelID: modelID, prompt: prompt,
                    schema: encode(rawSchema), locale: r["locale"] as? String ?? "en",
                    maximumOutputTokens: maxTokens), fallback) ?? fallback
            }
            guard let sender else { return try failure("unsupported") }
            try await beforeDispatch()
            let left = try Self.remaining(until: deadline)
            let contents = [ModelContent(role: "user", parts: parts)]
            if measuring {
                let (started, count) = try await Self.withDeadline(left) {
                    try await confirmEffect()
                    _ = try Self.remaining(until: deadline)
                    return (Self.wallTime(), try await sender.countTokens(contents))
                }
                let finished = Self.wallTime()
                let measurement: [String: Any] = ["method": local ? "apple_system_token_count" : "firebase_cloud_count_tokens", "payloadSha256": payload["sha256"]!,
                    "mediaSha256": try (r["media"] as? [String: Any]).map { sha(try encode($0)) } as Any? ?? NSNull(),
                    "sdkVersion": "13.2.0", "modelId": modelID, "modelConfigDigest": profile["configDigest"]!,
                    "totalTokens": count, "startedAtMs": started, "finishedAtMs": finished,
                    "completeEnvelope": true, "responseSha256": sha(try encode(["totalTokens": count]))]
                return try encode(["type": "input_measured", "effectId": id, "measurements": [measurement]])
            }
            let (started, response) = try await Self.withDeadline(left) {
                try await confirmEffect()
                _ = try Self.remaining(until: deadline)
                invocation.start()
                return (Self.wallTime(), try await sender.generate(contents))
            }
            let finished = Self.wallTime()
            return try encode(["type": "sdk_returned", "effectId": id, "request": r, "provenance": local ? "on_device" : "in_cloud",
                               "observedLocal": local ? 1 : 0, "observedCloud": local ? 0 : 1, "verifiedUnused": 0,
                               "finishReason": response.finishReason, "rawOutput": response.rawOutput,
                               "observation": ["sdkVersion": "13.2.0", "modelId": modelID,
                                               "returnedModelId": response.modelVersion as Any? ?? NSNull(),
                                               "startedAtMs": started, "finishedAtMs": finished,
                                               "traceId": id, "usage": response.usage as Any? ?? NSNull(), "rawSha256": NSNull()]])
        } catch is CancellationError { return try failure("deadline") }
        catch MemoedApplePortError.deadline { return try failure("deadline") }
        catch MemoedApplePortError.invalidPayload { return try failure("invalid_response") }
        catch MemoedApplePortError.unsupported { return try failure("unsupported") }
        catch let error as URLError {
            return try failure(error.code == .cancelled || error.code == .timedOut ? "deadline" : "network")
        }
        catch { return try failure("unknown") }
    }

    private static func wallTime() -> UInt64 { UInt64(Date().timeIntervalSince1970 * 1_000) }

    private static func remaining(until deadline: UInt64) throws -> UInt64 {
        let now = wallTime()
        guard deadline > now, !Task.isCancelled else { throw MemoedApplePortError.deadline }
        return deadline - now
    }

    private static func withDeadline<Value: Sendable>(
        _ milliseconds: UInt64, operation: @escaping @Sendable () async throws -> Value
    ) async throws -> Value {
        try await withThrowingTaskGroup(of: Value.self) { group in
            group.addTask(operation: operation)
            group.addTask {
                let delay = min(milliseconds, UInt64.max / 1_000_000) * 1_000_000
                try await Task.sleep(nanoseconds: delay)
                throw MemoedApplePortError.deadline
            }
            defer { group.cancelAll() }
            guard let value = try await group.next() else { throw MemoedApplePortError.deadline }
            return value
        }
    }

    private static func modelResponse(_ response: GenerateContentResponse) -> ModelResponse {
        let reason = response.candidates.first?.finishReason
        let finish = reason == .stop ? "stop" : reason == .maxTokens ? "max_tokens"
            : reason == .safety || response.promptFeedback?.blockReason != nil ? "safety" : "other"
        let usage = response.usageMetadata.map {
            ["inputTokens": $0.promptTokenCount, "outputTokens": $0.candidatesTokenCount,
             "thinkingTokens": $0.thoughtsTokenCount, "cachedTokens": $0.cachedContentTokenCount]
        }
        return ModelResponse(rawOutput: response.text ?? "", finishReason: finish,
                             modelVersion: response.modelVersion, usage: usage)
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
