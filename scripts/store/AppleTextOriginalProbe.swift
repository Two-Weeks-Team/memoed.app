import CryptoKit
import CSQLite
import Foundation
import ImageIO
import MemoedStore
import UniformTypeIdentifiers

private typealias Object = [String: Any]
private enum ProbeError: Error { case expected(String) }
private struct ProbeKeys: StoreKeyProvider {
    let key = SymmetricKey(size: .bits256)
    func key(version: Int, create: Bool) throws -> SymmetricKey { key }
}

private func object(_ data: Data) throws -> Object {
    guard let parsed = try JSONSerialization.jsonObject(with: data) as? Object else { throw ProbeError.expected("JSON object") }
    return parsed
}
private func bytes(_ value: Object) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
}
private func require(_ condition: Bool, _ message: String) throws {
    guard condition else { throw ProbeError.expected(message) }
}
private func required<T>(_ value: T?, _ message: String) throws -> T {
    guard let value else { throw ProbeError.expected(message) }
    return value
}
private func hash(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

@main struct AppleTextOriginalProbe {
    private static let owner = "owner-synthetic", clockDomain = "original-fixture-clock"
    private static let quote = "Cafe\u{301}", excerpt = "Cafe\u{301} 주차 안내"
    private static let maximum = 4 * 1024 * 1024
    private struct Selection {
        let access: Object
        let card: Object
    }

    private static func recover(_ store: ProtectedStore) throws {
        try store.recover(authority: bytes(["schemaVersion": 1, "policyVersion": 1, "ownerId": store.ownerID,
                                            "confirmed": true, "sequence": 0, "tombstones": []]))
    }

    private static func mutate(_ store: ProtectedStore, _ id: String, _ type: String,
                               source: Object, original: Data? = nil, changes: Object = [:]) async throws -> Object {
        let run = "original-\(type)-\(id)", generation = try store.generation()
        let epoch = try required(source["sourceEpoch"] as? UInt64, "source epoch")
        let clock: @Sendable () -> UInt64 = { 30 }
        let ports = MemoedSourceStorePorts(store: store, sourceID: id, generation: generation, missingSourceEpoch: epoch,
                                          clock: clock, original: { _ in original })
        let runtime = try MemoedRuntime(core: MemoedNative.process, ports: ports,
                                       journal: store.journal(runID: run, sourceID: id, generation: generation),
                                       engine: .source, clockDomain: clockDomain, clock: clock)
        var mutation = changes
        mutation["type"] = type
        mutation["source"] = source
        _ = try await runtime.start(spec: bytes(["runId": run, "clockDomain": clockDomain, "startedAtMs": 20,
                                                 "stopAtMs": 1000, "mutation": mutation]))
        return try object(required(await runtime.run(), "source runtime view"))
    }

    private static func ingest(_ store: ProtectedStore, _ template: Object, id: String, kind: String = "web",
                               prefix: Data, availability: String = "local") async throws -> String {
        let original = prefix + Data(excerpt.utf8), digest = hash(original)
        var source = template
        source["id"] = id
        source["kind"] = kind
        source["original"] = ["sha256": digest, "bytes": original.count, "availability": availability,
                              "handle": availability == "local" ? id as Any : NSNull()]
        var content = try required(source["content"] as? Object, "fixture content")
        content["method"] = "original_text_excerpt"
        content["body"] = excerpt
        content["originalSha256"] = digest
        content["anchor"] = ["kind": "text", "startByte": prefix.count, "endByte": original.count]
        source["content"] = content
        let view = try await mutate(store, id, "ingest", source: source, original: availability == "local" ? original : nil)
        try require(view["saved"] as? Bool == true && view["indexed"] as? Bool == true, "save and index \(id)")
        return digest
    }

    private static func selection(_ store: ProtectedStore, _ id: String, _ query: String) throws -> Selection {
        let spec = try bytes(["ownerId": owner, "sourceIds": [id], "query": query, "limit": 1, "includeSamples": true])
        let found = try object(store.searchSources(spec: spec))
        let access = try required(found["originalAccess"] as? Object, "atomic search access snapshot")
        let cards = try required((found["result"] as? Object)?["cards"] as? [Object], "search cards")
        try require(cards.count == 1 && cards[0]["sourceId"] as? String == id, "exact selected source \(id)")
        return Selection(access: access, card: cards[0])
    }

    private static func response(_ store: ProtectedStore, _ hit: Selection) throws -> Object {
        try object(store.openTextOriginal(access: bytes(hit.access), card: bytes(hit.card)))
    }
    private static func open(_ store: ProtectedStore, _ hit: Selection) throws -> Object {
        try required(response(store, hit)["result"] as? Object, "original resolution")
    }
    private static func verified(_ store: ProtectedStore, _ hit: Selection, quote: String,
                                 utf8: Range<Int>, utf16: Range<Int>) throws {
        let opened = try open(store, hit)
        let target = try required(opened["target"] as? Object, "verified text target")
        let actual = try required(target["quote"] as? String, "verbatim quote")
        try require(opened["status"] as? String == "local" && target["kind"] as? String == "text" && opened["bytes"] == nil &&
                    Data(actual.utf8) == Data(quote.utf8) && target["startByte"] as? Int == utf8.lowerBound &&
                    target["endByte"] as? Int == utf8.upperBound && target["startUtf16"] as? Int == utf16.lowerBound &&
                    target["endUtf16"] as? Int == utf16.upperBound, "exact protected quote and both coordinate ranges")
    }
    private static func withheld(_ store: ProtectedStore, _ hit: Selection, _ status: String) throws {
        let result = try open(store, hit)
        try require(result["status"] as? String == status && result["target"] == nil, "original must return \(status)")
    }

    private static func exercise(vectors: URL) async throws -> Object {
        let fixture = try object(Data(contentsOf: vectors))
        let template = try required(fixture["source"] as? Object, "fixture source")
        let root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-original-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = ProbeKeys()
        let prefix = Data("\u{feff}앞😀 ".utf8)
        let escapedCount = maximum - excerpt.utf8.count
        let escaped = Data((String(repeating: "\"\\", count: escapedCount / 2) + (escapedCount % 2 == 0 ? "" : "\"")).utf8)
        let digest: String
        do {
            let writer = try ProtectedStore(root: root, ownerID: owner, keys: keys)
            defer { try? writer.close() }
            try recover(writer)
            digest = try await ingest(writer, template, id: "quote-primary", prefix: prefix)
            _ = try await ingest(writer, template, id: "quote-note", kind: "note", prefix: prefix)
            _ = try await ingest(writer, template, id: "quote-limit", prefix: escaped)
            _ = try await ingest(writer, template, id: "quote-oversize", prefix: escaped + Data([34]))
            _ = try await ingest(writer, template, id: "quote-invalid-utf8", prefix: Data([255]))
            _ = try await ingest(writer, template, id: "quote-other-device", prefix: prefix, availability: "other_device")
        }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        try recover(store)
        let hit = try selection(store, "quote-primary", "café")
        try require(hit.access["generation"] as? Int == 1 && hit.card["originalSha256"] as? String == digest, "saved SHA and search generation")
        try verified(store, hit, quote: quote, utf8: 11..<17, utf16: 5..<10)
        try verified(store, selection(store, "quote-note", "주차"), quote: "주차", utf8: 18..<24, utf16: 11..<13)
        var checks = ["reopen verifies original SHA, exact UTF-8 and UTF-16 coordinates and verbatim combining quote"]

        try verified(store, selection(store, "quote-limit", "café"), quote: quote,
                     utf8: escapedCount..<(escapedCount + 6), utf16: escapedCount..<(escapedCount + 5))
        for (id, code) in [("quote-oversize", "input_too_large"), ("quote-invalid-utf8", "invalid_utf8")] {
            let failure = try response(store, selection(store, id, "café"))
            try require((failure["error"] as? Object)?["code"] as? String == code, "raw original domain error \(code)")
        }
        checks.append("4 MiB quote opens through separate raw ABI; oversized and invalid UTF-8 originals are refused")

        var access = hit.access
        access["ownerId"] = "foreign-owner"
        try withheld(store, Selection(access: access, card: hit.card), "denied")
        access = hit.access
        access["generation"] = 2
        try withheld(store, Selection(access: access, card: hit.card), "stale")
        var wrong = hit.card
        wrong["sourceId"] = "missing-source"
        try withheld(store, Selection(access: hit.access, card: wrong), "denied")
        wrong = hit.card
        wrong["originalSha256"] = String(repeating: "a", count: 64)
        let mismatch = try response(store, Selection(access: hit.access, card: wrong))
        try require((mismatch["error"] as? Object)?["code"] as? String == "original_mismatch", "changed original SHA")
        try withheld(store, selection(store, "quote-other-device", "café"), "other_device")
        checks.append("owner, source, work generation, card SHA and other-device status are fenced")

        let writer = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? writer.close() }
        try recover(writer)
        let actual = try object(required(writer.source("quote-primary"), "current quote source"))
        _ = try await mutate(writer, "quote-primary", "correct_text", source: actual,
                             changes: ["body": "정정한 합성 일정", "recordedAtMs": 1794691000124])
        try withheld(store, hit, "stale")
        let corrected = try selection(store, "quote-primary", "정정한")
        try require(corrected.card["matchOrigin"] as? String == "user_correction", "current correction card")
        try verified(store, corrected, quote: excerpt, utf8: 11..<(11 + excerpt.utf8.count), utf16: 5..<(5 + excerpt.utf16.count))
        checks.append("second connection's correction fences old revision while preserving original excerpt")

        let revoked = try selection(store, "quote-note", "주차")
        for (id, action, snapshot) in [("quote-primary", "delete", corrected), ("quote-note", "revoke", revoked)] {
            let source = try object(required(writer.source(id), "current removal source"))
            let view = try await mutate(writer, id, action, source: source, changes: ["recordedAtMs": 1794691000125])
            try require(view["purged"] as? Bool == true, "durable \(action)")
            try withheld(store, snapshot, "denied")
        }
        try store.close()
        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        try recover(reopened)
        try withheld(reopened, corrected, "denied")
        try withheld(reopened, revoked, "denied")
        checks.append("delete and revoke deny current cards across connections and reopening")
        return ["status": "passed", "checks": checks, "originalSha256": digest, "limitBytes": maximum,
                "os": ProcessInfo.processInfo.operatingSystemVersionString, "sqlite": String(cString: sqlite3_libversion())]
    }

    private static func exercisePhoto(vectors: URL, sample: URL) async throws -> Object {
        let fixture = try object(Data(contentsOf: vectors)), jpeg = try Data(contentsOf: sample)
        let template = try required(fixture["source"] as? Object, "photo fixture source")
        let digest = "6030dcf7568e309bd925cfd3033c311c444182b549c32e4c69a1678f99d6bec9"
        try require(hash(jpeg) == digest, "preserved EXIF 6 original SHA")
        let root = URL.temporaryDirectory.appendingPathComponent("memoed-apple-photo-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = ProbeKeys()
        let rect: Object = ["x": 3, "y": 6, "width": 2, "height": 4]
        let region: Object = ["kind": "photo_region", "rect": rect]
        func ingestPhoto(_ store: ProtectedStore, _ id: String, _ anchor: Object, _ raw: Data = jpeg) async throws {
            var source = template
            source["id"] = id
            source["kind"] = "photo"
            let hash = hash(raw)
            source["original"] = ["sha256": hash, "bytes": raw.count, "availability": "local", "handle": id]
            var content = try required(source["content"] as? Object, "photo content")
            content["method"] = "ocr"
            content["body"] = "합성 방향 사진"
            content["originalSha256"] = hash
            content["anchor"] = anchor
            source["content"] = content
            let view = try await mutate(store, id, "ingest", source: source, original: raw)
            try require(view["saved"] as? Bool == true && view["indexed"] as? Bool == true, "save and index photo \(id)")
        }

        let source = try required(CGImageSourceCreateWithData(jpeg as CFData, nil), "JPEG source")
        let encoded = try required(CGImageSourceCreateImageAtIndex(source, 0, nil), "encoded JPEG")
        let png = NSMutableData()
        let destination = try required(CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil), "PNG fixture")
        CGImageDestinationAddImage(destination, encoded, nil)
        try require(CGImageDestinationFinalize(destination), "PNG encode")
        let camera = try neutralJPEG(width: 8_064, height: 6_048)
        let oversized = try neutralJPEG(width: 8_192, height: 6_104)
        let wide = try neutralJPEG(width: 8_193, height: 8)
        do {
            let writer = try ProtectedStore(root: root, ownerID: owner, keys: keys)
            defer { try? writer.close() }
            try recover(writer)
            try await ingestPhoto(writer, "photo-area", region)
            try await ingestPhoto(writer, "photo-revoke", region)
            try await ingestPhoto(writer, "photo-whole", ["kind": "frame", "atMs": 0, "frameSha256": digest])
            try await ingestPhoto(writer, "photo-wrong-frame", ["kind": "frame", "atMs": 0, "frameSha256": String(repeating: "a", count: 64)])
            try await ingestPhoto(writer, "photo-outside", ["kind": "photo_region", "rect": ["x": 7, "y": 1, "width": 2, "height": 2]])
            try await ingestPhoto(writer, "photo-png", region, png as Data)
            try await ingestPhoto(writer, "photo-corrupt", region, Data([255, 216, 255, 217]))
            try await ingestPhoto(writer, "photo-interrupted", region, jpeg.dropLast(2))
            try await ingestPhoto(writer, "photo-camera", region, camera)
            try await ingestPhoto(writer, "photo-too-many-pixels", region, oversized)
            try await ingestPhoto(writer, "photo-too-wide", region, wide)
        }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        try recover(store)
        func opened(_ store: ProtectedStore, _ hit: Selection) throws -> (Object, Data?) {
            let result = try store.openPhotoOriginal(access: bytes(hit.access), card: bytes(hit.card))
            return (try object(result.response), result.original)
        }
        func withheldPhoto(_ store: ProtectedStore, _ hit: Selection, _ status: String) throws {
            let (response, raw) = try opened(store, hit)
            let result = try required(response["result"] as? Object, "photo result")
            try require(result["status"] as? String == status && result["target"] == nil && raw == nil, "photo must return \(status)")
        }
        let hit = try selection(store, "photo-area", "사진")
        let (response, raw) = try opened(store, hit)
        let result = try required(response["result"] as? Object, "photo response")
        let target = try required(result["target"] as? Object, "photo target")
        let range = try required(target["pixelRange"] as? Object, "photo pixel range")
        let original = try required(raw, "authenticated JPEG bytes")
        try require(result["status"] as? String == "local" && hash(original) == digest && target["rasterWidth"] as? Int == 8 &&
                    target["rasterHeight"] as? Int == 16 && target["coordinateSpace"] as? String == "oriented_image_pixels" &&
                    target["orientation"] as? String == "from-image" && bytes(range) == bytes(rect), "oriented target and protected SHA")
        let (whole, _) = try opened(store, selection(store, "photo-whole", "사진"))
        let wholeRange = ((whole["result"] as? Object)?["target"] as? Object)?["pixelRange"] as? Object
        let full: Object = ["x": 0, "y": 0, "width": 8, "height": 16]
        try require(try bytes(required(wholeRange, "whole photo region")) == bytes(full), "whole raster matches legacy SHA")

        let returnedImage = try required(CGImageSourceCreateWithData(original as CFData, nil), "returned photo source")
        let rendered = try required(CGImageSourceCreateThumbnailAtIndex(returnedImage, 0,
            [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
             kCGImageSourceThumbnailMaxPixelSize: 16] as CFDictionary), "oriented JPEG raster")
        try require(encoded.width == 16 && encoded.height == 8 && rendered.width == 8 && rendered.height == 16, "Apple decoded orientation 6")
        let crop = try pixels(rendered, x: 3, y: 6), shifted = try pixels(rendered, x: 4, y: 6)
        func blue(_ rgb: [UInt8], _ at: Int) -> Bool { rgb[at + 2] > 140 && rgb[at] < 105 }
        func red(_ rgb: [UInt8], _ at: Int) -> Bool { rgb[at] > 155 && rgb[at + 2] < 120 }
        for row in 0..<4 {
            let at = row * 8
            try require(blue(crop, at) && red(crop, at + 4) && red(shifted, at) && red(shifted, at + 4), "actual oriented crop vs one-pixel shift")
        }
        var checks = ["same reopened JPEG SHA, original 16×8, displayed 8×16 and exact blue/red boundary versus one-pixel shift"]
        for id in ["photo-outside", "photo-png", "photo-corrupt", "photo-wrong-frame", "photo-interrupted",
                   "photo-too-many-pixels", "photo-too-wide"] {
            try withheldPhoto(store, selection(store, id, "사진"), "unverified_anchor")
        }
        try withheld(store, hit, "unverified_anchor")
        checks.append("displayed raster bounds, complete JPEG framing and the whole-photo fingerprint gate target and original bytes")

        let (cameraResponse, cameraBytes) = try opened(store, selection(store, "photo-camera", "사진"))
        let cameraResult = try required(cameraResponse["result"] as? Object, "camera photo result")
        let cameraTarget = try required(cameraResult["target"] as? Object, "camera photo target")
        try require(cameraResult["status"] as? String == "local" && cameraBytes == camera &&
                    cameraTarget["rasterWidth"] as? Int == 6_048 && cameraTarget["rasterHeight"] as? Int == 8_064 &&
                    bytes(required(cameraTarget["pixelRange"] as? Object, "camera pixel range")) == bytes(rect),
                    "bounded validation retains original 48 MP coordinates and bytes")
        checks.append("48 MP uses the full oriented coordinates; photos above the edge or pixel limit remain unverified")

        var wrong = hit.card
        wrong["originalAnchor"] = ["kind": "photo_region", "rect": ["x": 4, "y": 6, "width": 2, "height": 4]]
        let (changed, changedBytes) = try opened(store, Selection(access: hit.access, card: wrong))
        try require((changed["error"] as? Object)?["code"] as? String == "original_mismatch" && changedBytes == nil, "shifted card rejected")
        wrong = hit.card
        wrong["originalSha256"] = String(repeating: "b", count: 64)
        let (mismatch, foreignBytes) = try opened(store, Selection(access: hit.access, card: wrong))
        try require((mismatch["error"] as? Object)?["code"] as? String == "original_mismatch" && foreignBytes == nil, "wrong asset SHA rejected")
        wrong = hit.card
        wrong["sourceId"] = "other-photo"
        try withheldPhoto(store, Selection(access: hit.access, card: wrong), "denied")
        var access = hit.access
        access["ownerId"] = "other-owner"
        try withheldPhoto(store, Selection(access: access, card: hit.card), "denied")
        access = hit.access
        access["generation"] = 2
        try withheldPhoto(store, Selection(access: access, card: hit.card), "stale")
        checks.append("shifted selection, original SHA, owner, source and generation are fenced")

        let writer = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? writer.close() }
        try recover(writer)
        let current = try object(required(writer.source("photo-area"), "photo source"))
        _ = try await mutate(writer, "photo-area", "correct_text", source: current,
                             changes: ["body": "정정한 사진 선택", "recordedAtMs": 1794691000124])
        try withheldPhoto(store, hit, "stale")
        let corrected = try selection(store, "photo-area", "정정한"), revoked = try selection(store, "photo-revoke", "사진")
        let (correctedResult, correctedBytes) = try opened(store, corrected)
        try require(corrected.card["matchOrigin"] as? String == "user_correction" &&
                    (correctedResult["result"] as? Object)?["status"] as? String == "local" && correctedBytes == jpeg, "corrected view opens same original")
        for (id, action, snapshot) in [("photo-area", "delete", corrected), ("photo-revoke", "revoke", revoked)] {
            let source = try object(required(writer.source(id), "current photo removal source"))
            let view = try await mutate(writer, id, action, source: source, changes: ["recordedAtMs": 1794691000125])
            try require(view["purged"] as? Bool == true, "durable photo \(action)")
            try withheldPhoto(store, snapshot, "denied")
        }
        try store.close()
        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        try recover(reopened)
        try withheldPhoto(reopened, corrected, "denied")
        try withheldPhoto(reopened, revoked, "denied")
        checks.append("peer correction stales the old card and deletion or revocation stays denied after reopen")
        return ["checks": checks, "originalSha256": digest, "displayed": [8, 16], "cropRGBA": crop, "shiftedRGBA": shifted]
    }

    private static func neutralJPEG(width: Int, height: Int) throws -> Data {
        let pixels = Data(repeating: 137, count: width * height)
        let provider = try required(CGDataProvider(data: pixels as CFData), "synthetic camera pixels")
        let image = try required(CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 8,
            bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: [], provider: provider,
            decode: nil, shouldInterpolate: false, intent: .defaultIntent), "synthetic camera image")
        let jpeg = NSMutableData()
        let destination = try required(CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil),
                                       "synthetic camera JPEG")
        CGImageDestinationAddImage(destination, image, [kCGImagePropertyOrientation: 6] as CFDictionary)
        try require(CGImageDestinationFinalize(destination), "synthetic camera JPEG encode")
        return jpeg as Data
    }

    private static func pixels(_ image: CGImage, x: Int, y: Int) throws -> [UInt8] {
        let area = try required(image.cropping(to: CGRect(x: x, y: y, width: 2, height: 4)), "pixel area")
        var rgba = [UInt8](repeating: 0, count: 32)
        try rgba.withUnsafeMutableBytes { output in
            let context = try required(CGContext(data: output.baseAddress, width: 2, height: 4, bitsPerComponent: 8,
                bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), "RGBA context")
            context.draw(area, in: CGRect(x: 0, y: 0, width: 2, height: 4))
        }
        return rgba
    }

    private static func exerciseBoth(vectors: URL, photo: URL) async throws -> Object {
        var result = try await exercise(vectors: vectors)
        result["photo"] = try await exercisePhoto(vectors: vectors, sample: photo)
        return result
    }

    static func main() async throws {
        #if os(iOS)
        let vectors = try required(Bundle.main.url(forResource: "store-vectors", withExtension: "json"), "bundled vectors")
        let photo = try required(Bundle.main.url(forResource: "portrait-exif6", withExtension: "jpg"), "bundled JPEG")
        let output: Object
        do { output = try await exerciseBoth(vectors: vectors, photo: photo) }
        catch { output = ["status": "failed", "error": String(describing: error)] }
        try bytes(output).write(to: URL.documentsDirectory.appendingPathComponent("result.json"), options: .atomic)
        #else
        let output = try await exerciseBoth(vectors: URL(fileURLWithPath: CommandLine.arguments[1]),
                                            photo: URL(fileURLWithPath: CommandLine.arguments[2]))
        FileHandle.standardOutput.write(try bytes(output) + Data([10]))
        #endif
    }
}
