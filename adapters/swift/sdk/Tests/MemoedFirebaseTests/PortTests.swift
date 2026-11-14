import XCTest
@testable import MemoedFirebase
import Foundation

private enum ExpectedNoApp: Error { case unavailable }
private actor Counter { var count=0; func increment() { count += 1 } }
@MainActor final class PortTests: XCTestCase {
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
}
