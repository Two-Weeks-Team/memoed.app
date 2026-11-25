import XCTest

/// Simulator rehearsal operator for `tools/device/iphone16` (synthetic runs only).
/// It does what the human operator does on the iPhone: launch the app with the harness
/// run environment, type the fixed packet question, ask, and optionally cancel or press the
/// in-app "Withdraw cloud consent" button (D-18, IOS-REVOKE). It is
/// skipped unless the harness sets `MEMOED_OPERATOR_ACTION` (passed as
/// `TEST_RUNNER_MEMOED_OPERATOR_ACTION`), so product UI journeys never run it.
final class RouteRehearsalOperator: XCTestCase {
    @MainActor
    func testOperate() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let action = environment["MEMOED_OPERATOR_ACTION"], !action.isEmpty else {
            throw XCTSkip("Route rehearsal operator runs only from tools/device/iphone16.")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
            + (environment["MEMOED_OPERATOR_ARGUMENTS"]?.split(separator: " ").map(String.init) ?? [])
        for key in ["MEMOED_ROUTE_RUN", "MEMOED_ROUTE_NONCE_SHA256", "FIRAAppCheckDebugToken"] {
            if let value = environment[key], !value.isEmpty { app.launchEnvironment[key] = value }
        }
        app.launch()
        switch action {
        case "launch":
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
        case "ask_text", "ask_text_cancel", "ask_text_revoke":
            let field = app.textFields["memory.search.input"]
            XCTAssertTrue(field.waitForExistence(timeout: 20))
            field.tap()
            field.typeText(environment["MEMOED_OPERATOR_TEXT"] ?? "")
            let submit = app.buttons["memory.question.submit"]
            XCTAssertTrue(submit.waitForExistence(timeout: 8))
            submit.tap()
            if action == "ask_text_cancel" {
                let cancel = app.buttons["memory.question.cancel"]
                if cancel.waitForExistence(timeout: 5) { cancel.tap() }
            }
            if action == "ask_text_revoke" {
                // Shown only while a cloud question runs; without a cloud route it never appears.
                // Its accessibility value turns from `scope_pending` to `scope_ready` once the
                // server scope exists, so the press exercises the server revoke.
                let withdraw = app.buttons["memory.question.withdrawCloudConsent"]
                if withdraw.waitForExistence(timeout: 5) {
                    let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "scope_ready"),
                                                          object: withdraw)
                    let scope = XCTWaiter().wait(for: [ready], timeout: 20) == .completed ? "scope_ready" : "scope_pending"
                    let attachment = XCTAttachment(string: scope)
                    attachment.name = "withdraw-scope"
                    attachment.lifetime = .keepAlways
                    add(attachment)
                    if withdraw.exists { withdraw.tap() }
                }
            }
            let status = app.staticTexts["memory.question.status"]
            XCTAssertTrue(status.waitForExistence(timeout: 60))
            let attachment = XCTAttachment(string: status.label)
            attachment.name = "question-status"
            attachment.lifetime = .keepAlways
            add(attachment)
        default:
            XCTFail("Unknown rehearsal action \(action)")
        }
    }
}
