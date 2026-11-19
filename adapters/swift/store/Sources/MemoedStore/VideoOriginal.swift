import AVFoundation
import Foundation
import UniformTypeIdentifiers

let maxVideoOriginalBytes = 16 * 1024 * 1024
private let maxVideoDuration = CMTime(value: 120, timescale: 1)
private let maxFileTypeBoxBytes = 4 * 1024
private let mp4Brands = ["isom", "iso2", "mp41", "mp42"].map { Data($0.utf8) }

struct VideoOriginalTarget: Sendable {
    let atMs: UInt32
    let durationMs: Double

    var response: Object {
        ["kind": "video", "mimeType": "video/mp4", "atMs": atMs, "durationMs": durationMs]
    }
}

/// AVFoundation receives byte ranges of the authenticated original in memory.
private final class VideoOriginalResource: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    let url = URL(string: "memoed-memory://original/\(UUID().uuidString).mp4")!
    private let raw: Data

    init(_ raw: Data) { self.raw = raw }

    func resourceLoader(_ loader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        guard request.request.url == url else { return false }
        if let info = request.contentInformationRequest {
            info.contentType = UTType.mpeg4Movie.identifier
            info.contentLength = Int64(raw.count)
            info.isByteRangeAccessSupported = true
            info.isEntireLengthAvailableOnDemand = true
        }
        if let range = request.dataRequest {
            let requested = range.requestedOffset
            let offset = max(requested, range.currentOffset)
            guard requested >= 0, offset <= raw.count, range.requestedLength >= 0 else { return false }
            let remaining = range.requestsAllDataToEndOfResource ? raw.count : range.requestedLength - Int(offset - requested)
            guard remaining >= 0 else { return false }
            let count = min(remaining, raw.count - Int(offset))
            let start = raw.startIndex + Int(offset)
            range.respond(with: raw.subdata(in: start..<(start + count)))
        }
        request.finishLoading()
        return true
    }
}

private func supportsMP4(_ raw: Data) -> Bool {
    guard (16...maxVideoOriginalBytes).contains(raw.count),
          raw.dropFirst(4).prefix(4).elementsEqual("ftyp".utf8) else { return false }
    let headerLength = raw.prefix(4).reduce(0) { $0 * 256 + Int($1) }
    guard (16...min(raw.count, maxFileTypeBoxBytes)).contains(headerLength), headerLength % 4 == 0 else { return false }
    if mp4Brands.contains(Data(raw.dropFirst(8).prefix(4))) { return true }
    let compatible = raw.dropFirst(16).prefix(headerLength - 16)
    return stride(from: compatible.startIndex, to: compatible.endIndex, by: 4).contains { offset in
        mp4Brands.contains(Data(compatible[offset..<(offset + 4)]))
    }
}

func videoTarget(_ raw: Data, _ atMs: UInt32) async throws -> VideoOriginalTarget? {
    guard supportsMP4(raw) else { return nil }
    try Task.checkCancellation()

    let resource = VideoOriginalResource(raw)
    let asset = AVURLAsset(url: resource.url, options: [
        AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
        AVURLAssetOverrideMIMETypeKey: "video/mp4",
        AVURLAssetPreferPreciseDurationAndTimingKey: true
    ])
    asset.resourceLoader.setDelegate(resource, queue: DispatchQueue(label: "memoed.video-original"))
    defer {
        asset.cancelLoading()
        withExtendedLifetime(resource) {}
    }

    do {
        let (duration, precise, protected) = try await asset.load(.duration, .providesPreciseDurationAndTiming, .hasProtectedContent)
        let requested = CMTime(value: Int64(atMs), timescale: 1000)
        guard precise, !protected, duration.isNumeric, CMTimeCompare(duration, maxVideoDuration) <= 0,
              CMTimeCompare(requested, duration) < 0 else { return nil }
        let tracks = try await asset.loadTracks(withMediaType: .video)
        guard tracks.count == 1, let track = tracks.first else { return nil }
        let formats = try await track.load(.formatDescriptions)
        guard !formats.isEmpty, formats.allSatisfy({ format in
            let size = CMVideoFormatDescriptionGetDimensions(format)
            return format.mediaSubType.rawValue == kCMVideoCodecType_H264 &&
                (1...4_096).contains(size.width) && (1...4_096).contains(size.height) &&
                size.width * size.height <= 4_096 * 2_160
        }) else { return nil }
        try Task.checkCancellation()

        let generator = AVAssetImageGenerator(asset: asset)
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        generator.maximumSize = CGSize(width: 512, height: 512)
        defer { generator.cancelAllCGImageGeneration() }
        let (image, actual) = try await generator.image(at: requested)
        try Task.checkCancellation()
        guard actual.isNumeric, !actual.hasBeenRounded, CMTimeCompare(actual, requested) == 0,
              (1...512).contains(image.width), (1...512).contains(image.height) else { return nil }
        return VideoOriginalTarget(atMs: atMs, durationMs: duration.seconds * 1000)
    } catch {
        try Task.checkCancellation()
        return nil
    }
}
