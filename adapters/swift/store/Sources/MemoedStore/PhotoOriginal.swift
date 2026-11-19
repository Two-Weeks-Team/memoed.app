import Foundation
import ImageIO
import UniformTypeIdentifiers

public struct PhotoOriginalResolution: Sendable {
    public let response: Data
    public let original: Data?
}

/// An oriented JPEG raster must retain its full original pixel dimensions.
func photoTarget(_ raw: Data, pixelRange: Any?) throws -> Object? {
    guard let source = CGImageSourceCreateWithData(raw as CFData, nil),
          CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
          CGImageSourceGetCount(source) == 1,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, width > 0,
          let height = properties[kCGImagePropertyPixelHeight] as? Int, height > 0 else { return nil }
    let orientation: Int
    if let value = properties[kCGImagePropertyOrientation] {
        guard let decoded = value as? Int, (1...8).contains(decoded) else { return nil }
        orientation = decoded
    } else {
        orientation = 1
    }
    let transposed = orientation >= 5
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                    kCGImageSourceCreateThumbnailWithTransform: true,
                                    kCGImageSourceThumbnailMaxPixelSize: max(width, height)]
    guard let raster = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          raster.width == (transposed ? height : width),
          raster.height == (transposed ? width : height) else { return nil }

    let range: Object
    if pixelRange is NSNull {
        range = ["x": 0, "y": 0, "width": raster.width, "height": raster.height]
    } else {
        guard let rect = pixelRange as? Object else { throw StoreError.invalidInput }
        let x = try integer(rect["x"], zero: true), y = try integer(rect["y"], zero: true)
        let w = try integer(rect["width"]), h = try integer(rect["height"])
        guard x <= Int64(raster.width) - w, y <= Int64(raster.height) - h else { return nil }
        range = rect
    }
    return ["kind": "photo", "mimeType": "image/jpeg", "orientation": "from-image",
            "coordinateSpace": "oriented_image_pixels", "rasterWidth": raster.width,
            "rasterHeight": raster.height, "pixelRange": range]
}
