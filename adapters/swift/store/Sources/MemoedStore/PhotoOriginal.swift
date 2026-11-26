import Foundation
import ImageIO
import UniformTypeIdentifiers
import zlib

public typealias PhotoOriginalResolution = MediaOriginalResolution

/// The existing complete-raster verifier, bounded to one explicitly analysed image.
public func boundedAnalysisPhoto(_ raw: Data) throws -> Data? {
    guard raw.count <= 10 * 1_024 * 1_024,
          let target = try photoTarget(raw, pixelRange: NSNull()),
          let width = target["rasterWidth"] as? Int, let height = target["rasterHeight"] as? Int,
          width <= 4_096, height <= 4_096 else { return nil }
    return try bytes(target)
}

private let maxPhotoEdge = 8_192
private let maxPhotoPixels = 50_000_000
private let validationEdge = 512

func photoTarget(_ raw: Data, pixelRange: Any?) throws -> Object? {
    if raw.starts(with: pngSignature) {
        guard pixelRange is NSNull, var target = contextPngTarget(raw, ["kind": "photo", "mimeType": "image/png",
            "orientation": "none", "coordinateSpace": "image_pixels"]),
              let rect = target["pixelRange"] as? Object else { return nil }
        target["rasterWidth"] = rect["width"]
        target["rasterHeight"] = rect["height"]
        return target
    }
    // ImageIO can decode interrupted JPEGs and report complete without the end marker.
    guard raw.starts(with: [0xff, 0xd8]), raw.suffix(2).elementsEqual([0xff, 0xd9]),
          let source = CGImageSourceCreateWithData(raw as CFData, nil),
          CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
          CGImageSourceGetCount(source) == 1,
          CGImageSourceGetStatus(source) == .statusComplete,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...maxPhotoEdge).contains(width),
          let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...maxPhotoEdge).contains(height),
          width * height <= maxPhotoPixels else { return nil }
    let orientation: Int
    if let value = properties[kCGImagePropertyOrientation] {
        guard let decoded = value as? Int, (1...8).contains(decoded) else { return nil }
        orientation = decoded
    } else {
        orientation = 1
    }
    let transposed = orientation >= 5
    let rasterWidth = transposed ? height : width
    let rasterHeight = transposed ? width : height

    let range: Object
    if pixelRange is NSNull {
        range = ["x": 0, "y": 0, "width": rasterWidth, "height": rasterHeight]
    } else {
        guard let rect = pixelRange as? Object else { throw StoreError.invalidInput }
        let x = try integer(rect["x"], zero: true), y = try integer(rect["y"], zero: true)
        let w = try integer(rect["width"]), h = try integer(rect["height"])
        guard x <= Int64(rasterWidth) - w, y <= Int64(rasterHeight) - h else { return nil }
        range = rect
    }

    // Validate the decode and orientation with a sample. Target coordinates always refer to the original.
    let longestEdge = max(rasterWidth, rasterHeight)
    let sampleEdge = min(validationEdge, longestEdge)
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                    kCGImageSourceCreateThumbnailWithTransform: true,
                                    kCGImageSourceShouldCacheImmediately: true,
                                    kCGImageSourceThumbnailMaxPixelSize: sampleEdge]
    // A downsample can round the shorter edge by one sample pixel.
    let aspectTolerance = longestEdge > sampleEdge ? longestEdge : 0
    guard let sample = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          max(sample.width, sample.height) == sampleEdge,
          abs(sample.width * rasterHeight - sample.height * rasterWidth) <= aspectTolerance,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }

    return ["kind": "photo", "mimeType": "image/jpeg", "orientation": "from-image",
            "coordinateSpace": "oriented_image_pixels", "rasterWidth": rasterWidth,
            "rasterHeight": rasterHeight, "pixelRange": range]
}

private let pngSignature: [UInt8] = [137, 80, 78, 71, 13, 10, 26, 10]

private struct PNGHeader {
    let width: Int
    let height: Int
    let bitDepth: Int
    let colorType: Int
    let interlaced: Bool
    let imageData: [Range<Int>]
}

/// The IHDR of a PNG whose chunks are complete and end with image data and the fixed `IEND` chunk.
/// ImageIO can return a raster for an incomplete IDAT stream.
private func completePNG(_ raw: Data) -> PNGHeader? {
    raw.withUnsafeBytes { bytes -> PNGHeader? in
        func word(_ at: Int) -> Int { (at..<(at + 4)).reduce(0) { $0 << 8 | Int(bytes[$1]) } }
        func type(_ at: Int, _ name: String) -> Bool { bytes[(at + 4)..<(at + 8)].elementsEqual(name.utf8) }
        guard bytes.count >= 45, bytes.starts(with: pngSignature), word(8) == 13, type(8, "IHDR"),
              bytes[26] == 0, bytes[27] == 0, bytes[28] <= 1 else { return nil }
        var offset = 8, imageData: [Range<Int>] = []
        while bytes.count - offset >= 12 {
            let length = word(offset)
            guard length <= bytes.count - offset - 12 else { return nil }
            if type(offset, "IEND") {
                guard !imageData.isEmpty, length == 0, bytes.count - offset == 12, word(offset + 8) == 0xae42_6082 else { return nil }
                return PNGHeader(width: word(16), height: word(20), bitDepth: Int(bytes[24]), colorType: Int(bytes[25]),
                                 interlaced: bytes[28] == 1, imageData: imageData)
            }
            if type(offset, "IDAT"), length > 0 { imageData.append((offset + 8)..<(offset + 8 + length)) }
            offset += length + 12
        }
        return nil
    }
}

/// Inflates the IDAT zlib stream through a fixed buffer. Every scanline must start with a PNG filter type and
/// the stream must end with its checksum exactly at the raster size given by IHDR. ImageIO accepts damaged or
/// short deflate data inside a complete PNG container.
private func completeRaster(_ raw: Data, _ header: PNGHeader) -> Bool {
    let channels = [0: 1, 2: 3, 3: 1, 4: 2, 6: 4][header.colorType] ?? 0
    let depths = header.colorType == 0 ? [1, 2, 4, 8, 16] : header.colorType == 3 ? [1, 2, 4, 8] : [8, 16]
    guard channels > 0, depths.contains(header.bitDepth) else { return false }
    let bits = channels * header.bitDepth
    let passes = header.interlaced ? [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
                                   : [(0, 0, 1, 1)]
    var rows: [(count: Int, length: Int)] = passes.compactMap { x, y, dx, dy in
        let width = (header.width - x + dx - 1) / dx, height = (header.height - y + dy - 1) / dy
        return width > 0 && height > 0 ? (height, (width * bits + 7) / 8) : nil
    }
    var remaining = 0
    var stream = z_stream()
    guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return false }
    var output = [UInt8](repeating: 0, count: 64 * 1024)
    defer {
        inflateEnd(&stream)
        _ = output.withUnsafeMutableBytes { memset_s($0.baseAddress, $0.count, 0, $0.count) }
    }
    return raw.withUnsafeBytes { bytes -> Bool in
        var status = Z_OK
        for (index, chunk) in header.imageData.enumerated() {
            stream.next_in = UnsafeMutablePointer(mutating: bytes.baseAddress!.advanced(by: chunk.lowerBound)
                .assumingMemoryBound(to: Bytef.self))
            stream.avail_in = uInt(chunk.count)
            repeat {
                let produced = output.withUnsafeMutableBufferPointer { buffer -> Int in
                    stream.next_out = buffer.baseAddress
                    stream.avail_out = uInt(buffer.count)
                    status = inflate(&stream, Z_NO_FLUSH)
                    return buffer.count - Int(stream.avail_out)
                }
                guard status == Z_OK || status == Z_STREAM_END || (status == Z_BUF_ERROR && produced == 0 && stream.avail_in == 0) else {
                    return false
                }
                var at = 0
                while at < produced {
                    if remaining == 0 {
                        while let first = rows.first, first.count == 0 { rows.removeFirst() }
                        guard !rows.isEmpty, output[at] <= 4 else { return false }
                        rows[0].count -= 1
                        remaining = rows[0].length
                        at += 1
                    } else {
                        let step = min(remaining, produced - at)
                        remaining -= step
                        at += step
                    }
                }
                if status == Z_STREAM_END {
                    // The checksum ends the stream; no further compressed bytes or IDAT chunks may follow.
                    return stream.avail_in == 0 && index == header.imageData.count - 1 && remaining == 0 &&
                        rows.allSatisfy { $0.count == 0 }
                }
            } while stream.avail_in > 0 || stream.avail_out == 0
        }
        return false
    }
}

/// Validates an acquired PNG with a bounded zlib pass and a bounded ImageIO sample, and returns Core's
/// `context_screen` target with the whole raster as `pixelRange`. The capture `selection` and raster coordinates
/// stay separate.
func contextPngTarget(_ raw: Data, _ target: Object) -> Object? {
    guard raw.count <= StorePayloadLimit.capturedImage.bytes, let header = completePNG(raw),
          (1...maxPhotoEdge).contains(header.width), (1...maxPhotoEdge).contains(header.height),
          header.width * header.height <= maxPhotoPixels, completeRaster(raw, header),
          let source = CGImageSourceCreateWithData(raw as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          CGImageSourceGetType(source) as String? == UTType.png.identifier,
          CGImageSourceGetCount(source) == 1,
          CGImageSourceGetStatus(source) == .statusComplete,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          properties[kCGImagePropertyPixelWidth] as? Int == header.width,
          properties[kCGImagePropertyPixelHeight] as? Int == header.height else { return nil }
    let width = header.width, height = header.height
    // Decode a bounded sample of the raster without applying any orientation metadata.
    let longestEdge = max(width, height), sampleEdge = min(validationEdge, longestEdge)
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                    kCGImageSourceCreateThumbnailWithTransform: false,
                                    kCGImageSourceShouldCacheImmediately: true,
                                    kCGImageSourceThumbnailMaxPixelSize: sampleEdge]
    let aspectTolerance = longestEdge > sampleEdge ? longestEdge : 0
    guard let sample = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          max(sample.width, sample.height) == sampleEdge,
          abs(sample.width * height - sample.height * width) <= aspectTolerance,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }
    var opened = target
    opened["pixelRange"] = ["x": 0, "y": 0, "width": width, "height": height]
    return opened
}
