import Foundation
import FirebaseCore
import FirebaseAILogic
#if canImport(FoundationModels)
import FoundationModels
#endif

/// A host observation, not inference evidence. Read it again for each question.
public struct MemoedAppleLocalAvailability: Sendable, Equatable {
    public let available: Bool
    public let supportsLocale: Bool
    public let reason: String

    public init(available: Bool, supportsLocale: Bool, reason: String) {
        self.available = available; self.supportsLocale = supportsLocale; self.reason = reason
    }

    public static func current(locale: String) -> Self {
        #if os(iOS) && canImport(FoundationModels)
        if #available(iOS 27.0, *) {
            let model = SystemLanguageModel.default
            return .init(available: model.isAvailable,
                         supportsLocale: model.supportsLocale(Locale(identifier: locale)),
                         reason: String(describing: model.availability))
        }
        #endif
        return .init(available: false, supportsLocale: false, reason: "native_ios_27_unavailable")
    }
}

extension MemoedAppleSdkPort {
    /// The local route has no Firebase app resolver that could access credentials.
    public static func nativeLocal() -> Self {
        Self(transport: { _, _, _ in throw MemoedApplePortError.unsupported },
             nativeTransport: platformNativeTransport(app: { throw MemoedApplePortError.unsupported }))
    }

    static func platformNativeTransport(app: @escaping AppProvider) -> NativeTransportProvider? {
        #if os(iOS) && canImport(FoundationModels)
        if #available(iOS 27.0, *) {
            return { input, fallback in
                try await NativeAppleModels.transport(input, cloud: fallback, app: app)
            }
        }
        #endif
        return nil
    }
}

#if canImport(FoundationModels)
@available(iOS 27.0, macOS 27.0, *)
enum NativeAppleModels {
    static func transport(_ input: MemoedAppleSdkPort.NativeRequest,
                          cloud: MemoedAppleSdkPort.Transport?,
                          app: @escaping MemoedAppleSdkPort.AppProvider) async throws -> MemoedAppleSdkPort.Transport {
        let value = try JSONSerialization.jsonObject(with: input.schema)
        guard let object = value as? [String: Any] else { throw MemoedApplePortError.invalidPayload }
        let schema = try GenerationSchema(root: dynamicSchema(object, name: "MemoedResponse"), dependencies: [])
        if input.mode == "only_on_device" {
            try requireLocal(input.locale)
            return .init(countTokens: { _ in
                try requireLocal(input.locale)
                // Both values are real Apple tokenizer calls; the response schema
                // is part of this request's context, rather than a byte estimate.
                let model = SystemLanguageModel.default
                let total = try await model.tokenCount(for: Prompt(input.prompt)) + model.tokenCount(for: schema)
                guard input.maximumOutputTokens > 0, input.maximumOutputTokens < model.contextSize,
                      total > 0, total <= model.contextSize - input.maximumOutputTokens else {
                    throw MemoedApplePortError.invalidPayload
                }
                return total
            }, generate: { _ in
                try requireLocal(input.locale)
                return try await respond(input, schema: schema, model: SystemLanguageModel.default)
            })
        }
        guard input.mode == "only_in_cloud", let cloud else { throw MemoedApplePortError.unsupported }
        return .init(countTokens: cloud.countTokens, generate: { _ in
            let ai = FirebaseAI.firebaseAI(app: try await app(), backend: .googleAI(), useLimitedUseAppCheckTokens: true)
            return try await respond(input, schema: schema, model: ai.geminiLanguageModel(name: input.modelID))
        })
    }

    private static func requireLocal(_ locale: String) throws {
        let state = MemoedAppleLocalAvailability.current(locale: locale)
        guard state.available && state.supportsLocale else { throw MemoedApplePortError.unsupported }
    }

    private static func respond(_ input: MemoedAppleSdkPort.NativeRequest, schema: GenerationSchema,
                                model: some LanguageModel) async throws -> MemoedAppleSdkPort.ModelResponse {
        // A fresh session and zero tools keep one Core dispatch to one request.
        let session = LanguageModelSession(model: model, tools: [])
        let result = try await session.respond(to: input.prompt, schema: schema,
            options: GenerationOptions(maximumResponseTokens: input.maximumOutputTokens, toolCallingMode: .disallowed))
        let raw = result.content.jsonString
        guard !raw.isEmpty else { throw MemoedApplePortError.invalidPayload }
        // These are the native session's SDK categories, not a billing receipt.
        // Firebase 13.2 does not forward maximumResponseTokens to Gemini. Its
        // output limit is checked after the response, never claimed as a cap.
        let inputTokens = result.usage.input.totalTokenCount
        let outputTokens = result.usage.output.totalTokenCount
        let thinking = result.usage.output.reasoningTokenCount
        let usage = inputTokens > 0 && outputTokens > 0 ? [
            "inputTokens": inputTokens, "outputTokens": max(0, outputTokens - thinking),
            "thinkingTokens": thinking, "cachedTokens": result.usage.input.cachedTokenCount,
        ] : nil
        // Native Response has no provider finishReason. STOP here is a normalized
        // successful typed completion, not an independently observed Gemini STOP.
        // Missing usage stays unknown and fails Core's completion check.
        let finish = usage == nil ? "other" : outputTokens > input.maximumOutputTokens ? "max_tokens" : "stop"
        return .init(rawOutput: raw, finishReason: finish, usage: usage)
    }

    /// Structural translation only. Core revalidates enum, length, revisions,
    /// additional fields and output identity against its exact versioned schema.
    static func dynamicSchema(_ value: [String: Any], name: String) throws -> DynamicGenerationSchema {
        let types = value["type"] as? [String] ?? [value["type"] as? String ?? ""]
        let base: DynamicGenerationSchema
        switch types.first(where: { $0 != "null" }) {
        case "string":
            if let choices = value["enum"] as? [String] { base = .init(name: name, anyOf: choices) }
            else { base = .init(type: String.self) }
        case "integer": base = .init(type: Int.self)
        case "boolean": base = .init(type: Bool.self)
        case "array":
            guard let item = value["items"] as? [String: Any] else { throw MemoedApplePortError.invalidPayload }
            base = try .init(arrayOf: dynamicSchema(item, name: name + "Item"),
                             minimumElements: value["minItems"] as? Int, maximumElements: value["maxItems"] as? Int)
        case "object":
            guard let properties = value["properties"] as? [String: [String: Any]] else { throw MemoedApplePortError.invalidPayload }
            let required = Set(value["required"] as? [String] ?? [])
            base = try .init(name: name, representNilExplicitlyInGeneratedContent: true,
                             properties: properties.keys.sorted().map { key in
                try .init(name: key, schema: dynamicSchema(properties[key]!, name: name + "_" + key),
                          isOptional: !required.contains(key))
            })
        default: throw MemoedApplePortError.unsupported
        }
        return types.contains("null") ? .init(name: name + "Nullable", anyOf: [base, .null]) : base
    }
}
#endif
