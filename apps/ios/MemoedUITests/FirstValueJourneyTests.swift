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
    func testSharePreviewOpensAndCancelsSystemSheet() {
        let app = launch(language: "en")
        let excerpt = "lighthouse picnic"
        XCTAssertTrue(app.staticTexts["Your memories start here"].waitForExistence(timeout: 12))
        app.buttons["memory.capture"].tap()
        app.buttons["Write a note"].tap()
        let editor = app.descendants(matching: .any)["memory.editor.text"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText(excerpt)
        app.buttons["memory.editor.save"].tap()
        XCTAssertTrue(app.staticTexts["Saved on this device."].waitForExistence(timeout: 12))

        find("lighthouse", in: app)
        let result = app.staticTexts["memory.result.excerpt"]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        let share = app.buttons["memory.result.share"]
        XCTAssertTrue(share.exists)
        bringOnscreen(share, in: app)
        share.tap()

        let previewText = app.staticTexts["memory.share.preview.text"]
        XCTAssertTrue(previewText.waitForExistence(timeout: 5))
        XCTAssertEqual(previewText.label, excerpt)
        XCTAssertEqual(app.staticTexts["memory.share.preview.attachments"].label, "No attachments")

        app.buttons["memory.share.preview.confirm"].tap()
        let systemPreview = app.descendants(matching: .any)["LP.CaptionBar.BottomCaption"].firstMatch
        XCTAssertTrue(systemPreview.waitForExistence(timeout: 8))
        XCTAssertEqual(systemPreview.label, excerpt)
        let close = app.buttons["header.closeButton"]
        if close.exists {
            close.tap()
        } else {
            let popover = app.popovers.containing(.any, identifier: "LP.CaptionBar.BottomCaption").firstMatch
            XCTAssertTrue(popover.exists)
            let point = CGPoint(x: previewText.frame.minX + 5, y: previewText.frame.midY)
            XCTAssertFalse(popover.frame.contains(point))
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: point.x - app.frame.minX, dy: point.y - app.frame.minY)).tap()
        }
        XCTAssertFalse(systemPreview.exists)
        let cancelPreview = app.buttons["memory.share.preview.cancel"]
        XCTAssertTrue(cancelPreview.waitForExistence(timeout: 5))
        cancelPreview.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 5))
    }

    @MainActor
    func testTextQuestionRestoresAfterRelaunch() {
        let app = launch(language: "en")
        let field = app.textFields["memory.search.input"]
        XCTAssertTrue(field.waitForExistence(timeout: 12))
        field.tap()
        field.typeText("What should I bring to the lighthouse?")
        let submit = app.buttons["memory.question.submit"]
        bringOnscreen(submit, in: app)
        XCTAssertTrue(submit.exists)
        submit.tap()

        let status = app.staticTexts["memory.question.status"]
        XCTAssertTrue(status.waitForExistence(timeout: 12))
        XCTAssertEqual(status.label, "Text question saved. Analysis is unavailable on this device.")
        app.terminate()
        app.launch()
        XCTAssertTrue(status.waitForExistence(timeout: 12))
        XCTAssertEqual(status.label, "Text question saved. Analysis is unavailable on this device.")
        XCTAssertTrue(app.buttons["memory.question.voice"].isEnabled)
    }

    @MainActor
    func testAudioOriginalReturnsToReplayAfterNaturalEnd() {
        let app = XCUIApplication()
        app.launchArguments = ["-MemoedUITestStore", UUID().uuidString, "-AppleLanguages", "(en)",
                               "-MemoedUITestAudio", "YES"]
        app.launch()
        let original = app.buttons["View original"]
        XCTAssertTrue(original.waitForExistence(timeout: 12))
        original.tap()
        let play = app.buttons["memory.original.audio.play"]
        let stop = app.buttons["memory.original.audio.stop"]
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        play.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertTrue(play.waitForExistence(timeout: 10))
        XCTAssertFalse(stop.exists)
        play.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        stop.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        play.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        app.buttons["memory.original.done"].tap()
        original.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        play.tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertTrue(play.waitForExistence(timeout: 10))
        XCTAssertFalse(stop.exists)
    }

    @MainActor
    func testOfflineThenReconnectRevalidatesBeforeFreshDisplay() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-MemoedUITestStore", UUID().uuidString, "-AppleLanguages", "(en)",
            "-MemoedUITestReconnect", "YES",
        ]
        app.launch()
        let disconnect = app.buttons["connection.fixture.disconnect"]
        XCTAssertTrue(disconnect.waitForExistence(timeout: 12))
        let unsubmitted = app.textFields["memory.search.input"]
        XCTAssertTrue(unsubmitted.waitForExistence(timeout: 8))
        unsubmitted.tap()
        unsubmitted.typeText(String(repeating: "a", count: 1_025))
        app.tabBars.buttons["Preparation"].tap()
        let old = app.staticTexts["Harbor closes at noon"]
        let revoked = app.staticTexts["Marina gate code reference"]
        let retained = app.staticTexts["Forest trail remains open"]
        XCTAssertTrue(old.waitForExistence(timeout: 8))
        XCTAssertTrue(revoked.exists)
        XCTAssertTrue(retained.exists)

        disconnect.tap()
        let status = app.staticTexts["connection.status"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.label, "Offline")
        XCTAssertTrue(app.staticTexts["connection.lastChecked"].exists)
        XCTAssertTrue(old.exists && revoked.exists && retained.exists)

        app.buttons["connection.fixture.reconnect"].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.label, "Checking for changes")
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        app.tabBars.buttons["Memories"].tap()
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        XCTAssertFalse(app.buttons["memory.search.submit"].isEnabled)
        app.tabBars.buttons["Preparation"].tap()

        app.buttons["connection.fixture.reject"].tap()
        let rejected = app.staticTexts.matching(NSPredicate(
            format: "identifier == %@ AND label == %@", "connection.status", "Could not check for changes"
        )).firstMatch
        XCTAssertTrue(rejected.waitForExistence(timeout: 5))
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        app.buttons["connection.retry"].tap()
        XCTAssertEqual(status.label, "Checking for changes")
        disconnect.tap()
        XCTAssertEqual(status.label, "Offline")
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        app.buttons["connection.fixture.reconnect"].tap()
        XCTAssertEqual(status.label, "Checking for changes")
        app.buttons["connection.fixture.deliver"].tap()
        XCTAssertTrue(retained.waitForExistence(timeout: 8))
        XCTAssertFalse(old.exists || revoked.exists)
        XCTAssertFalse(status.exists)
        app.tabBars.buttons["Memories"].tap()
        let clear = app.buttons["memory.search.clear"]
        bringOnscreen(clear, in: app)
        clear.tap()
        find("evening", in: app)
        let corrected = app.staticTexts["memory.result.excerpt"]
        XCTAssertTrue(corrected.waitForExistence(timeout: 5))
        XCTAssertEqual(corrected.label, "Harbor closes in the evening")
        XCTAssertFalse(revoked.exists)
    }

    @MainActor
    func testPurposePermissionsRemainIndependent() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-MemoedUITestStore", UUID().uuidString, "-AppleLanguages", "(en)",
            "-MemoedUITestPurpose", "YES",
        ]
        app.launch()
        let run = app.buttons["purpose.fixture.run"]
        XCTAssertTrue(run.waitForExistence(timeout: 12))
        run.tap()
        let matrix = app.staticTexts["purpose.fixture.matrix"]
        XCTAssertTrue(matrix.waitForExistence(timeout: 12))
        let rows = Set(matrix.label.split(separator: "\n").map(String.init))
        XCTAssertEqual(rows, Set([
            "000 → 000", "001 → 001", "010 → 010", "011 → 011",
            "100 → 100", "101 → 101", "110 → 110", "111 → 111",
        ]))
        let protection = app.staticTexts["purpose.fixture.protection"]
        bringOnscreen(protection, in: app)
        XCTAssertEqual(protection.label, "Revocations: 3/3\nUnreviewed Share: blocked")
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
        tapPickerAsset(labeled: "Photo,", in: app)
        XCTAssertTrue(app.staticTexts["Media saved. Analysis is pending."].waitForExistence(timeout: 15))
        app.terminate()
        app.launch()
        let original = app.buttons["View original"]
        XCTAssertTrue(original.waitForExistence(timeout: 12))
        original.tap()
        XCTAssertTrue(app.images["Photo original"].waitForExistence(timeout: 8))
    }

    @MainActor
    func testSystemVideoPickerCanCancelAndPlayAnImportedVideo() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_SYNTHETIC_PICKER_VIDEO"] == "1",
                          "Run on an owned simulator with the synthetic movie as the newest video.")
        let app = launch(language: "en")
        let empty = app.staticTexts["Your memories start here"]
        XCTAssertTrue(empty.waitForExistence(timeout: 10))

        app.buttons["memory.capture"].tap()
        app.buttons["Choose a photo or video"].tap()
        let close = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "Close"])).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 8))
        close.tap()
        XCTAssertTrue(empty.waitForExistence(timeout: 6))

        app.buttons["memory.capture"].tap()
        app.buttons["Choose a photo or video"].tap()
        tapPickerAsset(labeled: "Video,", in: app)
        XCTAssertTrue(app.staticTexts["Media saved. Analysis is pending."].waitForExistence(timeout: 15))
        app.terminate()
        app.launch()
        let original = app.buttons["View original"]
        XCTAssertTrue(original.waitForExistence(timeout: 10))
        original.tap()
        let open = app.buttons["Open video"]
        XCTAssertTrue(open.waitForExistence(timeout: 6))
        open.tap()

        let player = app.descendants(matching: .any)["memory.original.video"].firstMatch
        if !player.waitForExistence(timeout: 8) {
            attachView(app)
            XCTFail("The saved video never opened in the player.")
            return
        }
        let playback = app.buttons["memory.original.video.toggle"]
        XCTAssertTrue(playback.waitForExistence(timeout: 5))
        XCTAssertEqual(playback.label, "Play video")
        playback.tap()
        waitForVideoAction("Pause video", button: playback)
        playback.tap()
        waitForVideoAction("Play video", button: playback)

        playback.tap()
        waitForVideoAction("Pause video", button: playback)
        waitForVideoAction("Play video", button: playback, timeout: 12)
        playback.tap()
        waitForVideoAction("Pause video", button: playback)
        playback.tap()
    }

    @MainActor
    private func waitForVideoAction(_ label: String, button: XCUIElement, timeout: TimeInterval = 5,
                                    file: StaticString = #filePath, line: UInt = #line) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", label),
                                                    object: button)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: timeout), .completed, file: file, line: line)
    }

    @MainActor
    private func attachView(_ app: XCUIApplication) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Original video player"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "Player accessibility hierarchy"
        hierarchy.lifetime = .keepAlways
        add(hierarchy)
    }

    @MainActor
    private func tapPickerAsset(labeled prefix: String, in app: XCUIApplication) {
        let asset = app.images.matching(NSPredicate(format: "label BEGINSWITH[c] %@", prefix)).firstMatch
        XCTAssertTrue(asset.waitForExistence(timeout: 12))
        // The remote picker publishes the image frame while the image itself is not hittable through XCTest.
        let frame = asset.frame
        let window = app.frame
        XCTAssertFalse(frame.isEmpty)
        XCTAssertTrue(window.contains(CGPoint(x: frame.midX, y: frame.midY)))
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX - window.minX, dy: frame.midY - window.minY)).tap()
    }

    @MainActor
    func testLargestTextPreservesTheFirstValueJourney() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_ACCESSIBILITY_TEXT"] == "1",
                          "Run on an owned simulator set to the largest accessibility text size.")
        let app = launch(language: "en")
        let empty = app.staticTexts["Your memories start here"]
        XCTAssertTrue(empty.waitForExistence(timeout: 10))

        app.buttons["memory.capture"].tap()
        app.buttons["Write a note"].tap()
        let editor = app.descendants(matching: .any)["memory.editor.text"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("lighthouse ferry")
        app.buttons["memory.editor.save"].tap()
        XCTAssertTrue(app.staticTexts["Saved on this device."].waitForExistence(timeout: 10))

        find("lighthouse", in: app)
        let result = app.staticTexts["memory.result.excerpt"]
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        XCTAssertEqual(result.label, "lighthouse ferry")
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists {
            let submit = keyboard.buttons["Search"]
            if submit.exists { submit.tap() }
        }
        let original = app.buttons["memory.result.original"]
        bringOnscreen(original, in: app)
        original.tap()
        XCTAssertTrue(app.staticTexts["memory.original.text"].waitForExistence(timeout: 6))
        app.buttons["memory.original.done"].tap()

        let prepare = app.buttons["memory.result.prepare"]
        bringOnscreen(prepare, in: app)
        prepare.tap()
        XCTAssertTrue(app.staticTexts["preparation.excerpt"].waitForExistence(timeout: 8))
        app.tabBars.buttons["Memories"].tap()
        let correct = app.buttons["memory.result.correct"]
        bringOnscreen(correct, in: app)
        correct.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 6))
    }

    @MainActor
    private func bringOnscreen(_ element: XCUIElement, in app: XCUIApplication,
                               file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<4 {
            if element.isHittable { return }
            app.swipeUp(velocity: .slow)
        }
        XCTAssertTrue(element.isHittable, "Control should be reachable by scrolling.", file: file, line: line)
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
