import XCTest
@testable import MemoedFirebase
import Foundation
import CryptoKit
#if canImport(FoundationModels)
import FoundationModels
#endif

private enum ExpectedNoApp: Error { case unavailable }
private actor Counter { var count=0; func increment() { count += 1 } }
private actor DispatchOrder { var events: [String] = []; func record(_ event: String) { events.append(event) } }
@MainActor final class PortTests: XCTestCase {
    func testRealCoreSchemasConstructAndRoundTripThroughFoundationModelsWithoutInference() throws {
        #if canImport(FoundationModels)
        if #available(macOS 27.0, *) {
            for effect in [try effect(), try a1Effect("memo")] {
                let request = effect["request"] as! [String: Any]
                let content = (request["payload"] as! [String: Any])["content"] as! [String: Any]
                let root = try NativeAppleModels.dynamicSchema(content["schema"] as! [String: Any], name: "MemoedResponse")
                let schema = try GenerationSchema(root: root, dependencies: [])
                let data = try JSONEncoder().encode(schema)
                XCTAssertFalse(data.isEmpty)
                _ = try JSONDecoder().decode(GenerationSchema.self, from: data)
            }
        } else { throw XCTSkip("Foundation Models 27 schema APIs unavailable") }
        #else
        throw XCTSkip("Foundation Models unavailable")
        #endif
    }

    func testNativeNullableSchemaConstructsWithoutAModelOrAccount() throws {
        #if canImport(FoundationModels)
        if #available(macOS 27.0, *) {
            let value: [String: Any] = ["type": "object", "properties": [
                "placeId": ["type": ["string", "null"]],
                "sources": ["type": "array", "items": ["type": "integer"]],
            ], "required": ["placeId", "sources"]]
            let root = try NativeAppleModels.dynamicSchema(value, name: "NullableReference")
            let schema = try GenerationSchema(root: root, dependencies: [])
            _ = try JSONDecoder().decode(GenerationSchema.self, from: JSONEncoder().encode(schema))
        } else { throw XCTSkip("Foundation Models 27 schema APIs unavailable") }
        #else
        throw XCTSkip("Foundation Models unavailable")
        #endif
    }

    private func effect() throws -> [String: Any] {
        let path = try XCTUnwrap(ProcessInfo.processInfo.environment["MEMOED_APPLE_EFFECT_FIXTURE"])
        return try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath:path))) as! [String: Any]
    }
    private func invoke(_ effect: [String: Any], calls: Counter) async throws -> [String: Any] {
        let port=MemoedAppleSdkPort(app: { await calls.increment(); throw ExpectedNoApp.unavailable })
        let result=try await port.invoke(effect:JSONSerialization.data(withJSONObject:effect))
        return try JSONSerialization.jsonObject(with:result) as! [String: Any]
    }
    func testActualCorePayloadCanonicalHashAndOfficialSchemaReachOnlyTheAppPort() async throws {
        let calls=Counter(), result=try await invoke(effect(),calls:calls)
        let count=await calls.count
        XCTAssertEqual(count,1);XCTAssertEqual(result["error"] as? String,"unknown")
        XCTAssertEqual(result["noDispatchVerified"] as? Bool,true)
    }
    func testCorruptHashCannotInitializeFirebase() async throws {
        var e=try effect(), request=e["request"] as! [String: Any], payload=request["payload"] as! [String: Any]
        payload["sha256"]="corrupt";request["payload"]=payload;e["request"]=request
        let calls=Counter(), result=try await invoke(e,calls:calls),count=await calls.count
        XCTAssertEqual(count,0);XCTAssertEqual(result["error"] as? String,"invalid_response")
    }
    func testUnsupportedLocalCannotInitializeFirebase() async throws {
        var e=try effect(),request=e["request"] as! [String: Any];request["mode"]="only_on_device";e["request"]=request
        let calls=Counter(),result=try await invoke(e,calls:calls),count=await calls.count
        XCTAssertEqual(count,0);XCTAssertEqual(result["error"] as? String,"unsupported")
    }
    func testNativeLocalDispatchCannotConstructTheCloudTransport() async throws {
        var e = try effect(), request = e["request"] as! [String: Any]
        var profile = request["modelProfile"] as! [String: Any]
        profile["localModel"] = "apple-system-language-model"
        profile["thinkingLevel"] = NSNull()
        request["modelProfile"] = profile
        request["mode"] = "only_on_device"
        request["transportId"] = "ios-question-native-v1"
        var payload = request["payload"] as! [String: Any], content = payload["content"] as! [String: Any]
        content["thinkingLevel"] = NSNull()
        payload["content"] = content
        payload["sha256"] = SHA256.hash(data: try JSONSerialization.data(withJSONObject: content,
            options: [.sortedKeys, .withoutEscapingSlashes])).map { String(format: "%02x", $0) }.joined()
        request["payload"] = payload
        e["request"] = request
        let cloud = Counter(), local = Counter()
        let port = MemoedAppleSdkPort(transport: { _, _, _ in
            await cloud.increment(); throw ExpectedNoApp.unavailable
        }, nativeTransport: { input, fallback in
            XCTAssertEqual(input.mode, "only_on_device")
            XCTAssertEqual(input.modelID, "apple-system-language-model")
            XCTAssertNil(fallback)
            return .init(countTokens: { _ in 12 }, generate: { _ in
                await local.increment()
                return .init(rawOutput: "{\"type\":\"plan\",\"steps\":[]}", finishReason: "stop")
            })
        })
        let result = try JSONSerialization.jsonObject(with: await port.invoke(
            effect: JSONSerialization.data(withJSONObject: e))) as! [String: Any]
        XCTAssertEqual(result["type"] as? String, "sdk_returned")
        XCTAssertEqual(result["provenance"] as? String, "on_device")
        XCTAssertEqual(result["observedLocal"] as? Int, 1)
        XCTAssertEqual(result["observedCloud"] as? Int, 0)
        let cloudCount = await cloud.count, localCount = await local.count
        XCTAssertEqual(cloudCount, 0); XCTAssertEqual(localCount, 1)
        var measuring = e; measuring["kind"] = "measure_input"
        let measurement = try JSONSerialization.jsonObject(with: await port.measure(
            effect: JSONSerialization.data(withJSONObject: measuring))) as! [String: Any]
        XCTAssertEqual(measurement["type"] as? String, "input_measured")
        XCTAssertEqual((measurement["measurements"] as? [[String: Any]])?.first?["method"] as? String,
                       "apple_system_token_count")
        var deniedProfile = profile; deniedProfile["thinkingLevel"] = "MINIMAL"
        var deniedRequest = request; deniedRequest["modelProfile"] = deniedProfile
        measuring["request"] = deniedRequest
        let denied = try JSONSerialization.jsonObject(with: await port.measure(
            effect: JSONSerialization.data(withJSONObject: measuring))) as! [String: Any]
        XCTAssertEqual(denied["error"] as? String, "unsupported")
        let finalCloudCount = await cloud.count, finalLocalCount = await local.count
        XCTAssertEqual(finalCloudCount, 0); XCTAssertEqual(finalLocalCount, 1)
    }
    func testExpiredEffectCannotInitializeFirebase() async throws {
        var e=try effect(),request=e["request"] as! [String: Any];request["deadlineMs"]=1;e["request"]=request
        let calls=Counter(),result=try await invoke(e,calls:calls),count=await calls.count
        XCTAssertEqual(count,0);XCTAssertEqual(result["error"] as? String,"deadline")
    }
    func testMissingRustAdmissionCannotInitializeFirebase() async throws {
        var e=try effect();e["inputVerified"]=false
        let calls=Counter(),result=try await invoke(e,calls:calls),count=await calls.count
        XCTAssertEqual(count,0);XCTAssertEqual(result["error"] as? String,"input_rejected")
    }
    func testThrowingMeasureHookPreventsCloudDispatch() async throws {
        let order = DispatchOrder(), counts = Counter(), generations = Counter()
        let port = MemoedAppleSdkPort(transport: { _, _, _ in
            .init(countTokens: { _ in await counts.increment(); return 12 }, generate: { _ in
                await generations.increment()
                return .init(rawOutput: "{}", finishReason: "stop")
            })
        }, beforeDispatch: {
            await order.record("hook")
            throw ExpectedNoApp.unavailable
        })
        let result = try await port.measure(effect: JSONSerialization.data(withJSONObject: a1Effect("measure")),
                                            confirmEffect: { await order.record("confirm") })
        let event = try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
        let count = await counts.count, generated = await generations.count, events = await order.events
        XCTAssertEqual(count, 0)
        XCTAssertEqual(generated, 0)
        XCTAssertEqual(events, ["hook"])
        XCTAssertEqual(event["type"] as? String, "input_measurement_failed")
        XCTAssertEqual(event["error"] as? String, "unknown")
    }
    func testPassingHookRunsBeforeMeasurementAndInvocation() async throws {
        for measuring in [true, false] {
            let order = DispatchOrder()
            let port = MemoedAppleSdkPort(transport: { _, _, _ in
                .init(countTokens: { _ in await order.record("countTokens"); return 12 }, generate: { _ in
                    await order.record("generate")
                    return .init(rawOutput: "{}", finishReason: "stop")
                })
            }, beforeDispatch: { await order.record("hook") })
            let data = try JSONSerialization.data(withJSONObject: measuring ? a1Effect("measure") : effect())
            let result: Data
            if measuring {
                result = try await port.measure(effect: data, confirmEffect: { await order.record("confirm") })
            } else {
                result = try await port.invoke(effect: data, confirmEffect: { await order.record("confirm") })
            }
            let event = try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
            let events = await order.events
            XCTAssertEqual(events, ["hook", "confirm", measuring ? "countTokens" : "generate"])
            XCTAssertEqual(event["type"] as? String, measuring ? "input_measured" : "sdk_returned")
        }
    }
    // A1 effects written next to the env fixture by prepare_sdk_port_fixtures.py.
    private func sibling(_ name: String) throws -> URL {
        let path = try XCTUnwrap(ProcessInfo.processInfo.environment["MEMOED_APPLE_EFFECT_FIXTURE"])
        return URL(fileURLWithPath: path).deletingLastPathComponent().appendingPathComponent("macos-\(name).json")
    }
    private func a1Effect(_ name: String) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: Data(contentsOf: sibling(name))) as! [String: Any]
    }
    private func invokeWithMedia(_ effect: [String: Any], calls: Counter) async throws -> [String: Any] {
        let port=MemoedAppleSdkPort(app: { await calls.increment(); throw ExpectedNoApp.unavailable }, media: { handle in
            let id = try XCTUnwrap((try JSONSerialization.jsonObject(with: handle) as? [String: Any])?["id"] as? String)
            return Data("memoed-synthetic-media:\(id)".utf8)
        })
        return try JSONSerialization.jsonObject(with: try await port.invoke(effect: JSONSerialization.data(withJSONObject: effect))) as! [String: Any]
    }
    func testA1AsrOcrMemoSchemasAndLocalesReachOnlyTheAppPort() async throws {
        for (name, schemaID, locale) in [("asr", "asr@1", "ko"), ("ocr", "ocr@1", "en"), ("memo", "memo-draft@2", "ko")] {
            let e = try a1Effect(name), request = e["request"] as! [String: Any]
            XCTAssertEqual(request["schemaId"] as? String, schemaID); XCTAssertEqual(request["locale"] as? String, locale)
            let calls=Counter(), result=try await invokeWithMedia(e,calls:calls), count=await calls.count
            XCTAssertEqual(count,1,name);XCTAssertEqual(result["error"] as? String,"unknown",name)
            XCTAssertEqual(result["noDispatchVerified"] as? Bool,true,name)
        }
    }
    func testA1SchemaIdentityMismatchCannotInitializeFirebase() async throws {
        // Re-hashed payloads: only the A1 identity check can refuse them.
        for name in ["asr-content-schema-id", "asr-output-type"] {
            let calls=Counter(), result=try await invokeWithMedia(try a1Effect(name),calls:calls), count=await calls.count
            XCTAssertEqual(count,0,name);XCTAssertEqual(result["error"] as? String,"invalid_response",name)
        }
        for (mutate, expected) in [({ (r: inout [String: Any]) in r["schemaId"]=nil }, "invalid_response"),
                                   ({ (r: inout [String: Any]) in r["sourceRevision"]=nil }, "invalid_response"),({ (r: inout [String: Any]) in r["schemaId"]="asr@2" }, "unsupported"),
                                   ({ (r: inout [String: Any]) in r["locale"]="en" }, "invalid_response"),
                                   ({ (r: inout [String: Any]) in r["task"]="vision" }, "unsupported")] {
            var e=try a1Effect("asr"), request=e["request"] as! [String: Any]; mutate(&request); e["request"]=request
            let calls=Counter(), result=try await invokeWithMedia(e,calls:calls), count=await calls.count
            XCTAssertEqual(count,0);XCTAssertEqual(result["error"] as? String,expected)
        }
    }
    /// Type-aware JSON equality: NSDictionary/NSNumber would equate false with 0.
    private func same(_ a: Any, _ b: Any) -> Bool {
        switch (a, b) {
        case let (x as [String: Any], y as [String: Any]):
            return x.count == y.count && x.allSatisfy { key, value in y[key].map { same(value, $0) } ?? false }
        case let (x as [Any], y as [Any]): return x.count == y.count && zip(x, y).allSatisfy { same($0, $1) }
        case let (x as NSNumber, y as NSNumber):
            return (CFGetTypeID(x) == CFBooleanGetTypeID()) == (CFGetTypeID(y) == CFBooleanGetTypeID()) && x == y
        case let (x as String, y as String): return x == y
        case (is NSNull, is NSNull): return true
        default: return false
        }
    }
    func testTypeAwareComparisonSeparatesFalseFromZero() {
        XCTAssertTrue((["v": false] as NSDictionary).isEqual(["v": 0] as NSDictionary))
        XCTAssertFalse(same(["v": false], ["v": 0])); XCTAssertTrue(same(["v": [NSNull(), true]], ["v": [NSNull(), true]]))
    }
    func testReceiptsReproduceTheSharedGoldens() throws {
        let goldens = try JSONSerialization.jsonObject(with: Data(contentsOf: sibling("receipts"))) as! [[String: Any]]
        XCTAssertGreaterThanOrEqual(goldens.count, 30)
        for golden in goldens {
            let binding = golden["binding"] as! [String: Any]
            let build = { try MemoedAppleSdkPort.receipt(effect: JSONSerialization.data(withJSONObject: golden["effect"]!),
                event: JSONSerialization.data(withJSONObject: golden["event"]!),
                ownerId: binding["ownerId"] as! String, requestedMode: binding["requestedMode"] as! String) }
            if let code = golden["error"] as? String {
                XCTAssertThrowsError(try build()) { XCTAssertEqual(($0 as? MemoedReceiptError)?.code, code) }
                continue
            }
            let built = try build()
            XCTAssertTrue(same(try JSONSerialization.jsonObject(with: built), golden["receipt"]!), String(decoding: built, as: UTF8.self))
            XCTAssertFalse(String(decoding: built, as: UTF8.self).contains(((golden["effect"] as! [String: Any])["request"] as! [String: Any])["payload"]
                .flatMap { ($0 as? [String: Any])?["content"] as? [String: Any] }?["prompt"] as! String))
        }
    }
    func testReceiptRefusesAnImpossibleBindingOrRawHash() throws {
        let golden = (try JSONSerialization.jsonObject(with: Data(contentsOf: sibling("receipts"))) as! [[String: Any]])
            .first { ($0["event"] as! [String: Any])["type"] as? String == "sdk_returned" }!
        let effect = try JSONSerialization.data(withJSONObject: golden["effect"]!)
        var event = golden["event"] as! [String: Any]
        XCTAssertThrowsError(try MemoedAppleSdkPort.receipt(effect: effect, event: JSONSerialization.data(withJSONObject: event),
            ownerId: "owner-synthetic", requestedMode: "only_on_device")) { XCTAssertEqual($0 as? MemoedReceiptError, .bindingInvalid) }
        var observation = event["observation"] as! [String: Any]; observation["rawSha256"] = String(repeating: "0", count: 64)
        event["observation"] = observation
        XCTAssertThrowsError(try MemoedAppleSdkPort.receipt(effect: effect, event: JSONSerialization.data(withJSONObject: event),
            ownerId: "owner-synthetic", requestedMode: "only_in_cloud")) { XCTAssertEqual($0 as? MemoedReceiptError, .rawHashMismatch) }
    }
}
