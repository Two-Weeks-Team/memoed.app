import Foundation
import OSLog
import Synchronization
import Vision

enum ScreenTextFailure: String, Error, Sendable {
    case unsupportedRevision, unsupportedLanguages, capabilityQueryFailed
    case originalUnavailable, recognitionFailed, invalidText, deadlineExceeded, recognitionBusy

    private static let logger = Logger(subsystem: "co.2weeks.memoedagent.mac", category: "ScreenText")

    static func diagnose(_ failure: Self) {
        logger.error("Screen text unavailable (\(failure.rawValue, privacy: .public))")
    }
}

struct ScreenTextRecognizer: Sendable {
    let methodVersion: String
    let read: @Sendable (Data) async throws -> String?

    static let vision = Self(methodVersion: "vision-text-rev3", read: VisionScreenText.read)
}

enum VisionScreenText {
    static let preferredLanguages = ["en-US", "ko-KR"]
    private static let inFlight = Mutex(false)

    private static func request() throws -> VNRecognizeTextRequest {
        guard VNRecognizeTextRequest.supportedRevisions.contains(VNRecognizeTextRequestRevision3) else {
            throw ScreenTextFailure.unsupportedRevision
        }
        let request = VNRecognizeTextRequest()
        request.revision = VNRecognizeTextRequestRevision3
        request.recognitionLevel = .accurate
        return request
    }

    static func supportedLanguages() throws -> [String] {
        try supportedLanguages(for: request())
    }

    private static func supportedLanguages(for request: VNRecognizeTextRequest) throws -> [String] {
        do { return try request.supportedRecognitionLanguages() }
        catch { throw ScreenTextFailure.capabilityQueryFailed }
    }

    static func read(_ png: Data) async throws -> String? {
        guard inFlight.withLock({ running in
            if running { return false }
            running = true
            return true
        }) else { throw ScreenTextFailure.recognitionBusy }

        // Vision is synchronous and can wait on an OS service. Stop waiting
        // without starting a second native request while it is still running.
        return try await withCheckedThrowingContinuation { continuation in
            let reply = VisionReply(continuation)
            Task.detached(priority: .utility) {
                let result = Result { try perform(png) }
                inFlight.withLock { $0 = false }
                reply.complete(result)
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) {
                reply.complete(.failure(ScreenTextFailure.deadlineExceeded))
            }
        }
    }

    private static func perform(_ png: Data) throws -> String? {
        let request = try request()
        let supported = try supportedLanguages(for: request)
        request.recognitionLanguages = preferredLanguages.filter { supported.contains($0) }
        guard !request.recognitionLanguages.isEmpty else { throw ScreenTextFailure.unsupportedLanguages }
        do {
            try VNImageRequestHandler(data: png, options: [:]).perform([request])
        } catch {
            throw ScreenTextFailure.recognitionFailed
        }
        let lines = request.results?.compactMap { $0.topCandidates(1).first?.string } ?? []
        return lines.isEmpty ? nil : lines.joined(separator: "\n")
    }
}

private final class VisionReply: Sendable {
    private let pending: Mutex<CheckedContinuation<String?, any Error>?>

    init(_ continuation: CheckedContinuation<String?, any Error>) {
        pending = Mutex(continuation)
    }

    func complete(_ result: Result<String?, any Error>) {
        let continuation = pending.withLock { value in
            let taken = value
            value = nil
            return taken
        }
        continuation?.resume(with: result)
    }
}
