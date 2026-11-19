import Foundation
import ImageIO
import UniformTypeIdentifiers

public struct PhotoOriginalResolution: Sendable {
    public let response: Data
    public let original: Data?
}

private let maxPhotoEdge = 8_192
private let maxPhotoPixels = 50_000_000
private let validationEdge = 512

func photoTarget(_ raw: Data, pixelRange: Any?) throws -> Object? {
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
