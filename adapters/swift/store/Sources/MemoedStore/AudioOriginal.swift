import Foundation

/// The PCM sample range of a complete 16 kHz mono 16-bit recorder WAV.
/// Metadata chunks remain in the immutable original and are omitted from SDK chunks.
public struct RecordingLayout: Sendable {
    public let pcmRange: Range<Int>
    public var durationMs: Int { (pcmRange.count + 31) / 32 }
    public var sampleCount: Int { pcmRange.count / 2 }
}

public func recordingLayout(_ raw: Data) -> RecordingLayout? {
    guard (46...(16 * 1_024 * 1_024)).contains(raw.count) else { return nil }
    return raw.withUnsafeBytes { (b: UnsafeRawBufferPointer) -> RecordingLayout? in
        func le(_ at: Int, _ count: Int) -> Int {
            (0..<count).reduce(0) { $0 | Int(b[at + $1]) << ($1 * 8) }
        }
        func tag(_ at: Int, _ text: String) -> Bool { b[at..<(at + 4)].elementsEqual(text.utf8) }
        guard tag(0, "RIFF"), le(4, 4) == b.count - 8, tag(8, "WAVE") else { return nil }
        var at = 12, format = false, pcm: Range<Int>?
        while at < b.count {
            guard b.count - at >= 8 else { return nil }
            let size = le(at + 4, 4), start = at + 8
            guard size <= b.count - start else { return nil }
            if tag(at, "fmt ") {
                guard !format, pcm == nil, size == 16 || size == 18,
                      le(start, 2) == 1, le(start + 2, 2) == 1, le(start + 4, 4) == 16_000,
                      le(start + 8, 4) == 32_000, le(start + 12, 2) == 2, le(start + 14, 2) == 16,
                      size == 16 || le(start + 16, 2) == 0 else { return nil }
                format = true
            } else if tag(at, "data") {
                guard format, pcm == nil, (2...3_840_000).contains(size), size % 2 == 0 else { return nil }
                pcm = start..<(start + size)
            }
            let next = start + size + size % 2
            guard next <= b.count else { return nil }
            at = next
        }
        guard format, let pcm else { return nil }
        return RecordingLayout(pcmRange: pcm)
    }
}

/// Verifies the complete recording duration before an ASR card may open its original.
func audioTarget(_ raw: Data, endMs: Any?) throws -> Object? {
    guard let layout = recordingLayout(raw), let end = try? integer(endMs), end == layout.durationMs else { return nil }
    return ["kind": "audio", "mimeType": "audio/wav", "startMs": 0, "endMs": layout.durationMs,
            "seekMs": 0, "durationMs": layout.durationMs, "sampleRate": 16_000, "sampleCount": layout.sampleCount]
}
