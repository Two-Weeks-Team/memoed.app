import XCTest

final class FirstValueJourneyTests: XCTestCase {
    private enum AppTab {
        case capture
        case memory
        case preparation

        func title(language: String) -> String {
            let isKorean = language.hasPrefix("ko")
            switch self {
            case .capture: return isKorean ? "기록" : "Capture"
            case .memory: return isKorean ? "기억" : "Memories"
            case .preparation: return isKorean ? "준비" : "Preparation"
            }
        }
    }

    /// Accessibility identifiers coordinated across CaptureHomeView, MemoryView,
    /// MemoryFeedView, PreparationView, CaptureMediaPresenter, OriginalView,
    /// CorrectionView, and MemoedApp.
    private enum UIID {
        // Capture home
        static let captureLanding = "capture.landing"
        static let headerBrand = "header.brand"
        static let homeHeading = "home.heading"
        static let captureStart = "capture.start"
        static let homePhoto = "home.photo"
        static let homeNote = "home.note"
        static let homeVideo = "home.video"
        static let homeLibrary = "home.library"
        static let homeReading = "home.reading"
        static let homeRecent = "home.recent"
        static let homeRecentViewAll = "home.recent.viewAll"
        static let memoryEmpty = "memory.empty"

        // Search, ask, results, and share
        static let searchInput = "memory.search.input"
        static let searchSubmit = "memory.search.submit"
        static let searchClear = "memory.search.clear"
        static let filterButton = "button.filter"
        static let filterScopeAll = "filter.scope.all"
        static let filterScopeMine = "filter.scope.mine"
        static let filterScopeSaved = "filter.scope.saved"
        static let searchClearScope = "search.clearScope"
        static let questionSubmit = "memory.question.submit"
        static let questionVoice = "memory.question.voice"
        static let questionStatus = "memory.question.status"
        static let resultExcerpt = "memory.result.excerpt"
        static let resultOriginal = "memory.result.original"
        static let resultPrepare = "memory.result.prepare"
        static let resultShare = "memory.result.share"
        static let resultCorrect = "memory.result.correct"
        static let sharePreviewText = "memory.share.preview.text"
        static let sharePreviewAttachments = "memory.share.preview.attachments"
        static let sharePreviewConfirm = "memory.share.preview.confirm"
        static let sharePreviewCancel = "memory.share.preview.cancel"

        // Global editor & original sheets
        static let editorText = "memory.editor.text"
        static let editorSave = "memory.editor.save"
        static let originalText = "memory.original.text"
        static let originalDone = "memory.original.done"
        static let originalAudioPlay = "memory.original.audio.play"
        static let originalAudioStop = "memory.original.audio.stop"
        static let originalVideo = "memory.original.video"
        static let originalVideoToggle = "memory.original.video.toggle"

        // Chronological Memories feed & Preparation
        static let feedScroll = "feed.scroll"
        static let feedRowPrefix = "feed.row."
        static let feedEmpty = "feed.empty"
        static let prepHome = "prep.home"
        static let prepEmptyState = "prep.emptyState"
        static let preparationExcerpt = "preparation.excerpt"
        static let preparationOriginal = "preparation.original"
        static let prepCreateButton = "prep.createButton"
        static let prepCreateSheet = "prep.createSheet"
        static let prepCreateTitleInput = "prep.create.titleInput"
        static let prepCreateGoalInput = "prep.create.goalInput"
        static let prepCreateMaterialPrefix = "prep.create.material."
        static let prepCreateSubmit = "prep.create.submit"
        static let prepPlanRowPrefix = "prep.planRow."
        static let prepDetail = "prep.detail"
        static let prepDetailTitle = "prep.detail.title"
        static let prepAddMaterialButton = "prep.addMaterialButton"
        static let prepChooserSheet = "prep.chooserSheet"
        static let prepChooserMaterialPrefix = "prep.chooser.material."
        static let prepChooserAddSelected = "prep.chooser.addSelected"
        static let prepEvidencePrefix = "prep.evidence."

        // Camera permission / unavailable recovery (CaptureMediaPresenter) and forbidden preview-only IDs
        static let mediaRecovery = "capture.media.recovery"
        static let mediaRecoveryTitle = "capture.media.recovery.title"
        static let mediaRecoveryMessage = "capture.media.recovery.message"
        static let mediaRecoveryChooseLibrary = "capture.media.recovery.chooseLibrary"
        static let mediaRecoveryCancel = "capture.media.recovery.cancel"
        static let mediaRecoveryOpenSettings = "capture.media.recovery.openSettings"
        static let simulatedPhotoBadge = "capture.photo.simulatedBadge"
        static let simulatedPhotoShutter = "capture.photo.shutter"
        static let simulatedVideoBadge = "capture.video.simulatedBadge"
        static let simulatedVideoRecordToggle = "capture.video.recordToggle"

        // Shared settings sheet
        static let settingsOpen = "settings.open"
        static let settingsSheet = "settings.sheet"
        static let settingsLargeText = "settings.largeText"
        static let settingsDone = "settings.done"

        // Recording bar, connectivity, and DEBUG governance fixtures
        static let captureStop = "capture.stop"
        static let connectionStatus = "connection.status"
        static let connectionLastChecked = "connection.lastChecked"
        static let connectionRetry = "connection.retry"
        static let reconnectDisconnect = "connection.fixture.disconnect"
        static let reconnectReconnect = "connection.fixture.reconnect"
        static let reconnectReject = "connection.fixture.reject"
        static let reconnectDeliver = "connection.fixture.deliver"
        static let purposeRun = "purpose.fixture.run"
        static let purposeMatrix = "purpose.fixture.matrix"
        static let purposeProtection = "purpose.fixture.protection"
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testFirstValueJourneyPersistsAfterRelaunch() {
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        assertNoDemoData(in: app)
        assertEmptyCaptureState(language: "en", in: app)

        saveTextMemory("lighthouse parking", via: UIID.homeNote, language: "en", in: app)
        waitForRecentRecord(containing: "lighthouse parking", in: app)

        find("lighthouse", in: app)
        let result = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        XCTAssertEqual(result.label, "lighthouse parking")
        app.buttons[UIID.resultOriginal].tap()
        let original = app.staticTexts[UIID.originalText]
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        XCTAssertEqual(original.label, "lighthouse parking")
        app.buttons[UIID.originalDone].tap()

        app.buttons[UIID.resultPrepare].tap()
        assertOnTab(.preparation, language: "en", in: app)
        XCTAssertTrue(app.staticTexts[UIID.preparationExcerpt].waitForExistence(timeout: 5))

        selectTab(.capture, language: "en", in: app)
        let correct = app.buttons[UIID.resultCorrect]
        XCTAssertTrue(correct.waitForExistence(timeout: 5))
        bringOnscreen(correct, in: app)
        correct.tap()
        let editor = app.descendants(matching: .any)[UIID.editorText].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("shuttle schedule")
        app.buttons[UIID.editorSave].tap()
        XCTAssertTrue(app.staticTexts["No matching memories."].waitForExistence(timeout: 8))

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        find("shuttle", in: app)
        XCTAssertTrue(result.waitForExistence(timeout: 8))
        XCTAssertEqual(result.label, "shuttle schedule")
        app.buttons[UIID.resultOriginal].tap()
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        XCTAssertEqual(original.label, "lighthouse parking")
        app.buttons[UIID.originalDone].tap()

        let clear = app.buttons[UIID.searchClear]
        bringOnscreen(clear, in: app)
        clear.tap()
        returnToCaptureHome(language: "en", in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)

        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        let correctedRow = feedRow(containing: "shuttle schedule", in: app)
        XCTAssertTrue(correctedRow.waitForExistence(timeout: 8))
    }

    @MainActor
    func testFastSaveRecentJustOneSearchFeedOriginalPreparationAndRelaunch() {
        let app = launch(language: "en")
        let firstNote = "Harbor ferry pier schedule"
        let secondReading = "Lighthouse overlook reference"

        assertCaptureHomeReady(language: "en", in: app)
        assertNoDemoData(in: app)
        assertEmptyCaptureState(language: "en", in: app)

        selectTab(.memory, language: "en", in: app)
        XCTAssertEqual(distinctFeedRowCount(in: app), 0)
        assertNoDemoData(in: app)

        selectTab(.capture, language: "en", in: app)
        saveTextMemory(firstNote, via: UIID.homeNote, language: "en", in: app)
        waitForRecentRecord(containing: firstNote, in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)

        saveTextMemory(secondReading, via: UIID.homeReading, language: "en", in: app)
        let latestRecent = waitForRecentRecord(containing: secondReading, in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1,
                       "Capture home must display only one recent real record.")
        XCTAssertFalse(elementContainsText(latestRecent, firstNote),
                       "Recent card should show only the latest saved record.")
        XCTAssertFalse(app.staticTexts[firstNote].exists,
                       "Older record should not appear as a second recent card on Capture home.")

        bringOnscreen(latestRecent, in: app)
        latestRecent.tap()
        let original = app.staticTexts[UIID.originalText]
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, secondReading)
        app.buttons[UIID.originalDone].tap()

        let seeAll = app.buttons[UIID.homeRecentViewAll]
        XCTAssertTrue(seeAll.waitForExistence(timeout: 6))
        bringOnscreen(seeAll, in: app)
        seeAll.tap()
        assertOnTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        XCTAssertEqual(distinctFeedRowCount(in: app), 2)

        let newerRow = feedRow(containing: secondReading, in: app)
        let olderRow = feedRow(containing: firstNote, in: app)
        XCTAssertTrue(newerRow.waitForExistence(timeout: 6))
        XCTAssertTrue(olderRow.waitForExistence(timeout: 6))
        XCTAssertLessThan(newerRow.frame.minY, olderRow.frame.minY,
                          "Memories feed must display real records newest-first.")

        openFeedRowOriginal(olderRow, language: "en", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, firstNote)
        app.buttons[UIID.originalDone].tap()

        selectTab(.capture, language: "en", in: app)
        find("Harbor", in: app)
        let result = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        XCTAssertEqual(result.label, firstNote)
        app.buttons[UIID.resultOriginal].tap()
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, firstNote)
        app.buttons[UIID.originalDone].tap()

        let prepare = app.buttons[UIID.resultPrepare]
        bringOnscreen(prepare, in: app)
        prepare.tap()
        assertOnTab(.preparation, language: "en", in: app)
        let prepExcerpt = app.staticTexts[UIID.preparationExcerpt]
        XCTAssertTrue(prepExcerpt.waitForExistence(timeout: 6))
        XCTAssertEqual(prepExcerpt.label, firstNote)

        openPreparationOriginal(language: "en", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, firstNote)
        app.buttons[UIID.originalDone].tap()

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        waitForRecentRecord(containing: secondReading, in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)

        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        XCTAssertEqual(distinctFeedRowCount(in: app), 2)
        let relaunchedOlderRow = feedRow(containing: firstNote, in: app)
        XCTAssertTrue(relaunchedOlderRow.waitForExistence(timeout: 6))
        openFeedRowOriginal(relaunchedOlderRow, language: "en", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, firstNote)
        app.buttons[UIID.originalDone].tap()

        selectTab(.preparation, language: "en", in: app)
        XCTAssertTrue(prepExcerpt.waitForExistence(timeout: 6))
        XCTAssertEqual(prepExcerpt.label, firstNote)
        openPreparationOriginal(language: "en", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, firstNote)
        app.buttons[UIID.originalDone].tap()
    }

    @MainActor
    func testPreparationPlanCreationSourceSelectionPersistsAndOpensOriginal() {
        let app = launch(language: "en")
        let firstNote = "Harbor ferry pier schedule"
        let secondReading = "Lighthouse overlook reference"
        let planTitle = "Weekend coast plan"
        let planGoal = "Check ferry schedule and parking"

        assertCaptureHomeReady(language: "en", in: app)
        assertNoDemoData(in: app)
        assertEmptyCaptureState(language: "en", in: app)

        saveTextMemory(firstNote, via: UIID.homeNote, language: "en", in: app)
        waitForRecentRecord(containing: firstNote, in: app)
        saveTextMemory(secondReading, via: UIID.homeReading, language: "en", in: app)
        waitForRecentRecord(containing: secondReading, in: app)

        selectTab(.preparation, language: "en", in: app)
        XCTAssertTrue(app.descendants(matching: .any)[UIID.prepEmptyState].firstMatch.waitForExistence(timeout: 6))

        let createButton = app.buttons[UIID.prepCreateButton]
        XCTAssertTrue(createButton.waitForExistence(timeout: 8))
        createButton.tap()

        let titleField = app.textFields[UIID.prepCreateTitleInput]
        XCTAssertTrue(titleField.waitForExistence(timeout: 6))
        titleField.tap()
        titleField.typeText(planTitle)

        let goalField = app.descendants(matching: .any)[UIID.prepCreateGoalInput].firstMatch
        XCTAssertTrue(goalField.waitForExistence(timeout: 5))
        goalField.tap()
        goalField.typeText(planGoal)

        let firstSourceRow = selectablePlanMaterial(
            prefix: UIID.prepCreateMaterialPrefix,
            containing: firstNote,
            in: app
        )
        XCTAssertTrue(firstSourceRow.waitForExistence(timeout: 6),
                      "Create preparation sheet should list saved source '\(firstNote)'.")
        bringOnscreen(firstSourceRow, in: app)
        firstSourceRow.tap()

        let submitCreate = app.buttons[UIID.prepCreateSubmit]
        XCTAssertTrue(submitCreate.waitForExistence(timeout: 5))
        XCTAssertTrue(submitCreate.isEnabled)
        submitCreate.tap()

        openPersistedPlanDetail(titled: planTitle, in: app)
        XCTAssertTrue(app.staticTexts[firstNote].waitForExistence(timeout: 8))

        let addMore = app.buttons[UIID.prepAddMaterialButton]
        XCTAssertTrue(addMore.waitForExistence(timeout: 6))
        bringOnscreen(addMore, in: app)
        addMore.tap()

        let secondSourceRow = selectablePlanMaterial(
            prefix: UIID.prepChooserMaterialPrefix,
            containing: secondReading,
            in: app
        )
        XCTAssertTrue(secondSourceRow.waitForExistence(timeout: 6),
                      "Plan source chooser should list remaining saved source '\(secondReading)'.")
        bringOnscreen(secondSourceRow, in: app)
        secondSourceRow.tap()

        let confirmAdd = app.buttons[UIID.prepChooserAddSelected]
        XCTAssertTrue(confirmAdd.waitForExistence(timeout: 5))
        XCTAssertTrue(confirmAdd.isEnabled)
        confirmAdd.tap()

        XCTAssertTrue(app.staticTexts[secondReading].waitForExistence(timeout: 8))
        assertPlanEvidenceOpensOriginals([firstNote, secondReading], in: app)

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        selectTab(.preparation, language: "en", in: app)

        let persistedPlanRow = persistedPlanRow(containing: planTitle, in: app)
        XCTAssertTrue(persistedPlanRow.waitForExistence(timeout: 10),
                      "Created preparation plan '\(planTitle)' must persist on this device after relaunch.")
        XCTAssertFalse(app.descendants(matching: .any)[UIID.prepEmptyState].firstMatch.exists)
        bringOnscreen(persistedPlanRow, in: app)
        persistedPlanRow.tap()

        let detailTitle = app.staticTexts[UIID.prepDetailTitle]
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 8))
        XCTAssertEqual(detailTitle.label, planTitle)
        XCTAssertTrue(app.staticTexts[planGoal].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts[firstNote].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts[secondReading].waitForExistence(timeout: 6))

        assertPlanEvidenceOpensOriginals([firstNote, secondReading], in: app)
    }

    @MainActor
    func testSearchScopeFilterAndPersistedSettingsToggle() {
        let app = launch(language: "en")
        let uniqueQuery = "coastline"
        let ownNote = "Coastline ferry pier memo"
        let savedReading = "Coastline hotel parking guide"

        assertCaptureHomeReady(language: "en", in: app)
        assertNoDemoData(in: app)
        assertEmptyCaptureState(language: "en", in: app)

        saveTextMemory(ownNote, via: UIID.homeNote, language: "en", in: app)
        waitForRecentRecord(containing: ownNote, in: app)
        saveTextMemory(savedReading, via: UIID.homeReading, language: "en", in: app)
        waitForRecentRecord(containing: savedReading, in: app)

        // Filter to saved readings before searching and confirm only the saved reading matches.
        selectSearchScope(UIID.filterScopeSaved, in: app)
        find(uniqueQuery, in: app)
        assertExactSearchResultExcerpts([savedReading], in: app)
        XCTAssertTrue(app.buttons[UIID.searchClearScope].waitForExistence(timeout: 5))

        // Switch scope to own records and verify live search results swap to only the own note.
        selectSearchScope(UIID.filterScopeMine, in: app)
        assertExactSearchResultExcerpts([ownNote], in: app)

        // Switch back to saved readings to verify bidirectional scope filtering.
        selectSearchScope(UIID.filterScopeSaved, in: app)
        assertExactSearchResultExcerpts([savedReading], in: app)

        // Switch back to all records and confirm both real sources match.
        selectSearchScope(UIID.filterScopeAll, in: app)
        assertExactSearchResultExcerpts([ownNote, savedReading], in: app)
        XCTAssertFalse(app.buttons[UIID.searchClearScope].exists)

        let clear = app.buttons[UIID.searchClear]
        bringOnscreen(clear, in: app)
        clear.tap()
        returnToCaptureHome(language: "en", in: app)

        // Open shared Settings from Capture, toggle persisted larger text without assuming
        // initial false (standard UserDefaults is shared), and always restore via defer.
        openSettings(from: .capture, language: "en", in: app)
        let toggle = app.switches[UIID.settingsLargeText].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 6))
        let initialLargerText = isSwitchOn(toggle)
        let flippedLargerText = !initialLargerText

        defer {
            restoreLargerReadingText(to: initialLargerText, in: app)
        }

        setSwitch(toggle, to: flippedLargerText)
        closeSettings(in: app)

        // Relaunch and verify persistence through Preparation's shared Settings entry.
        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        selectTab(.preparation, language: "en", in: app)
        assertOnTab(.preparation, language: "en", in: app)

        openSettings(from: .preparation, language: "en", in: app)
        let relaunchedToggle = app.switches[UIID.settingsLargeText].firstMatch
        XCTAssertTrue(relaunchedToggle.waitForExistence(timeout: 6))
        XCTAssertEqual(isSwitchOn(relaunchedToggle), flippedLargerText,
                       "Larger reading text preference should persist across relaunch.")
        closeSettings(in: app)
    }

    @MainActor
    func testSharePreviewOpensAndCancelsSystemSheet() {
        let app = launch(language: "en")
        let excerpt = "lighthouse picnic"
        assertCaptureHomeReady(language: "en", in: app)
        saveTextMemory(excerpt, via: UIID.homeNote, language: "en", in: app)

        find("lighthouse", in: app)
        let result = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        let share = app.buttons[UIID.resultShare]
        XCTAssertTrue(share.exists)
        bringOnscreen(share, in: app)
        share.tap()

        let previewText = app.staticTexts[UIID.sharePreviewText]
        XCTAssertTrue(previewText.waitForExistence(timeout: 5))
        XCTAssertEqual(previewText.label, excerpt)
        XCTAssertEqual(app.staticTexts[UIID.sharePreviewAttachments].label, "No attachments")

        app.buttons[UIID.sharePreviewConfirm].tap()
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
        let cancelPreview = app.buttons[UIID.sharePreviewCancel]
        XCTAssertTrue(cancelPreview.waitForExistence(timeout: 5))
        cancelPreview.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 5))
    }

    @MainActor
    func testTextQuestionRestoresAfterRelaunch() {
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        openSearchSurfaceIfNeeded(in: app)

        let field = app.textFields[UIID.searchInput]
        XCTAssertTrue(field.waitForExistence(timeout: 12))
        field.tap()
        field.typeText("What should I bring to the lighthouse?")
        let submit = app.buttons[UIID.questionSubmit]
        bringOnscreen(submit, in: app)
        XCTAssertTrue(submit.exists)
        submit.tap()

        let status = app.staticTexts[UIID.questionStatus]
        XCTAssertTrue(status.waitForExistence(timeout: 12))
        XCTAssertEqual(status.label, "Text question saved. Analysis is unavailable on this device.")

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        if !status.waitForExistence(timeout: 3) {
            openSearchSurfaceIfNeeded(in: app)
        }
        XCTAssertTrue(status.waitForExistence(timeout: 12))
        XCTAssertEqual(status.label, "Text question saved. Analysis is unavailable on this device.")
        let voiceQuestion = app.buttons[UIID.questionVoice]
        bringOnscreen(voiceQuestion, in: app)
        XCTAssertTrue(voiceQuestion.isEnabled)
    }

    @MainActor
    func testAudioOriginalReturnsToReplayAfterNaturalEnd() {
        let app = XCUIApplication()
        app.launchArguments = ["-MemoedUITestStore", UUID().uuidString, "-AppleLanguages", "(en)",
                               "-MemoedUITestAudio", "YES"]
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        XCTAssertTrue(recentRecordButton(in: app).waitForExistence(timeout: 12))

        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        let audioRow = feedRows(in: app).firstMatch
        XCTAssertTrue(audioRow.waitForExistence(timeout: 12))
        openFeedRowOriginal(audioRow, language: "en", in: app)

        let play = app.buttons[UIID.originalAudioPlay]
        let stop = app.buttons[UIID.originalAudioStop]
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
        app.buttons[UIID.originalDone].tap()

        XCTAssertTrue(audioRow.waitForExistence(timeout: 6))
        openFeedRowOriginal(audioRow, language: "en", in: app)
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
        let disconnect = app.buttons[UIID.reconnectDisconnect]
        XCTAssertTrue(disconnect.waitForExistence(timeout: 12))

        openSearchSurfaceIfNeeded(in: app)
        let unsubmitted = app.textFields[UIID.searchInput]
        XCTAssertTrue(unsubmitted.waitForExistence(timeout: 8))
        unsubmitted.tap()
        unsubmitted.typeText(String(repeating: "a", count: 1_025))
        let dismissKeyboard = app.buttons["memory.search.dismissKeyboard"]
        XCTAssertTrue(dismissKeyboard.waitForExistence(timeout: 5))
        dismissKeyboard.tap()
        XCTAssertEqual(unsubmitted.value as? String, String(repeating: "a", count: 1_025))
        selectTab(.preparation, language: "en", in: app)
        assertOnTab(.preparation, language: "en", in: app)
        let old = app.staticTexts["Harbor closes at noon"]
        let revoked = app.staticTexts["Marina gate code reference"]
        let retained = app.staticTexts["Forest trail remains open"]
        XCTAssertTrue(old.waitForExistence(timeout: 8))
        XCTAssertTrue(revoked.exists)
        XCTAssertTrue(retained.exists)

        disconnect.tap()
        let status = app.staticTexts[UIID.connectionStatus]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.label, "Offline")
        XCTAssertTrue(app.staticTexts[UIID.connectionLastChecked].exists)
        XCTAssertTrue(old.exists && revoked.exists && retained.exists)

        app.buttons[UIID.reconnectReconnect].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertEqual(status.label, "Checking for changes")
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)

        selectTab(.memory, language: "en", in: app)
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        XCTAssertEqual(distinctFeedRowCount(in: app), 0)

        selectTab(.capture, language: "en", in: app)
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        XCTAssertFalse(app.buttons[UIID.searchSubmit].isEnabled)
        selectTab(.preparation, language: "en", in: app)

        app.buttons[UIID.reconnectReject].tap()
        let rejected = app.staticTexts.matching(NSPredicate(
            format: "identifier == %@ AND label == %@", UIID.connectionStatus, "Could not check for changes"
        )).firstMatch
        XCTAssertTrue(rejected.waitForExistence(timeout: 5))
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        app.buttons[UIID.connectionRetry].tap()
        XCTAssertEqual(status.label, "Checking for changes")
        disconnect.tap()
        XCTAssertEqual(status.label, "Offline")
        XCTAssertFalse(old.exists || revoked.exists || retained.exists)
        app.buttons[UIID.reconnectReconnect].tap()
        XCTAssertEqual(status.label, "Checking for changes")
        app.buttons[UIID.reconnectDeliver].tap()
        XCTAssertTrue(retained.waitForExistence(timeout: 8))
        XCTAssertFalse(old.exists || revoked.exists)
        XCTAssertFalse(status.exists)

        selectTab(.capture, language: "en", in: app)
        let clear = app.buttons[UIID.searchClear]
        bringOnscreen(clear, in: app)
        clear.tap()
        find("evening", in: app)
        let corrected = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(corrected.waitForExistence(timeout: 5))
        XCTAssertEqual(corrected.label, "Harbor closes in the evening")
        XCTAssertFalse(revoked.exists)

        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        XCTAssertTrue(feedRow(containing: "Harbor closes in the evening", in: app).waitForExistence(timeout: 6))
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
        assertCaptureHomeReady(language: "en", in: app)
        let run = app.buttons[UIID.purposeRun]
        if !run.waitForExistence(timeout: 3) {
            openSearchSurfaceIfNeeded(in: app)
        }
        XCTAssertTrue(run.waitForExistence(timeout: 12))
        bringOnscreen(run, in: app)
        run.tap()

        let matrix = app.staticTexts[UIID.purposeMatrix]
        XCTAssertTrue(matrix.waitForExistence(timeout: 12))
        let rows = Set(matrix.label.split(separator: "\n").map(String.init))
        XCTAssertEqual(rows, Set([
            "000 → 000", "001 → 001", "010 → 010", "011 → 011",
            "100 → 100", "101 → 101", "110 → 110", "111 → 111",
        ]))
        let protection = app.staticTexts[UIID.purposeProtection]
        bringOnscreen(protection, in: app)
        XCTAssertEqual(protection.label, "Revocations: 3/3\nUnreviewed Share: blocked")
    }

    @MainActor
    func testKoreanEmptyStateAndNavigation() {
        let app = launch(language: "ko")
        assertCaptureHomeReady(language: "ko", in: app)
        XCTAssertTrue(app.staticTexts[UIID.headerBrand].waitForExistence(timeout: 6))
        XCTAssertEqual(app.staticTexts[UIID.headerBrand].label, "Memoed")
        XCTAssertTrue(app.staticTexts[UIID.homeHeading].waitForExistence(timeout: 6))
        assertAllCaptureControlsVisible(in: app)
        assertNoDemoData(in: app)
        assertEmptyCaptureState(language: "ko", in: app)

        selectTab(.memory, language: "ko", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        XCTAssertTrue(app.descendants(matching: .any)[UIID.feedEmpty].firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(distinctFeedRowCount(in: app), 0)
        assertNoDemoData(in: app)

        selectTab(.preparation, language: "ko", in: app)
        XCTAssertTrue(app.descendants(matching: .any)[UIID.prepEmptyState].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["준비에 담은 기억이 없습니다"].waitForExistence(timeout: 5))
        assertNoDemoData(in: app)

        selectTab(.capture, language: "ko", in: app)
        XCTAssertTrue(app.buttons[UIID.homeNote].waitForExistence(timeout: 5))
    }

    @MainActor
    func testKoreanNewDesignFastSaveFeedAndPreparation() {
        let app = launch(language: "ko")
        let noteText = "Gangmun beach parking memo"
        let readingText = "Gyeongpo sunrise guide"

        assertCaptureHomeReady(language: "ko", in: app)
        assertAllCaptureControlsVisible(in: app)
        assertNoDemoData(in: app)

        saveTextMemory(noteText, via: UIID.homeNote, language: "ko", in: app)
        waitForRecentRecord(containing: noteText, in: app)
        saveTextMemory(readingText, via: UIID.homeReading, language: "ko", in: app)

        let recent = waitForRecentRecord(containing: readingText, in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)
        XCTAssertFalse(elementContainsText(recent, noteText))
        XCTAssertFalse(app.staticTexts[noteText].exists)

        let seeAll = app.buttons[UIID.homeRecentViewAll]
        XCTAssertTrue(seeAll.waitForExistence(timeout: 6))
        bringOnscreen(seeAll, in: app)
        seeAll.tap()
        assertOnTab(.memory, language: "ko", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        XCTAssertEqual(distinctFeedRowCount(in: app), 2)

        let noteRow = feedRow(containing: noteText, in: app)
        XCTAssertTrue(noteRow.waitForExistence(timeout: 6))
        openFeedRowOriginal(noteRow, language: "ko", in: app)
        let original = app.staticTexts[UIID.originalText]
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, noteText)
        app.buttons[UIID.originalDone].tap()

        selectTab(.capture, language: "ko", in: app)
        find("Gangmun", in: app)
        let result = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        XCTAssertEqual(result.label, noteText)
        app.buttons[UIID.resultPrepare].tap()

        assertOnTab(.preparation, language: "ko", in: app)
        let prepExcerpt = app.staticTexts[UIID.preparationExcerpt]
        XCTAssertTrue(prepExcerpt.waitForExistence(timeout: 6))
        XCTAssertEqual(prepExcerpt.label, noteText)
        openPreparationOriginal(language: "ko", in: app)
        XCTAssertTrue(original.waitForExistence(timeout: 6))
        XCTAssertEqual(original.label, noteText)
        app.buttons[UIID.originalDone].tap()

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "ko", in: app)
        waitForRecentRecord(containing: readingText, in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)
    }

    @MainActor
    func testCameraUnavailableOrDeniedOnSimulatorOffersLibraryFallback() {
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        assertNoRecentRecord(in: app)

        // Photo capture on simulator (or when camera permission is denied) must fail honestly
        // without synthetic camera fallbacks and offer an explicit library import alternative.
        let photoButton = app.buttons[UIID.homePhoto]
        XCTAssertTrue(photoButton.waitForExistence(timeout: 6))
        bringOnscreen(photoButton, in: app)
        photoButton.tap()

        assertNoSyntheticCamera(in: app)
        let photoRecoveryFallback = waitForCameraRecoveryFallback(in: app)
        XCTAssertTrue(photoRecoveryFallback.isEnabled)
        dismissCameraRecovery(in: app)
        XCTAssertTrue(photoButton.waitForExistence(timeout: 6))
        assertNoRecentRecord(in: app)

        // Video capture must likewise refuse synthetic capture and route fallback to the real system PhotosPicker.
        let videoButton = app.buttons[UIID.homeVideo]
        XCTAssertTrue(videoButton.waitForExistence(timeout: 6))
        bringOnscreen(videoButton, in: app)
        videoButton.tap()

        assertNoSyntheticCamera(in: app)
        let videoRecoveryFallback = waitForCameraRecoveryFallback(in: app)
        XCTAssertTrue(videoRecoveryFallback.isEnabled)
        bringOnscreen(videoRecoveryFallback, in: app)
        videoRecoveryFallback.tap()

        let pickerClose = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "Close"])).firstMatch
        XCTAssertTrue(pickerClose.waitForExistence(timeout: 10),
                      "Explicit library fallback should open the system PhotosPicker.")
        pickerClose.tap()

        XCTAssertTrue(app.buttons[UIID.homeNote].waitForExistence(timeout: 8))
        assertNoRecentRecord(in: app)
        selectTab(.memory, language: "en", in: app)
        XCTAssertEqual(distinctFeedRowCount(in: app), 0)
    }

    @MainActor
    func testMicrophoneDenialLeavesTextRecordingAvailable() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_MICROPHONE_DENIED"] == "1",
                          "Run on an owned simulator with microphone access revoked for this app.")
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)

        let recordAudio = captureAudioButton(in: app)
        XCTAssertTrue(recordAudio.waitForExistence(timeout: 8))
        XCTAssertTrue(recordAudio.isEnabled)
        recordAudio.tap()

        let state = app.staticTexts["Microphone access is off. You can write a note or enable it in Settings."]
        XCTAssertTrue(state.waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons[UIID.captureStop].exists)

        saveTextMemory("lighthouse note after microphone denial", via: UIID.homeNote, language: "en", in: app)
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 1)
    }

    @MainActor
    func testSelectPhotoThroughSystemPickerAndReopenOriginal() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_SYNTHETIC_PICKER_PHOTO"] == "1",
                          "Run on an owned simulator with the synthetic image as the newest asset.")
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        assertNoRecentRecord(in: app)

        let libraryButton = app.buttons[UIID.homeLibrary]
        XCTAssertTrue(libraryButton.waitForExistence(timeout: 6))
        bringOnscreen(libraryButton, in: app)
        libraryButton.tap()
        tapPickerAsset(labeled: "Photo,", in: app)
        let keepLocal = app.buttons["Keep on this device"]
        XCTAssertTrue(keepLocal.waitForExistence(timeout: 12), "New raw-media scope must be chosen before any upload.")
        keepLocal.tap()
        XCTAssertTrue(app.staticTexts["Media saved. Analysis is pending."].waitForExistence(timeout: 15))

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        XCTAssertTrue(recentRecordButton(in: app).waitForExistence(timeout: 12))

        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        let photoRow = feedRows(in: app).firstMatch
        XCTAssertTrue(photoRow.waitForExistence(timeout: 12))
        openFeedRowOriginal(photoRow, language: "en", in: app)
        XCTAssertTrue(app.images["Photo original"].waitForExistence(timeout: 8))
    }

    @MainActor
    func testSystemVideoPickerCanCancelAndPlayAnImportedVideo() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_SYNTHETIC_PICKER_VIDEO"] == "1",
                          "Run on an owned simulator with the synthetic movie as the newest video.")
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        assertNoRecentRecord(in: app)

        let libraryButton = app.buttons[UIID.homeLibrary]
        XCTAssertTrue(libraryButton.waitForExistence(timeout: 6))
        bringOnscreen(libraryButton, in: app)
        libraryButton.tap()
        let close = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "Close"])).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 8))
        close.tap()
        XCTAssertTrue(libraryButton.waitForExistence(timeout: 6))
        assertNoRecentRecord(in: app)

        bringOnscreen(libraryButton, in: app)
        libraryButton.tap()
        tapPickerAsset(labeled: "Video,", in: app)
        XCTAssertTrue(app.staticTexts["Media saved. Analysis is pending."].waitForExistence(timeout: 15))

        app.terminate()
        app.launch()
        assertCaptureHomeReady(language: "en", in: app)
        selectTab(.memory, language: "en", in: app)
        XCTAssertTrue(feedContainer(in: app).waitForExistence(timeout: 8))
        let videoRow = feedRows(in: app).firstMatch
        XCTAssertTrue(videoRow.waitForExistence(timeout: 10))
        openFeedRowOriginal(videoRow, language: "en", in: app)

        let open = app.buttons["Open video"]
        XCTAssertTrue(open.waitForExistence(timeout: 6))
        open.tap()

        let player = app.descendants(matching: .any)[UIID.originalVideo].firstMatch
        if !player.waitForExistence(timeout: 8) {
            attachView(app)
            XCTFail("The saved video never opened in the player.")
            return
        }
        let playback = app.buttons[UIID.originalVideoToggle]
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
    func testLargestTextPreservesTheFirstValueJourney() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["MEMOED_ACCESSIBILITY_TEXT"] == "1",
                          "Run on an owned simulator set to the largest accessibility text size.")
        let app = launch(language: "en")
        assertCaptureHomeReady(language: "en", in: app)
        assertNoRecentRecord(in: app)

        saveTextMemory("lighthouse ferry", via: UIID.homeNote, language: "en", in: app)

        find("lighthouse", in: app)
        let result = app.staticTexts[UIID.resultExcerpt]
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        XCTAssertEqual(result.label, "lighthouse ferry")
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists {
            let submit = keyboard.buttons["Search"]
            if submit.exists { submit.tap() }
        }
        let original = app.buttons[UIID.resultOriginal]
        bringOnscreen(original, in: app)
        original.tap()
        XCTAssertTrue(app.staticTexts[UIID.originalText].waitForExistence(timeout: 6))
        app.buttons[UIID.originalDone].tap()

        let prepare = app.buttons[UIID.resultPrepare]
        bringOnscreen(prepare, in: app)
        prepare.tap()
        assertOnTab(.preparation, language: "en", in: app)
        XCTAssertTrue(app.staticTexts[UIID.preparationExcerpt].waitForExistence(timeout: 8))

        selectTab(.capture, language: "en", in: app)
        let correct = app.buttons[UIID.resultCorrect]
        bringOnscreen(correct, in: app)
        correct.tap()
        let editor = app.descendants(matching: .any)[UIID.editorText].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 6))
    }

    // MARK: - Navigation & Capture Helpers

    @MainActor
    private func launch(language: String) -> XCUIApplication {
        let app = XCUIApplication()
        let locale = language.hasPrefix("ko") ? "ko_KR" : "en_US"
        app.launchArguments = [
            "-MemoedUITestStore", UUID().uuidString,
            "-AppleLanguages", "(\(language))",
            "-AppleLocale", locale,
        ]
        app.launch()
        return app
    }

    @MainActor
    private func selectTab(_ tab: AppTab, language: String, in app: XCUIApplication,
                           file: StaticString = #filePath, line: UInt = #line) {
        let button = app.tabBars.buttons[tab.title(language: language)]
        XCTAssertTrue(button.waitForExistence(timeout: 8),
                      "Tab \(tab.title(language: language)) should exist.", file: file, line: line)
        button.tap()
    }

    @MainActor
    private func assertOnTab(_ tab: AppTab, language: String, in app: XCUIApplication,
                             file: StaticString = #filePath, line: UInt = #line) {
        let button = app.tabBars.buttons[tab.title(language: language)]
        XCTAssertTrue(button.waitForExistence(timeout: 8),
                      "Tab \(tab.title(language: language)) should exist.", file: file, line: line)
        XCTAssertTrue(button.isSelected,
                      "Expected active tab \(tab.title(language: language)).", file: file, line: line)
    }

    @MainActor
    private func assertCaptureHomeReady(language: String, in app: XCUIApplication,
                                        file: StaticString = #filePath, line: UInt = #line) {
        assertOnTab(.capture, language: language, in: app, file: file, line: line)
        let noteButton = app.buttons[UIID.homeNote]
        XCTAssertTrue(noteButton.waitForExistence(timeout: 12),
                      "Capture home should open ready with primary capture actions.", file: file, line: line)
    }

    @MainActor
    private func assertAllCaptureControlsVisible(in app: XCUIApplication,
                                                 file: StaticString = #filePath, line: UInt = #line) {
        let audio = captureAudioButton(in: app)
        XCTAssertTrue(audio.waitForExistence(timeout: 6), "Audio capture action should exist.", file: file, line: line)
        XCTAssertTrue(audio.isEnabled, file: file, line: line)
        for identifier in [UIID.homePhoto, UIID.homeNote, UIID.homeVideo, UIID.homeLibrary, UIID.homeReading] {
            let button = app.buttons[identifier]
            XCTAssertTrue(button.waitForExistence(timeout: 5),
                          "Capture action \(identifier) should exist.", file: file, line: line)
            XCTAssertTrue(button.isEnabled, "Capture action \(identifier) should be enabled.", file: file, line: line)
        }
    }

    @MainActor
    private func captureAudioButton(in app: XCUIApplication) -> XCUIElement {
        app.buttons[UIID.captureStart]
    }

    @MainActor
    private func recentRecordButton(in app: XCUIApplication) -> XCUIElement {
        app.buttons[UIID.homeRecent]
    }

    @MainActor
    @discardableResult
    private func waitForRecentRecord(containing expected: String, in app: XCUIApplication,
                                     timeout: TimeInterval = 10,
                                     file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let byLabel = app.buttons.matching(
            NSPredicate(format: "identifier == %@ AND label CONTAINS[c] %@", UIID.homeRecent, expected)
        ).firstMatch
        if byLabel.waitForExistence(timeout: timeout) {
            return byLabel
        }
        let byDescendant = app.buttons.matching(identifier: UIID.homeRecent)
            .containing(NSPredicate(format: "label CONTAINS[c] %@", expected))
            .firstMatch
        XCTAssertTrue(byDescendant.waitForExistence(timeout: 2),
                      "Expected single recent record containing '\(expected)'.",
                      file: file, line: line)
        return byDescendant
    }

    @MainActor
    private func assertNoRecentRecord(in app: XCUIApplication,
                                      file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(app.buttons.matching(identifier: UIID.homeRecent).count, 0,
                       "Empty store must not show a recent record button.", file: file, line: line)
    }

    @MainActor
    private func assertEmptyCaptureState(language: String, in app: XCUIApplication,
                                         file: StaticString = #filePath, line: UInt = #line) {
        assertNoRecentRecord(in: app, file: file, line: line)
        let title = language.hasPrefix("ko") ? "첫 기억을 남겨 보세요" : "Your memories start here"
        XCTAssertTrue(app.staticTexts[title].waitForExistence(timeout: 12),
                      "Expected honest empty state '\(title)'.", file: file, line: line)
    }

    @MainActor
    private func assertNoDemoData(in app: XCUIApplication,
                                  file: StaticString = #filePath, line: UInt = #line) {
        for forbidden in ["Seaforest Stay", "Tidewalk", "Slow Coast", "바다 앞 카페", "이번 주말 강릉 준비"] {
            XCTAssertFalse(app.staticTexts[forbidden].exists,
                           "Production app must not display demo/preview content '\(forbidden)'.",
                           file: file, line: line)
        }
    }

    @MainActor
    private func saveTextMemory(_ body: String, via buttonIdentifier: String, language: String,
                                in app: XCUIApplication,
                                file: StaticString = #filePath, line: UInt = #line) {
        let trigger = app.buttons[buttonIdentifier]
        XCTAssertTrue(trigger.waitForExistence(timeout: 8),
                      "Capture button \(buttonIdentifier) should exist.", file: file, line: line)
        bringOnscreen(trigger, in: app, file: file, line: line)
        trigger.tap()

        let editor = app.descendants(matching: .any)[UIID.editorText].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 6), file: file, line: line)
        editor.tap()
        editor.typeText(body)
        app.buttons[UIID.editorSave].tap()

        let savedText = language.hasPrefix("ko") ? "이 기기에 저장했습니다." : "Saved on this device."
        XCTAssertTrue(app.staticTexts[savedText].waitForExistence(timeout: 12),
                      "Expected save confirmation '\(savedText)'.", file: file, line: line)
    }

    @MainActor
    private func returnToCaptureHome(language: String, in app: XCUIApplication,
                                     file: StaticString = #filePath, line: UInt = #line) {
        selectTab(.capture, language: language, in: app, file: file, line: line)
        let noteButton = app.buttons[UIID.homeNote]
        if noteButton.waitForExistence(timeout: 2) { return }
        let back = app.navigationBars.buttons.firstMatch
        if back.exists && back.isHittable {
            back.tap()
        }
        XCTAssertTrue(noteButton.waitForExistence(timeout: 6),
                      "Should return to Capture home landing.", file: file, line: line)
    }

    // MARK: - Search, Feed, Preparation & Camera Helpers

    @MainActor
    private func openSearchSurfaceIfNeeded(in app: XCUIApplication,
                                           file: StaticString = #filePath, line: UInt = #line) {
        let searchField = app.textFields[UIID.searchInput]
        XCTAssertTrue(searchField.waitForExistence(timeout: 8),
                      "Search field \(UIID.searchInput) should exist on Capture home.",
                      file: file, line: line)
    }

    @MainActor
    private func find(_ query: String, in app: XCUIApplication,
                      file: StaticString = #filePath, line: UInt = #line) {
        openSearchSurfaceIfNeeded(in: app, file: file, line: line)
        let search = app.textFields[UIID.searchInput]
        XCTAssertTrue(search.waitForExistence(timeout: 8), file: file, line: line)
        bringOnscreen(search, in: app, file: file, line: line)
        search.tap()
        search.typeText(query)
        let submit = app.buttons[UIID.searchSubmit]
        XCTAssertTrue(submit.waitForExistence(timeout: 5), file: file, line: line)
        bringOnscreen(submit, in: app, file: file, line: line)
        submit.tap()
    }

    @MainActor
    private func selectSearchScope(_ scopeIdentifier: String, in app: XCUIApplication,
                                   file: StaticString = #filePath, line: UInt = #line) {
        let filterButton = app.buttons[UIID.filterButton]
        XCTAssertTrue(filterButton.waitForExistence(timeout: 6),
                      "Search scope filter button \(UIID.filterButton) should exist.",
                      file: file, line: line)
        bringOnscreen(filterButton, in: app, file: file, line: line)
        filterButton.tap()

        let scopeOption = app.buttons[scopeIdentifier]
        XCTAssertTrue(scopeOption.waitForExistence(timeout: 6),
                      "Scope option \(scopeIdentifier) should appear in filter sheet.",
                      file: file, line: line)
        scopeOption.tap()
        let sheetDismissed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: scopeOption
        )
        XCTAssertEqual(XCTWaiter.wait(for: [sheetDismissed], timeout: 6), .completed,
                       "Filter sheet should dismiss after selecting \(scopeIdentifier).",
                       file: file, line: line)
    }

    @MainActor
    private func assertExactSearchResultExcerpts(_ expected: [String], in app: XCUIApplication,
                                                 file: StaticString = #filePath, line: UInt = #line) {
        for text in expected {
            let match = app.staticTexts.matching(
                NSPredicate(format: "identifier == %@ AND label == %@", UIID.resultExcerpt, text)
            ).firstMatch
            XCTAssertTrue(match.waitForExistence(timeout: 8),
                          "Expected search result excerpt '\(text)'.",
                          file: file, line: line)
        }
        let excerpts = app.staticTexts.matching(identifier: UIID.resultExcerpt)
        let labels = excerpts.allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(labels.count, expected.count,
                       "Expected \(expected.count) scoped search result(s), found \(labels).",
                       file: file, line: line)
        XCTAssertEqual(Set(labels), Set(expected),
                       "Scoped search results should contain only matching sources.",
                       file: file, line: line)
    }

    @MainActor
    private func openSettings(from tab: AppTab, language: String, in app: XCUIApplication,
                              file: StaticString = #filePath, line: UInt = #line) {
        let trigger = app.buttons[UIID.settingsOpen]
        XCTAssertTrue(trigger.waitForExistence(timeout: 6),
                      "Settings button \(UIID.settingsOpen) should exist on \(tab.title(language: language)) tab.",
                      file: file, line: line)
        trigger.tap()
        XCTAssertTrue(app.buttons[UIID.settingsDone].waitForExistence(timeout: 6),
                      "Shared settings sheet should open with \(UIID.settingsDone).",
                      file: file, line: line)
    }

    @MainActor
    private func closeSettings(in app: XCUIApplication,
                               file: StaticString = #filePath, line: UInt = #line) {
        let done = app.buttons[UIID.settingsDone]
        XCTAssertTrue(done.waitForExistence(timeout: 5), file: file, line: line)
        done.tap()
        let dismissed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"),
            object: done
        )
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 5), .completed,
                       "Settings sheet should dismiss.", file: file, line: line)
    }

    @MainActor
    private func isSwitchOn(_ toggle: XCUIElement) -> Bool {
        if let string = toggle.value as? String {
            let normalized = string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return normalized == "1" || normalized == "on" || normalized == "true"
        }
        if let number = toggle.value as? NSNumber {
            return number.boolValue
        }
        return false
    }

    @MainActor
    private func waitForSwitch(_ toggle: XCUIElement, expected: Bool, timeout: TimeInterval) -> Bool {
        let expectedString = expected ? "1" : "0"
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", expectedString),
            object: toggle
        )
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed || isSwitchOn(toggle) == expected
    }

    @MainActor
    private func setSwitch(_ toggle: XCUIElement, to expected: Bool,
                           file: StaticString = #filePath, line: UInt = #line) {
        if isSwitchOn(toggle) == expected { return }
        toggle.tap()
        if waitForSwitch(toggle, expected: expected, timeout: 2) { return }
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        XCTAssertTrue(waitForSwitch(toggle, expected: expected, timeout: 4),
                      "Switch \(toggle.identifier) should become \(expected).",
                      file: file, line: line)
    }

    @MainActor
    private func restoreLargerReadingText(to initialValue: Bool, in app: XCUIApplication) {
        if app.state != .runningForeground {
            app.launch()
        }
        let toggle = app.switches[UIID.settingsLargeText].firstMatch
        if !toggle.waitForExistence(timeout: 1) {
            let closeFilter = app.buttons["sheet.close"]
            if closeFilter.exists && closeFilter.isHittable { closeFilter.tap() }
            let prepTab = app.tabBars.buttons[AppTab.preparation.title(language: "en")]
            if prepTab.waitForExistence(timeout: 4) { prepTab.tap() }
            let settingsButton = app.buttons[UIID.settingsOpen]
            if settingsButton.waitForExistence(timeout: 4) { settingsButton.tap() }
        }
        if toggle.waitForExistence(timeout: 4) {
            if isSwitchOn(toggle) != initialValue {
                toggle.tap()
                if !waitForSwitch(toggle, expected: initialValue, timeout: 2) {
                    toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
                    _ = waitForSwitch(toggle, expected: initialValue, timeout: 4)
                }
            }
            let done = app.buttons[UIID.settingsDone]
            if done.exists && done.isHittable { done.tap() }
        }
    }

    @MainActor
    private func feedContainer(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)[UIID.feedScroll].firstMatch
    }

    @MainActor
    private func feedRows(in app: XCUIApplication) -> XCUIElementQuery {
        app.buttons
            .matching(NSPredicate(format: "identifier BEGINSWITH %@", UIID.feedRowPrefix))
    }

    @MainActor
    private func distinctFeedRowCount(in app: XCUIApplication) -> Int {
        Set(feedRows(in: app).allElementsBoundByIndex.map(\.identifier)).count
    }

    @MainActor
    private func feedRow(containing text: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS[c] %@", UIID.feedRowPrefix, text)
        ).firstMatch
    }

    @MainActor
    private func openFeedRowOriginal(_ row: XCUIElement, language: String, in app: XCUIApplication,
                                     file: StaticString = #filePath, line: UInt = #line) {
        bringOnscreen(row, in: app, file: file, line: line)
        row.tap()
    }

    @MainActor
    private func openPreparationOriginal(language: String, in app: XCUIApplication,
                                         file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons[UIID.preparationOriginal]
        XCTAssertTrue(button.waitForExistence(timeout: 6),
                      "Preparation item should expose \(UIID.preparationOriginal) to open the linked original.",
                      file: file, line: line)
        bringOnscreen(button, in: app, file: file, line: line)
        button.tap()
    }

    @MainActor
    private func selectablePlanMaterial(prefix: String, containing text: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS[c] %@", prefix, text)
        ).firstMatch
    }

    @MainActor
    private func persistedPlanRow(containing title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS[c] %@", UIID.prepPlanRowPrefix, title)
        ).firstMatch
    }

    @MainActor
    private func openPersistedPlanDetail(titled title: String, in app: XCUIApplication,
                                         file: StaticString = #filePath, line: UInt = #line) {
        let detailTitle = app.staticTexts[UIID.prepDetailTitle]
        if detailTitle.waitForExistence(timeout: 8) {
            XCTAssertEqual(detailTitle.label, title, file: file, line: line)
            return
        }
        let row = persistedPlanRow(containing: title, in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 8),
                      "Created plan '\(title)' should appear in Preparation list.", file: file, line: line)
        bringOnscreen(row, in: app, file: file, line: line)
        row.tap()
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 6), file: file, line: line)
        XCTAssertEqual(detailTitle.label, title, file: file, line: line)
    }

    @MainActor
    private func assertPlanEvidenceOpensOriginals(_ expectedOriginals: [String], in app: XCUIApplication,
                                                  file: StaticString = #filePath, line: UInt = #line) {
        let evidenceButtons = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", UIID.prepEvidencePrefix)
        )
        XCTAssertTrue(evidenceButtons.firstMatch.waitForExistence(timeout: 6),
                      "Plan detail should show \(UIID.prepEvidencePrefix)* buttons to open linked originals.",
                      file: file, line: line)
        let count = evidenceButtons.count
        XCTAssertEqual(count, expectedOriginals.count,
                       "Expected \(expectedOriginals.count) linked original buttons in plan detail.",
                       file: file, line: line)

        var openedTexts: Set<String> = []
        let original = app.staticTexts[UIID.originalText]
        for index in 0..<count {
            let button = evidenceButtons.element(boundBy: index)
            XCTAssertTrue(button.waitForExistence(timeout: 5), file: file, line: line)
            bringOnscreen(button, in: app, file: file, line: line)
            button.tap()
            XCTAssertTrue(original.waitForExistence(timeout: 6),
                          "Tapping plan evidence should open OriginalView.", file: file, line: line)
            openedTexts.insert(original.label)
            app.buttons[UIID.originalDone].tap()
            XCTAssertTrue(app.staticTexts[UIID.prepDetailTitle].waitForExistence(timeout: 5),
                          file: file, line: line)
        }
        XCTAssertEqual(openedTexts, Set(expectedOriginals),
                       "Plan evidence buttons should open each linked original verbatim.",
                       file: file, line: line)
    }

    @MainActor
    private func assertNoSyntheticCamera(in app: XCUIApplication,
                                         file: StaticString = #filePath, line: UInt = #line) {
        for forbidden in [
            UIID.simulatedPhotoBadge, UIID.simulatedPhotoShutter,
            UIID.simulatedVideoBadge, UIID.simulatedVideoRecordToggle,
        ] {
            XCTAssertFalse(app.descendants(matching: .any)[forbidden].exists,
                           "Production app must never show synthetic camera control '\(forbidden)'.",
                           file: file, line: line)
        }
    }

    @MainActor
    private func waitForCameraRecoveryFallback(in app: XCUIApplication,
                                               file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let title = app.staticTexts[UIID.mediaRecoveryTitle]
        XCTAssertTrue(title.waitForExistence(timeout: 6),
                      "Camera unavailable/denied must present CaptureMediaRecoverySheet.",
                      file: file, line: line)
        XCTAssertTrue(
            ["Camera is unavailable", "Camera access is off", "Camera access is restricted"].contains(title.label),
            "Unexpected camera recovery title '\(title.label)'.",
            file: file, line: line
        )
        XCTAssertTrue(app.staticTexts[UIID.mediaRecoveryMessage].waitForExistence(timeout: 4),
                      "Camera recovery sheet should explain why capture is unavailable.",
                      file: file, line: line)
        let fallback = app.buttons[UIID.mediaRecoveryChooseLibrary]
        XCTAssertTrue(fallback.waitForExistence(timeout: 4),
                      "Camera recovery sheet should offer an explicit library fallback button.",
                      file: file, line: line)
        return fallback
    }

    @MainActor
    private func dismissCameraRecovery(in app: XCUIApplication,
                                       file: StaticString = #filePath, line: UInt = #line) {
        let cancel = app.buttons[UIID.mediaRecoveryCancel]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5),
                      "Camera recovery sheet must have a cancel control.",
                      file: file, line: line)
        bringOnscreen(cancel, in: app, file: file, line: line)
        cancel.tap()
    }

    @MainActor
    private func elementContainsText(_ element: XCUIElement, _ expected: String) -> Bool {
        if element.label.localizedCaseInsensitiveContains(expected) { return true }
        return element.staticTexts
            .matching(NSPredicate(format: "label CONTAINS[c] %@", expected))
            .firstMatch.exists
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
    private func bringOnscreen(_ element: XCUIElement, in app: XCUIApplication,
                               file: StaticString = #filePath, line: UInt = #line) {
        if element.isHittable { return }
        let likelyAboveViewport = element.exists && !element.frame.isEmpty
            && element.frame.maxY < app.frame.minY + 120
        if likelyAboveViewport {
            for _ in 0..<4 {
                if element.isHittable { return }
                app.swipeDown(velocity: .slow)
            }
        }
        for _ in 0..<4 {
            if element.isHittable { return }
            app.swipeUp(velocity: .slow)
        }
        for _ in 0..<4 {
            if element.isHittable { return }
            app.swipeDown(velocity: .slow)
        }
        XCTAssertTrue(element.isHittable, "Control should be reachable by scrolling.", file: file, line: line)
    }
}
