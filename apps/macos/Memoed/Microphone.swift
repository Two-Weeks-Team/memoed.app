import AVFoundation
import Foundation
import Synchronization

enum WAV {
    static func make(_ samples: [Int16]) -> Data {
        func little<T: FixedWidthInteger>(_ value: T) -> Data {
            withUnsafeBytes(of: value.littleEndian) { Data($0) }
        }
        let count = UInt32(samples.count * 2)
        var data = Data("RIFF".utf8)
        data += little(count + 36) + Data("WAVEfmt ".utf8) + little(UInt32(16))
        data += little(UInt16(1)) + little(UInt16(1)) + little(UInt32(16_000)) + little(UInt32(32_000))
        data += little(UInt16(2)) + little(UInt16(16)) + Data("data".utf8) + little(count)
        data += samples.withUnsafeBytes { Data($0) }
        return data
    }
}

/// Consecutive input sample times give a bounded native PCM span. Each WAV
/// uses only the whole milliseconds covered by that span and before cutoff.
struct MicrophoneBuffer {
    private struct Span {
        var samples: [Float]
        let rate: Double
        let sampleTime: AVAudioFramePosition
        let rawTicks: UInt64
        let startMs: Double
        var emittedThrough: UInt64

        var endMs: Double { startMs + Double(samples.count - 1) * 1_000 / rate }
    }

    private var spans: [Span] = []
    private var bufferedFrames = 0

    mutating func append(samples: [Float], rate: Double, sampleTime: AVAudioFramePosition,
                         ticks: UInt64, startMs: Double) {
        guard !samples.isEmpty, rate.isFinite, (8_000...192_000).contains(rate), startMs.isFinite,
              startMs >= 0, bufferedFrames + samples.count <= 2_400_000 else { return }
        bufferedFrames += samples.count
        if let last = spans.indices.last, spans[last].rate == rate,
           sampleTime == spans[last].sampleTime + Int64(spans[last].samples.count),
           abs(startMs - (spans[last].endMs + 1_000 / rate)) <= 0.5 {
            spans[last].samples += samples
        } else {
            spans.append(Span(samples: samples, rate: rate, sampleTime: sampleTime, rawTicks: ticks,
                              startMs: startMs, emittedThrough: UInt64(startMs.rounded(.up))))
        }
    }

    mutating func drain(before cutoff: UInt64, flush: Bool) -> [CaptureSample] {
        guard cutoff > 0 else { return [] }
        var chunks: [CaptureSample] = []
        var retained: [Span] = []
        var previousUpper: UInt64 = 0
        for (index, var span) in spans.enumerated() {
            let closed = flush || index < spans.count - 1
            let end = min(UInt64(span.endMs.rounded(.down)), cutoff - 1)
            var begin = max(span.emittedThrough, previousUpper)
            while begin < end, closed || end - begin >= 10_000 {
                let upper = min(begin + 10_000, end)
                let count = Int((upper - begin) * 16)
                let startFrame = (Double(begin) - span.startMs) * span.rate / 1_000
                let stride = span.rate / 16_000
                let pcm = (0..<count).map { index -> Int16 in
                    let sample = startFrame + Double(index) * stride
                    let left = max(0, min(Int(sample), span.samples.count - 1))
                    let right = min(left + 1, span.samples.count - 1)
                    let fraction = Float(sample - Double(left))
                    let value = span.samples[left] * (1 - fraction) + span.samples[right] * fraction
                    guard value.isFinite else { return 0 }
                    return Int16(min(32_767, max(-32_768, (value * 32_768).rounded())))
                }
                chunks.append(CaptureSample(bytes: WAV.make(pcm), mime: "audio/wav", rawTicks: span.rawTicks,
                                            lowerMs: begin, upperMs: upper, mapping: "mac-pcm-16khz-v1"))
                begin = upper
                previousUpper = upper
            }
            span.emittedThrough = begin
            if !closed {
                // Retain one source frame before the next output boundary.
                let consumed = min(span.samples.count - 1,
                                   max(0, Int((Double(begin) - span.startMs) * span.rate / 1_000) - 1))
                let offset = Double(consumed) / span.rate
                retained.append(Span(samples: Array(span.samples.dropFirst(consumed)), rate: span.rate,
                                     sampleTime: span.sampleTime + Int64(consumed),
                                     rawTicks: span.rawTicks + AVAudioTime.hostTime(forSeconds: offset),
                                     startMs: span.startMs + offset * 1_000, emittedThrough: begin))
            }
        }
        spans = retained
        bufferedFrames = retained.reduce(0) { $0 + $1.samples.count }
        return chunks
    }
}

@MainActor
final class Microphone {
    private struct Packet {
        let samples: [Float]
        let rate: Double
        let startFrame: AVAudioFramePosition
        let ticks: UInt64
    }

    private struct Inbox {
        var open = false
        var frames = 0
        var packets: [Packet] = []
    }

    private final class InboxBox: Sendable { let state = Mutex(Inbox()) }
    private let inbox = InboxBox()
    private var engine: AVAudioEngine?
    private var buffer = MicrophoneBuffer()

    func start() throws {
        stop()
        buffer = MicrophoneBuffer()
        let audio = AVAudioEngine()
        let input = audio.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0,
              format.commonFormat == .pcmFormatFloat32, !format.isInterleaved else {
            throw CaptureError.unavailable
        }
        inbox.state.withLock { $0 = Inbox(open: true) }
        input.installTap(onBus: 0, bufferSize: 4_096, format: format, block: Self.receive(inbox: inbox))
        engine = audio
        do { try audio.start() }
        catch { stop(); throw error }
    }

    func stop() {
        inbox.state.withLock { $0.open = false }
        guard let audio = engine else { return }
        audio.inputNode.removeTap(onBus: 0)
        audio.stop()
        engine = nil
    }

    func samples(before cutoff: UInt64, flush: Bool) -> [CaptureSample] {
        let items = inbox.state.withLock {
            let items = $0.packets
            $0.packets = []
            $0.frames = 0
            return items
        }
        for item in items {
            let ms = AVAudioTime.seconds(forHostTime: item.ticks) * 1_000
            buffer.append(samples: item.samples, rate: item.rate, sampleTime: item.startFrame,
                          ticks: item.ticks, startMs: ms)
        }
        return buffer.drain(before: cutoff, flush: flush)
    }

    private nonisolated static func receive(inbox: InboxBox) -> AVAudioNodeTapBlock {
        { buffer, time in
            guard time.isHostTimeValid, time.isSampleTimeValid, let channel = buffer.floatChannelData?.pointee else {
                return
            }
            let count = Int(buffer.frameLength)
            inbox.state.withLock { state in
                guard state.open, count > 0, state.frames + count <= 384_000 else { return }
                state.packets.append(Packet(samples: Array(UnsafeBufferPointer(start: channel, count: count)),
                                            rate: buffer.format.sampleRate, startFrame: time.sampleTime, ticks: time.hostTime))
                state.frames += count
            }
        }
    }
}
