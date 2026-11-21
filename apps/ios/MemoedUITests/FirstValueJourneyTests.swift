import XCTest

final class FirstValueJourneyTests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testFirstValueJourneyPersistsAfterRelaunch() {
        let app = launch(language: "en")
        XCTAssertTrue(app.staticTexts["Your memories start here"].waitForExistence(timeout: 12))
        app.buttons["memory.capture"].tap()
        app.buttons["Write a note"].tap()
        let editor = app.descendants(matching: .any)["memory.editor.text"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("lighthouse parking")
        app.buttons["memory.editor.save"].tap()
        XCTAssertTrue(app.staticTexts["Saved on this device."].waitForExistence(timeout: 12))

        find("lighthouse", in: app)
        let result = app.staticTexts["memory.result.excerpt"]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        XCTAssertEqual(result.label, "lighthouse parking")
        app.buttons["memory.result.original"].tap()
        let original = app.staticTexts["memory.original.text"]
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        XCTAssertEqual(original.label, "lighthouse")
        app.buttons["memory.original.done"].tap()

        app.buttons["memory.result.prepare"].tap()
        XCTAssertTrue(app.staticTexts["preparation.excerpt"].waitForExistence(timeout: 5))
        app.tabBars.buttons["Memories"].tap()
        app.buttons["memory.result.correct"].tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("shuttle schedule")
        app.buttons["memory.editor.save"].tap()
        XCTAssertTrue(app.staticTexts["No matching memories."].waitForExistence(timeout: 8))

        app.terminate()
        app.launch()
        find("shuttle", in: app)
        XCTAssertTrue(result.waitForExistence(timeout: 8))
        XCTAssertEqual(result.label, "shuttle schedule")
        app.buttons["memory.result.original"].tap()
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        XCTAssertEqual(original.label, "lighthouse parking")
        app.buttons["memory.original.done"].tap()
        app.buttons["memory.search.clear"].tap()
        XCTAssertTrue(app.staticTexts["On this device"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testKoreanEmptyStateAndNavigation() {
        let app = launch(language: "ko")
        XCTAssertTrue(app.staticTexts["첫 기억을 남겨 보세요"].waitForExistence(timeout: 12))
        app.tabBars.buttons["준비"].tap()
        XCTAssertTrue(app.staticTexts["준비에 담은 기억이 없습니다"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testMicrophoneDenialLeavesTextRecordingAvailable() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_MICROPHONE_DENIED"] == "1",
                          "Run on an owned simulator with microphone access revoked for this app.")
        let app = launch(language: "en")
        XCTAssertTrue(app.staticTexts["Your memories start here"].waitForExistence(timeout: 12))
        app.buttons["memory.capture"].tap()
        let recordAudio = app.buttons["capture.start"]
        XCTAssertTrue(recordAudio.isEnabled)
        recordAudio.tap()

        let state = app.staticTexts["Microphone access is off. You can write a note or enable it in Settings."]
        XCTAssertTrue(state.waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["capture.stop"].exists)
        app.buttons["memory.capture"].tap()
        app.buttons["Write a note"].tap()
        let editor = app.descendants(matching: .any)["memory.editor.text"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("lighthouse note after microphone denial")
        app.buttons["memory.editor.save"].tap()
        XCTAssertTrue(app.staticTexts["Saved on this device."].waitForExistence(timeout: 12))
    }

    @MainActor
    func testSelectPhotoThroughSystemPickerAndReopenOriginal() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_SYNTHETIC_PICKER_PHOTO"] == "1",
                          "Run on an owned simulator with the synthetic image as the newest asset.")
        let app = launch(language: "en")
        XCTAssertTrue(app.staticTexts["Your memories start here"].waitForExistence(timeout: 12))
        app.buttons["memory.capture"].tap()
        app.buttons["Choose a photo or video"].tap()
        let photo = app.images
            .matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Photo,")).firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 12))
        // The remote picker publishes the image frame, but the image itself is not hittable through XCTest.
        let frame = photo.frame
        let window = app.frame
        XCTAssertFalse(frame.isEmpty)
        XCTAssertTrue(window.contains(CGPoint(x: frame.midX, y: frame.midY)))
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX - window.minX, dy: frame.midY - window.minY)).tap()
        XCTAssertTrue(app.staticTexts["Media saved. Analysis is pending."].waitForExistence(timeout: 15))
        app.terminate()
        app.launch()
        let original = app.buttons["View original"]
        XCTAssertTrue(original.waitForExistence(timeout: 12))
        original.tap()
        XCTAssertTrue(app.images["Photo original"].waitForExistence(timeout: 8))
    }

    @MainActor
    private func launch(language: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-MemoedUITestStore", UUID().uuidString, "-AppleLanguages", "(\(language))"]
        app.launch()
        return app
    }

    @MainActor
    private func find(_ query: String, in app: XCUIApplication) {
        let search = app.textFields["memory.search.input"]
        XCTAssertTrue(search.waitForExistence(timeout: 8))
        search.tap()
        search.typeText(query)
        app.buttons["memory.search.submit"].tap()
    }
}
