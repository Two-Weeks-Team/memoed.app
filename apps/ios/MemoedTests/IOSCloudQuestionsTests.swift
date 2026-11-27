import CryptoKit
import FirebaseAILogic
import Foundation
import MemoedFirebase
import MemoedStore
import os
import Testing
import UIKit
@testable import Memoed

/// The iOS question route against a synthetic server double that implements
/// docs/execution/v5.5/ios-question-authority-contract.md: device proofs, grant, scope,
/// lease, permits, claims and signed receipts, each signature checked with CryptoKit.
/// Synthetic data only; no Firebase, network or model.
@Suite("iOS cloud question route (synthetic authority)")
struct IOSCloudQuestionsTests {
    @Test @MainActor func observedRevocationDuringNormalSaveCannotBeUndoneByReenabling() async throws {
        for initialChoice in [true as Bool?, nil] {
            let harness = try Harness(consent: false)
            let choice = OSAllocatedUnfairLock(initialState: initialChoice)
            let model = harness.memoryModel(choice: choice)
            await model.load()
            var checkpoints = 0
            model.mediaSaveCheckpointForTesting = {
                await Task.yield()
                if initialChoice == nil {
                    await model.chooseAutomaticMediaAnalysis(false) // An explicit first refusal.
                } else {
                    choice.withLock { $0 = false }
                    await model.automaticMediaPreferencesChanged() // Real Settings OFF observation.
                }
                choice.withLock { $0 = true }
                await model.automaticMediaPreferencesChanged() // ON cannot erase the refusal.
                checkpoints += 1
            }
            let raw = Self.wave()
            await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
            model.mediaSaveCheckpointForTesting = nil
            let record = try #require(model.entries.first)
            #expect(checkpoints == 1)
            #expect(choice.withLock { $0 } == true)
            #expect(model.automaticMediaStates[record.id]?.phase == .declined)
            #expect(record.extractedBody == nil)
            #expect(await harness.model.payloads.isEmpty)
            #expect(await harness.server.count("capture_scope_ready") == 0)
            #expect(try await model.readLibraryOriginal(record) == raw)
        }
    }

    @Test @MainActor func offAtNormalSaveCannotBecomeEligibleAcrossPostSaveAwait() async throws {
        for ownRecording in [true, false] {
            let harness = try Harness(consent: false)
            let choice = OSAllocatedUnfairLock(initialState: false as Bool?)
            let seed = try harness.services()
            let staging = try await seed.recordingStaging()
            let raw: Data
            if ownRecording {
                raw = Self.wave()
                try raw.write(to: staging.directory.appendingPathComponent(UUID().uuidString + ".wav"))
            } else {
                raw = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).pngData { context in
                    UIColor.white.setFill(); context.fill(CGRect(x: 0, y: 0, width: 4, height: 3))
                }
            }
            try await seed.close()
            let model = harness.memoryModel(choice: choice)
            await model.load()
            var checkpointReached = false
            model.mediaSaveCheckpointForTesting = {
                await Task.yield() // Resume at the real normal-save post-commit await.
                checkpointReached = true
                choice.withLock { $0 = true } // Settings ON after an OFF-period save.
            }
            if ownRecording { await model.savePendingAudio() }
            else { await model.savePickedMedia(.init(bytes: raw, kind: .photo), generation: staging.generation) }
            let record = try #require(model.entries.first)
            #expect(checkpointReached)
            #expect(model.automaticMediaStates[record.id]?.phase == .declined)
            #expect(record.extractedBody == nil)
            #expect(await harness.model.payloads.isEmpty)
            #expect(await harness.server.count("capture_scope_ready") == 0)
            #expect(try await model.readLibraryOriginal(record) == raw)
        }
    }

    @Test @MainActor func openLibraryOriginalPreparationUsesCurrentAttachmentButSearchDoesNotUpgrade() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: nil as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        await harness.model.setMediaText("Synthetic current original code 4829.")
        await model.savePickedMedia(.init(bytes: Self.wave(), kind: .audio), generation: try await model.selectedMediaGeneration())
        let saved = try #require(model.entries.first)
        await model.open(saved)
        let opened = try #require(model.opened)
        await model.chooseAutomaticMediaAnalysis(true)
        let current = try #require(model.entries.first)
        #expect(current.mediaVersionKey != saved.mediaVersionKey)
        // Extraction classifies an imported source; that derived purpose is not original identity.
        #expect(saved.purpose == .record)
        #expect(current.purpose == .reference)
        let refreshed = model.currentOriginal(opened)
        if case let .media(record) = refreshed.content {
            #expect(record.mediaVersionKey == current.mediaVersionKey)
            #expect(record.extractedBody == "Synthetic current original code 4829.")
            let originalBytes = try? await model.readLibraryOriginal(record)
            #expect(originalBytes == Self.wave())
        } else { Issue.record("Expected the same library media original") }
        #expect(await model.prepareSource(try #require(refreshed.source)))
        #expect(model.preparation.contains { $0.sourceID == saved.id && $0.excerpt.contains("4829") })

        model.query = "4829"
        await model.search()
        let evidence = try #require(model.lookup?.cards.first)
        await model.open(evidence)
        let searchOriginal = try #require(model.opened)
        await model.edit(evidence)
        await model.save("Synthetic corrected current code 9231.", editor: try #require(model.editor))
        let stale = model.currentOriginal(searchOriginal)
        #expect(stale.audioStartAtMs == searchOriginal.audioStartAtMs)
        if case let .media(record) = stale.content {
            #expect(record.mediaVersionKey == current.mediaVersionKey)
        } else { Issue.record("Search original must preserve its verified media version") }
        #expect(!(await model.prepareSource(try #require(stale.source))))
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
    }

    @Test @MainActor func firstColdActiveReleasesOnlyNeverStartedHeldMediaOnce() async throws {
        for activeBeforeLoad in [false, true] {
        let harness = try Harness(consent: false)
        let seed = try harness.services()
        let held = try await seed.saveMedia(Self.wave(), kind: .audio)
        try await seed.enrollAutomaticMedia(held)
        #expect(try await seed.beginAutomaticMedia(held) != nil)
        try await seed.finishAutomaticMedia(held, phase: .failed) // No pointer: never started.
        let failed = try await seed.saveMedia(Self.wave(), kind: .audio)
        try await seed.enrollAutomaticMedia(failed)
        let failedRecord = try #require(try await seed.beginAutomaticMedia(failed))
        await harness.model.failMeasurementOnce()
        #expect(!(try await seed.analyzeMedia(failedRecord, locale: .en, automatic: true, consent: { true })).attached)
        try await seed.finishAutomaticMedia(failed, phase: .failed) // A real prior run pointer.
        try await seed.close()

        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let model = harness.memoryModel(choice: choice)
        if activeBeforeLoad {
            model.automaticMediaSceneChanged(true)
            await model.automaticMediaPreferencesChanged() // Event must survive asynchronous Store load.
        }
        await model.load()
        if !activeBeforeLoad {
            #expect(model.automaticMediaStates[held]?.phase == .held)
            model.automaticMediaSceneChanged(true) // First verified active, no preceding inactive event.
            await model.automaticMediaPreferencesChanged()
        }
        #expect(model.automaticMediaStates[held]?.phase == .completed)
        #expect(model.automaticMediaStates[failed]?.phase == .failed)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        #expect(await harness.server.count("capture_scope_ready") == 2)
        model.automaticMediaSceneChanged(true)
        await model.automaticMediaPreferencesChanged()
        await model.automaticMediaPreferencesChanged()
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        #expect(await harness.server.count("capture_scope_ready") == 2)
        }
    }

    @Test func validAutomaticMediaDocumentOverOneMiBReopensWithItsMarkers() async throws {
        let harness = try Harness()
        let seed = try harness.services()
        let id = try await seed.saveMedia(Self.wave(), kind: .audio)
        try await seed.enrollAutomaticMedia(id, eligible: false)
        let staging = try await seed.recordingStaging()
        let path = staging.directory.appendingPathComponent("AutomaticMediaAnalysis.json")
        var document = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [String: Any])
        var markers = try #require(document["sources"] as? [String: Any])
        let phases = ["declined", "completed", "failed", "interrupted"]
        for index in 0..<12_000 {
            let historicalID = UUID().uuidString
            markers[historicalID] = ["sourceVersion": historicalID + ":\(staging.generation):1:1:1", "phase": phases[index % phases.count]]
        }
        document["sources"] = markers
        let bytes = try JSONSerialization.data(withJSONObject: document, options: .sortedKeys)
        #expect(bytes.count > 1_048_576)
        try bytes.write(to: path, options: .atomic)
        try await seed.close()
        let reopened = try harness.services()
        let restored = try await reopened.automaticMediaStates()
        #expect(restored.count == 12_001)
        #expect(restored[id]?.phase == .declined)
        for phase in phases { #expect(restored.values.contains { $0.phase.rawValue == phase }) }
        #expect(await harness.model.payloads.isEmpty)
        try await reopened.close()
    }

    @Test @MainActor func newlySavedMediaAutomaticallyAttachesAfterItsOwnScopeConsent() async throws {
        let preference = OSAllocatedUnfairLock(initialState: true as Bool?)
        let harness = try Harness(consent: false)
        let seed = try harness.services()
        let old = try await seed.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        try await seed.close()
        await harness.model.setMediaText("Synthetic automatic parking code 4829.")
        let model = MemoryModel(questionRoute: { identity in
            await harness.server.register(spki: harness.signer.spki, session: Harness.session)
            return try await IOSCloudQuestions.route(
                for: identity, registration: harness.registration, signer: harness.signer, sdk: harness.model.port(),
                credentials: { .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check") },
                send: harness.server.send, consent: { false }, originalsConsent: { false })
        }, localQuestionRoute: nil, storeRoot: harness.root,
           automaticMediaConsent: { preference.withLock { $0 } },
           setAutomaticMediaConsent: { value in preference.withLock { $0 = value } })
        await model.load()
        let raw = Self.wave(payloadSize: 64_000)
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let saved = try #require(model.entries.first { $0.id != old })
        #expect(saved.extractedBody == "Synthetic automatic parking code 4829.")
        #expect(try await model.readLibraryOriginal(saved) == raw)
        #expect(model.entries.first { $0.id == old }?.extractedBody == nil)
        #expect(await harness.server.count("capture_scope_ready") == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
    }

    @Test @MainActor func automaticMediaFirstChoiceAppliesOnlyToNewEnrolledSources() async throws {
        let harness = try Harness(consent: true)
        let choice = OSAllocatedUnfairLock(initialState: nil as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let saved = try #require(model.entries.first)
        #expect(model.confirmAutomaticMediaAnalysis)
        #expect(model.automaticMediaStates[saved.id]?.phase == .pending)
        #expect(await harness.model.payloads.isEmpty)
        #expect(try await model.readLibraryOriginal(saved) == raw)
        await harness.model.setMediaText("Synthetic automatic code 4829.")
        await model.chooseAutomaticMediaAnalysis(true)
        #expect(model.entries.first?.extractedBody == "Synthetic automatic code 4829.")
        #expect(model.automaticMediaStates[saved.id]?.phase == .completed)
        await model.processAutomaticMedia()
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).pngData { context in
            UIColor.white.setFill(); context.fill(CGRect(x: 0, y: 0, width: 4, height: 3))
        }
        await model.savePickedMedia(.init(bytes: photo, kind: .photo), generation: try await model.selectedMediaGeneration())
        #expect(!model.confirmAutomaticMediaAnalysis)
        let attachedPhoto = try #require(model.entries.first { $0.kind == .photo })
        #expect(attachedPhoto.extractedBody == "Synthetic automatic code 4829.")
        #expect(try await model.readLibraryOriginal(attachedPhoto) == photo)
        #expect(await harness.server.count("capture_scope_ready") == 2)
    }

    @Test func automaticMediaDoesNotRestartAnExistingFailedOrCompletedRun() async throws {
        for failed in [false, true] {
            let harness = try Harness()
            let app = try harness.services()
            let raw = Self.wave()
            let captureID = UUID()
            let id = try await app.saveMedia(raw, kind: .audio, ownRecording: true, captureID: captureID)
            let record = try #require(try await app.library().entries.first)
            await harness.model.setMediaText("Synthetic media code 4829.")
            if failed { await harness.model.failMeasurementOnce() }
            let existing = try await app.analyzeMedia(record, locale: .en, consent: { true })
            #expect(existing.attached == !failed)
            try await app.enrollAutomaticMedia(id)
            #expect(try await app.beginAutomaticMedia(id) == nil)
            #expect(try await app.saveMedia(raw, kind: .audio, ownRecording: true, captureID: captureID) == id)
            try await app.enrollAutomaticMedia(id)
            #expect(try await app.beginAutomaticMedia(id) == nil)
            #expect(await harness.server.count("capture_scope_ready") == 1)
            let current = try #require(try await app.library().entries.first { $0.id == id })
            #expect(try await app.original(current) == raw)
            try await app.close()
            let reopened = try harness.services()
            #expect(try await reopened.beginAutomaticMedia(id) == nil)
            #expect(await harness.server.count("capture_scope_ready") == 1)
            try await reopened.close()
        }
    }

    @Test func automaticMediaInterruptedBeforeProcessLossNeverBecomesANewRun() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let raw = Self.wave()
        let id = try await app.saveMedia(raw, kind: .audio)
        try await app.enrollAutomaticMedia(id)
        #expect(try await app.beginAutomaticMedia(id) != nil)
        try await app.close()
        let reopened = try harness.services()
        #expect(try await reopened.automaticMediaStates()[id]?.phase == .interrupted)
        #expect(try await reopened.beginAutomaticMedia(id) == nil)
        let record = try #require(try await reopened.library().entries.first)
        #expect(try await reopened.original(record) == raw)
        #expect(await harness.model.payloads.isEmpty)
        try await reopened.close()
    }

    @Test @MainActor func automaticMediaWithdrawalBetweenMeasurementAndGenerationCannotUploadAgain() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        await harness.model.setWithdrawConsentAfterFirstMeasure { choice.withLock { $0 = false } }
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let record = try #require(model.entries.first)
        #expect(await harness.model.payloads.filter { $0.kind == "measure" }.count == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.isEmpty)
        #expect(record.extractedBody == nil)
        #expect(try await model.readLibraryOriginal(record) == raw)
        #expect(model.automaticMediaStates[record.id]?.phase == .failed)
        await model.chooseAutomaticMediaAnalysis(true)
        #expect(await harness.model.payloads.filter { $0.kind == "measure" }.count == 1)
        #expect(await harness.server.count("capture_scope_ready") == 1)
    }

    @Test @MainActor func backgroundSaveWaitsWithoutStartingOrLosingItsOriginal() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        model.automaticMediaSceneChanged(false)
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let record = try #require(model.entries.first)
        #expect(record.extractedBody == nil)
        #expect(model.automaticMediaStates[record.id]?.phase == .pending)
        #expect(await harness.model.payloads.isEmpty)
        #expect(try await model.readLibraryOriginal(record) == raw)
        model.automaticMediaSceneChanged(true)
        await model.processAutomaticMedia()
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
    }

    @Test @MainActor func automaticMediaPreservesAnActualCompletedQuestionAndItsEvidence() async throws {
        let harness = try Harness(consent: false)
        let seed = try harness.services()
        let note = try await seed.saveNote("Synthetic lighthouse beach code 4829.", purpose: .record)
        try await seed.close()
        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let model = harness.memoryModel(choice: choice, localText: true)
        await model.load()
        model.query = "4829"
        await model.submitTextQuestion()
        let answer = try #require(model.questionAnswer)
        let evidence = model.questionEvidence.map(\.sourceID)
        #expect(answer.contains("4829"))
        #expect(evidence == [note])
        await harness.model.setMediaText("Synthetic new automatic parking.")
        await model.savePickedMedia(.init(bytes: Self.wave(), kind: .audio),
                                   generation: try await model.selectedMediaGeneration())
        #expect(model.entries.contains { $0.extractedBody == "Synthetic new automatic parking." })
        #expect(model.questionAnswer == answer)
        #expect(model.questionEvidence.map(\.sourceID) == evidence)
    }

    @Test @MainActor func declinedAndOffPeriodMediaNeverUploadWhenSettingsTurnsOn() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: nil as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        #expect(model.confirmAutomaticMediaAnalysis)
        await model.chooseAutomaticMediaAnalysis(false) // Decline current A.
        for _ in 0..<2 { // B and C saved while automatic analysis is explicitly OFF.
            await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        }
        let denied = Set(model.entries.map(\.id))
        #expect(denied.count == 3)
        #expect(await harness.model.payloads.isEmpty)
        // The actual Settings notification boundary, not the first-use Allow callback.
        choice.withLock { $0 = true }
        await model.automaticMediaPreferencesChanged()
        #expect(await harness.model.payloads.isEmpty)
        #expect(model.entries.filter { denied.contains($0.id) }.allSatisfy { $0.extractedBody == nil })
        await harness.model.setMediaText("Synthetic newly permitted D.")
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let fresh = try #require(model.entries.first { !denied.contains($0.id) })
        #expect(fresh.extractedBody == "Synthetic newly permitted D.")
        #expect(model.entries.filter { denied.contains($0.id) }.allSatisfy { $0.extractedBody == nil })
        #expect(await harness.server.count("capture_scope_ready") == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        for record in model.entries { #expect(try await model.readLibraryOriginal(record) == raw) }
    }

    @Test func automaticCaptureAtomicallyRejectsAPreviousRunBeforeExplicitRetry() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let id = try await app.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        await harness.model.failMeasurementOnce()
        let first = try await app.analyzeMedia(record, locale: .en, consent: { true })
        #expect(!first.attached)
        await #expect(throws: (any Error).self) {
            try await app.analyzeMedia(record, locale: .en, automatic: true, consent: { true })
        }
        #expect(await harness.server.count("capture_scope_ready") == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "measure" }.count == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.isEmpty)
        try await app.close()
    }

    @Test @MainActor func unavailableBeforeAnyRunHoldsUntilAConcreteConditionRecovers() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let routeReady = OSAllocatedUnfairLock(initialState: false)
        let model = harness.memoryModel(choice: choice, routeReady: routeReady)
        await model.load()
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let id = try #require(model.entries.first?.id)
        #expect(model.automaticMediaStates[id]?.phase == .held)
        #expect(await harness.model.payloads.isEmpty)
        await model.processAutomaticMedia()
        await model.automaticMediaPreferencesChanged() // An unchanged preference notification cannot loop.
        #expect(await harness.model.payloads.isEmpty)
        #expect(await harness.server.count("capture_scope_ready") == 0)
        routeReady.withLock { $0 = true }
        model.automaticMediaSceneChanged(false)
        model.automaticMediaSceneChanged(true)
        await model.automaticMediaPreferencesChanged()
        #expect(model.automaticMediaStates[id]?.phase == .completed)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        let record = try #require(model.entries.first { $0.id == id })
        #expect(try await model.readLibraryOriginal(record) == raw)
    }

    @Test @MainActor func settingsOffConsumesPreviouslyPermittedButUnstartedMedia() async throws {
        let harness = try Harness(consent: false)
        let choice = OSAllocatedUnfairLock(initialState: true as Bool?)
        let model = harness.memoryModel(choice: choice)
        await model.load()
        model.connectivityChanged(false)
        let raw = Self.wave()
        await model.savePickedMedia(.init(bytes: raw, kind: .audio), generation: try await model.selectedMediaGeneration())
        let record = try #require(model.entries.first)
        #expect(model.automaticMediaStates[record.id]?.phase == .pending)
        choice.withLock { $0 = false }
        await model.automaticMediaPreferencesChanged()
        #expect(model.automaticMediaStates[record.id]?.phase == .declined)
        choice.withLock { $0 = true }
        await model.automaticMediaPreferencesChanged()
        #expect(model.automaticMediaStates[record.id]?.phase == .declined)
        #expect(await harness.model.payloads.isEmpty)
        #expect(try await model.readLibraryOriginal(record) == raw)
    }

    @Test func matchingOriginalsNeedSeparateCloudPermissionAndCloseTheirBoundRun() async throws {
        for allowed in [false, true] {
            let harness = try Harness()
            let app = try harness.services(allowOriginals: allowed)
            let id = try await app.saveNote("Synthetic gate code 4829.", purpose: .reference)
            let result = try await app.startQuestion(.text("4829"), locale: .en)
            if allowed {
                #expect(result.status == "completed")
                #expect(result.answer?.contains("4829") == true)
                #expect(result.evidence.map(\.sourceID) == [id])
                #expect(result.ledger.observedCloud == 1)
                #expect(await harness.server.count("settle_question") == 1)
                #expect(await harness.server.verifiedReceipts == 2)
            } else {
                #expect(result.answer == nil)
                #expect(result.ledger.observedCloud == 0)
                #expect(await harness.server.operations.isEmpty)
                #expect(harness.credentialCalls.withLock { $0 } == 0)
            }
            try await app.close()
        }
    }

    @Test func selectedRecordingAndPhotoUseCaptureAndKeepRawBytesAndQuestionsSeparate() async throws {
        for kind in [AppServices.Kind.audio, .photo] {
            let harness = try Harness()
            let ready = MemoedAppleLocalAvailability(available: true, supportsLocale: true, reason: "synthetic_ready")
            let app = try harness.services(localAvailability: ready)
            let raw: Data
            if kind == .audio { raw = Self.wave(payloadSize: 320_002) } // two checked PCM chunks
            else {
                raw = await MainActor.run {
                    UIGraphicsImageRenderer(size: CGSize(width: 4, height: 3)).pngData { context in
                        UIColor.white.setFill(); context.fill(CGRect(x: 0, y: 0, width: 4, height: 3))
                    }
                }
            }
            await harness.model.setMediaText("Synthetic start parking code 4829.",
                                             secondChunk: kind == .audio ? "Synthetic art receipt code 9231." : nil)
            let id = try await app.saveMedia(raw, kind: kind, ownRecording: kind == .audio)
            let record = try #require(try await app.library().entries.first { $0.id == id })
            let result = try await app.analyzeMedia(record, locale: .en, consent: { harness.consent.withLock { $0 } })
            #expect(result.status == "completed" && result.attached)
            let cards = try await app.search("4829").cards
            let evidence = try #require(cards.first)
            #expect(cards.count == 1 && evidence.sourceID == id)
            #expect(evidence.matchOrigin == "extraction")
            let current = try await app.evidenceOriginal(evidence)
            #expect(try await app.original(current) == raw)
            #expect(await harness.server.count("capture_scope_ready") == 1)
            #expect(await harness.server.count("question_scope_ready") == 0)
            let generationCount = await harness.model.payloads.filter { $0.kind == "generate" }.count
            #expect(generationCount == (kind == .audio ? 2 : 1))
            #expect(await harness.server.verifiedReceipts == generationCount * 2)
            let question = try await app.startQuestion(.text("4829"), locale: .en)
            #expect(question.answer?.contains("4829") == true)
            #expect(question.evidence.map(\.sourceID) == [id])
            #expect(question.ledger.observedCloud == 0)
            var finalQuery = "4829"
            if kind == .audio {
                let term = try #require(try await app.search("art").cards.first)
                #expect(try await app.mediaOriginalPosition(term) == 10_000)
                let multi = try #require(try await app.search("art 9231").cards.first)
                #expect(try await app.mediaOriginalPosition(multi) == 10_000)
                let secondChunk = try #require(try await app.search("9231").cards.first)
                #expect(try await app.mediaOriginalPosition(secondChunk) == 10_000)
                try await app.correct(secondChunk, body: "Synthetic corrected code 7386.")
                let corrected = try #require(try await app.search("7386").cards.first)
                #expect(try await app.mediaOriginalPosition(corrected) == 0)
                let correctedRecord = try await app.evidenceOriginal(corrected)
                #expect(correctedRecord.extractedBody?.contains("9231") == true)
                #expect(correctedRecord.correctedBody == "Synthetic corrected code 7386.")
                #expect(try await app.original(correctedRecord) == raw)
                finalQuery = "7386"
            }
            await #expect(throws: (any Error).self) {
                try await app.analyzeMedia(record, locale: .en, consent: { harness.consent.withLock { $0 } })
            }
            #expect(await harness.server.count("capture_scope_ready") == 1)
            try await app.close()
            let reopened = try harness.services(localAvailability: ready)
            #expect(try await reopened.search(finalQuery).cards.count == 1)
            try await reopened.close()
        }
    }

    @Test func knownUnusedCaptureFailureAllowsANewExplicitRun() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let raw = Self.wave()
        let id = try await app.saveMedia(raw, kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        await harness.model.setMediaText("Synthetic code 4829.")
        await harness.model.failMeasurementOnce()
        let first = try await app.analyzeMedia(record, locale: .en, consent: { true })
        #expect(!first.attached)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.isEmpty)
        let second = try await app.analyzeMedia(record, locale: .en, consent: { true })
        #expect(second.attached && first.runID != second.runID)
        #expect(await harness.server.count("capture_scope_ready") == 2)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        let current = try #require(try await app.library().entries.first { $0.id == id })
        #expect(try await app.original(current) == raw)
        try await app.close()
    }

    @Test func unknownCaptureDispatchCannotBeRetriedAsAFreshRequest() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let id = try await app.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        await harness.model.failGenerationOnce()
        let first = try await app.analyzeMedia(record, locale: .en, consent: { true })
        #expect(!first.attached)
        await #expect(throws: (any Error).self) {
            try await app.analyzeMedia(record, locale: .en, consent: { true })
        }
        #expect(await harness.server.count("capture_scope_ready") == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        #expect(try await app.library().entries.first { $0.id == id }?.body == nil)
        #expect(try await app.original(record) == Self.wave())
        try await app.close()
    }

    @Test func expiredUndispatchedCaptureClosesLocallyBeforeANewExplicitRun() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let raw = Self.wave()
        let id = try await app.saveMedia(raw, kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        try await app.close()
        let runID = UUID().uuidString
        let media = IOSCaptureInput.manifest(runID: runID, audio: [[
            "id": runID + ":audio:0", "sha256": WireJSON.sha256(raw), "mimeType": "audio/wav",
            "startMs": 0, "endMs": 1000, "serializedBytes": raw.count
        ]], frames: [], durationMs: 1000)
        let scope: [String: Any] = ["digest": "synthetic-expired-capture", "epoch": 1, "sourceRevision": 1,
            "cloudAi": true, "sync": false, "share": false, "serverSequence": 1, "sourceVersions": [], "sources": []]
        let authority = try WireJSON.encode(["ownerId": "device-local", "scopeDigest": "synthetic-expired-capture",
            "epoch": 1, "sourceRevision": 1, "cloudAi": true, "sync": false, "share": false,
            "deleted": false, "observedAtMs": 1000, "leaseGeneration": 1, "serverSequence": 1, "sourceVersions": []])
        let store = try ProtectedStore(root: harness.root, ownerID: "device-local")
        try store.recover(authority: WireJSON.encode(["schemaVersion": 1, "policyVersion": 1,
            "ownerId": "device-local", "confirmed": true, "sequence": 0, "tombstones": []]))
        let generation = try store.generation()
        let journal = try store.workflowJournal(runID: runID, generation: generation, analysisSourceID: id)
        let runtime = MemoedRuntime(core: MemoedNative.process, ports: UnsentCapturePorts(snapshot: authority),
                                    journal: journal, clock: { 1000 })
        _ = try await runtime.start(spec: WireJSON.encode([
            "runId": runID, "requestKey": runID, "ownerId": "device-local", "kind": "capture", "analysisOnly": true,
            "scope": scope, "lease": ["generation": 1, "expiresAtMs": 2000],
            "locale": "en", "nowMs": 1000, "deadlineMs": 2000, "stopAtMs": 2000,
            "inputRef": runID, "media": media, "audioChunks": 1, "includeVision": false, "records": []
        ]), configuration: IOSCloudQuestions.configuration(capture: true))
        try store.close()
        let reopened = try harness.services()
        let result = try await reopened.analyzeMedia(record, locale: .en, consent: { true })
        #expect(result.attached && result.runID != runID)
        #expect(await harness.server.count("capture_scope_ready") == 1)
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        let current = try #require(try await reopened.library().entries.first { $0.id == id })
        #expect(try await reopened.original(current) == raw)
        try await reopened.close()
        let restored = try ProtectedStore(root: harness.root, ownerID: "device-local")
        #expect(try restored.workflowRun(requestKey: runID, generation: generation) == runID)
        try restored.close()
        try await app.close()
    }

    @Test func oneMissingOriginalDoesNotDiscardTheOtherGroundedSource() async throws {
        let harness = try Harness(consent: false)
        let ready = MemoedAppleLocalAvailability(available: true, supportsLocale: true, reason: "synthetic_ready")
        let app = try harness.services(mode: .onDeviceOnly, localAvailability: ready)
        let missing = try await app.saveNote("Synthetic gate code 4829.", purpose: .reference)
        let intact = try await app.saveNote("Synthetic gate code 9231.", purpose: .reference)
        let media = harness.root.appendingPathComponent("Media")
        let files = try FileManager.default.contentsOfDirectory(at: media, includingPropertiesForKeys: nil)
        let ownedFile = try #require(try files.first {
            let envelope = try WireJSON.object(Data(contentsOf: $0))
            return envelope["source"] as? String == missing
        })
        try FileManager.default.removeItem(at: ownedFile)
        let result = try await app.startQuestion(.text("gate"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.evidence.map(\.sourceID) == [intact])
        #expect(result.answer?.contains("9231") == true)
        #expect(result.answer?.contains("4829") != true)
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        try await app.close()
    }

    @Test @MainActor func oneOffAnalysisDoesNotChangeTheGlobalQuestionConsent() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services()
        let id = try await app.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        try await app.close()
        let globalBefore = IOSCloudQuestions.consentGranted
        let model = MemoryModel(questionRoute: { identity in
            await harness.server.register(spki: harness.signer.spki, session: Harness.session)
            return try await IOSCloudQuestions.route(
                for: identity, registration: harness.registration, signer: harness.signer, sdk: harness.model.port(),
                credentials: { .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check") },
                send: harness.server.send, consent: { false }, originalsConsent: { false })
        }, localQuestionRoute: nil, storeRoot: harness.root)
        await model.load()
        #expect(model.ready)
        #expect(await model.analyzeOriginal(record))
        #expect(IOSCloudQuestions.consentGranted == globalBefore)
        #expect(await harness.server.count("capture_scope_ready") == 1)
    }

    @Test func withdrawnCaptureConsentCannotAttachLateModelText() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let id = try await app.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        let withdrew = OSAllocatedUnfairLock(initialState: false)
        await harness.model.setWithdrawConsentAfterFirstMeasure {
            harness.consent.withLock { $0 = false }
            withdrew.withLock { $0 = app.withdrawCloudQuestion() }
        }
        await #expect(throws: (any Error).self) {
            try await app.analyzeMedia(record, locale: .en, consent: { harness.consent.withLock { $0 } })
        }
        #expect(withdrew.withLock { $0 })
        #expect(await harness.model.payloads.contains { $0.kind == "measure" })
        #expect(try await app.library().entries.first { $0.id == id }?.body == nil)
        #expect(try await app.original(record) == Self.wave())
        #expect(try await app.search("parking").cards.isEmpty)
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.claimsAfterRevoke == 0)
        try await app.close()
    }

    @Test func lateCaptureModelReturnAfterWithdrawalLeavesTheOriginalUnanalysed() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let id = try await app.saveMedia(Self.wave(), kind: .audio, ownRecording: true)
        let record = try #require(try await app.library().entries.first { $0.id == id })
        let withdrew = OSAllocatedUnfairLock(initialState: false)
        await harness.model.afterGeneration {
            harness.consent.withLock { $0 = false }
            withdrew.withLock { $0 = app.withdrawCloudQuestion() }
        }
        await #expect(throws: (any Error).self) {
            try await app.analyzeMedia(record, locale: .en, consent: { harness.consent.withLock { $0 } })
        }
        #expect(withdrew.withLock { $0 })
        #expect(await harness.model.payloads.filter { $0.kind == "generate" }.count == 1)
        #expect(try await app.library().entries.first { $0.id == id }?.body == nil)
        #expect(try await app.original(record) == Self.wave())
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.claimsAfterRevoke == 0)
        try await app.close()
    }

    @Test func localQuestionReadsTheVerifiedOriginalAndItsSeparateCorrectionAcrossReopen() async throws {
        let harness = try Harness(consent: false)
        let ready = MemoedAppleLocalAvailability(available: true, supportsLocale: true, reason: "synthetic_ready")
        let app = try harness.services(mode: .onDeviceOnly, localAvailability: ready)
        let id = try await app.saveNote("Synthetic gate code 4829.", purpose: .reference)
        let first = try await app.startQuestion(.text("4829"), locale: .en)
        #expect(first.status == "completed")
        #expect(first.answer?.contains("4829") == true)
        #expect(first.evidence.map(\.sourceID) == [id])
        #expect(first.ledger.observedCloud == 0)
        let evidence = try #require(first.evidence.first)
        try await app.correct(evidence, body: "Synthetic corrected gate code 9231.")
        let second = try await app.startQuestion(.text("9231"), locale: .en)
        #expect(second.answer?.contains("9231") == true)
        #expect(second.answer?.contains("4829") == false)
        #expect(try await app.openOriginalText(try #require(second.evidence.first)) == "Synthetic gate code 4829.")
        try await app.close()
        let reopened = try harness.services(mode: .onDeviceOnly, localAvailability: ready)
        let restored = try await reopened.restoreQuestion()
        #expect(restored?.runID == second.runID)
        #expect(restored?.answer == second.answer)
        #expect(restored?.ledger == second.ledger)
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await reopened.close()
    }

    @Test func textQuestionRunsThroughGrantClaimsAndSignedReceipts() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en)

        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 2 && result.ledger.committed == 2)
        let server = harness.server
        #expect(await server.rejectedProofs == 0)
        #expect(await server.count("question_scope_ready") == 1)
        #expect(await server.count("register_scope") == 1)
        #expect(await server.count("acquire_lease") == 1)
        #expect(await server.count("reserve") == 2)
        #expect(await server.count("claim_measurement") == 2)
        #expect(await server.count("claim_dispatch") == 2)
        #expect(await server.verifiedReceipts == 4)
        #expect(await server.count("settle_question") == 1)
        #expect(await server.explicitOperations == ["question_scope_ready", "register_scope", "acquire_lease"])
        #expect(await harness.model.payloads.map(\.kind) == ["measure", "generate", "measure", "generate"])
        try await app.close()
    }

    @Test func voiceQuestionRegistersItsTranscriptBeforeThePlanStep() async throws {
        let harness = try Harness()
        let app = try harness.services()
        let result = try await app.startQuestion(.voice(Self.wave()), locale: .ko)

        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 3)
        let operations = await harness.server.operations
        let registered = try #require(operations.firstIndex(of: "register_ptt_query"))
        let planReserve = try #require(operations.indices.filter { operations[$0] == "reserve" }.dropFirst().first)
        #expect(registered < planReserve)
        #expect(await harness.server.verifiedReceipts == 6)
        #expect(await harness.server.rejectedProofs == 0)
        try await app.close()
    }

    @Test func deniedConsentSendsNothing() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status == "deferred")
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        #expect(await harness.model.payloads.isEmpty)
        // No Firebase ID token or App Check token was requested.
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    @Test func unavailableNativeLocalUsesTheConsentedNativeCloudMode() async throws {
        let harness = try Harness()
        let app = try harness.services(localAvailability: .init(available: false, supportsLocale: true, reason: "modelNotReady"),
                                       nativeCloudText: true)
        let result = try await app.startQuestion(.text("Synthetic native cloud lighthouse"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.ledger.logicalCalls == 2 && result.ledger.observedCloud == 2)
        #expect(await harness.model.nativeModes == Array(repeating: "only_in_cloud", count: 4))
        #expect(await harness.server.count("claim_measurement") == 2)
        #expect(await harness.server.count("claim_dispatch") == 2)
        try await app.close()
    }

    @Test func explicitCloudTextUsesCloudWithAReadyAppleModelAndReopensItsOriginal() async throws {
        let harness = try Harness()
        let app = try harness.services(mode: .cloudTextOnly,
            localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
            nativeCloudText: true, allowOriginals: true)
        let id = try await app.saveNote("Synthetic gate code 4829.", purpose: .reference)
        let result = try await app.startQuestion(.text("4829"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud > 0)
        #expect(await harness.model.nativeModes.allSatisfy { $0 == "only_in_cloud" })
        #expect(await harness.server.count("claim_dispatch") > 0)
        #expect(result.evidence.map(\.sourceID) == [id])
        #expect(result.answer?.contains("4829") == true)
        let original = try await app.evidenceOriginal(try #require(result.evidence.first))
        #expect(original.body == "Synthetic gate code 4829.")
        let payloadsBeforeRestore = await harness.model.payloads.count
        let claimsBeforeRestore = await harness.server.count("claim_dispatch")
        try await app.close()
        // A saved cloud answer keeps its route even when the next question is local-only.
        let reopened = try harness.services(mode: .onDeviceOnly,
            localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
            nativeCloudText: true, allowOriginals: true)
        let restored = try await reopened.restoreQuestion()
        #expect(restored?.status == "completed")
        #expect(restored?.runID == result.runID)
        #expect(restored?.answer == result.answer)
        #expect(restored?.ledger == result.ledger)
        #expect(restored?.evidence.map(\.sourceID) == [id])
        #expect(await harness.model.payloads.count == payloadsBeforeRestore)
        #expect(await harness.server.count("claim_dispatch") == claimsBeforeRestore)
        #expect(await harness.server.count("completed_question_snapshot") > 0)
        #expect(await harness.server.count("question_scope_ready") == 1)
        #expect(await harness.server.count("register_scope") == 1)
        #expect(await harness.server.count("acquire_lease") == 1)
        if let evidence = restored?.evidence.first {
            let reopenedOriginal = try await reopened.evidenceOriginal(evidence)
            #expect(reopenedOriginal.body == "Synthetic gate code 4829.")
        }
        await harness.server.denyCompletedSnapshots(true)
        let unavailable = try await reopened.restoreQuestion()
        #expect(unavailable?.status == "invalidated")
        #expect(unavailable?.answer == nil)
        await harness.server.denyCompletedSnapshots(false)
        let revalidated = try await reopened.restoreQuestion()
        #expect(revalidated?.status == "completed")
        #expect(revalidated?.runID == result.runID)
        #expect(revalidated?.answer == result.answer)
        #expect(revalidated?.ledger == result.ledger)
        #expect(revalidated?.evidence.map(\.sourceID) == [id])
        if let evidence = revalidated?.evidence.first {
            #expect(try await reopened.evidenceOriginal(evidence).body == "Synthetic gate code 4829.")
        }
        #expect(await harness.model.payloads.count == payloadsBeforeRestore)
        #expect(await harness.server.count("claim_dispatch") == claimsBeforeRestore)
        #expect(await harness.server.count("question_scope_ready") == 1)
        #expect(await harness.server.count("register_scope") == 1)
        #expect(await harness.server.count("acquire_lease") == 1)
        // Withdrawn consent closes restore before another token or server request.
        harness.consent.withLock { $0 = false }
        let commandsBeforeWithdrawal = await harness.server.operations.count
        let credentialsBeforeWithdrawal = harness.credentialCalls.withLock { $0 }
        let withdrawn = try await reopened.restoreQuestion()
        #expect(withdrawn?.answer == nil)
        #expect(await harness.server.operations.count == commandsBeforeWithdrawal)
        #expect(harness.credentialCalls.withLock { $0 } == credentialsBeforeWithdrawal)
        #expect(await harness.model.payloads.count == payloadsBeforeRestore)
        try await reopened.close()
    }

    @Test func unavailableCloudRouteDoesNotDisableReadyLocalText() async throws {
        let harness = try Harness()
        let app = try AppServices(root: harness.root, questionRoute: nil, localQuestionRoute: { identity in
            try IOSLocalQuestions.route(for: identity,
                availability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
                sdk: harness.model.nativePort())
        }, questionMode: { .cloudTextOnly })
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    @Test func videoNaturalQuestionsFindVerifiedSourcesWithoutChangingLiteralSearch() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services(mode: .onDeviceOnly,
            localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"))
        let beach = try await app.saveNote("I visited Caramel River State Beach on August 17. Prepare for parking this weekend.")
        let gate = try await app.saveNote("Host arrival note: gate code #4829*. The keypad is on the left post.", purpose: .reference)
        let vet = try await app.saveNote("Milo October 14 vet receipt: 12.5 mg twice daily. This is a past receipt.")
        let cases = [
            ("Which beach did I actually visit, and what should I prepare for Carmel this weekend?", beach, "Caramel"),
            ("Airbnb gate code?", gate, "4829"),
            ("What does Milo's October vet receipt say?", vet, "12.5"),
        ]
        for (question, source, originalText) in cases {
            #expect(try await app.search(question).cards.isEmpty)
            let result = try await app.startQuestion(.text(question), locale: .en)
            #expect(result.status == "completed")
            #expect(result.evidence.contains { $0.sourceID == source })
            #expect(result.evidence.count <= 8)
            #expect(Set(result.evidence.map(\.sourceID)).count == result.evidence.count)
            #expect(result.answer?.contains(originalText) == true)
            if let evidence = result.evidence.first(where: { $0.sourceID == source }) {
                let original = try await app.evidenceOriginal(evidence)
                #expect(original.body?.contains(originalText) == true)
            }
            #expect(result.ledger.observedCloud == 0)
            let calls = await harness.model.payloads.count
            let restored = try await app.restoreQuestion()
            #expect(restored?.runID == result.runID)
            #expect(restored?.answer == result.answer)
            #expect(restored?.evidence.contains { $0.sourceID == source } == true)
            #expect(await harness.model.payloads.count == calls)
        }
        #expect(await harness.server.operations.isEmpty)
        try await app.close()
    }

    @Test func explicitCloudTextWithoutQuestionConsentDoesNotFallBackToAppleLocal() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services(mode: .cloudTextOnly,
            localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
            nativeCloudText: true)
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)
        #expect(result.status == "deferred")
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.model.payloads.isEmpty)
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    @Test func explicitCloudTextCannotSendMatchingOriginalsWithoutTheirSeparateConsent() async throws {
        let harness = try Harness()
        let app = try harness.services(mode: .cloudTextOnly,
            localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
            nativeCloudText: true, allowOriginals: false)
        _ = try await app.saveNote("Synthetic gate code 4829.", purpose: .reference)
        let result = try await app.startQuestion(.text("4829"), locale: .en)
        #expect(result.status == "deferred")
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.model.payloads.isEmpty)
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    @Test func defaultQuestionStillPrefersAppleLocalWhenCloudIsConsented() async throws {
        let harness = try Harness()
        let app = try harness.services(localAvailability:
            .init(available: true, supportsLocale: true, reason: "synthetic_ready"), nativeCloudText: true)
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.model.nativeModes.allSatisfy { $0 == "only_on_device" })
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    /// C2: only the harness G1 launch (`MEMOED_ROUTE_PROBE=1`) exchanges App Check and signs in.
    /// Every other launch, consent on or off, makes no Firebase request.
    @Test func launchWithoutTheOperatorProbeMakesNoFirebaseRequest() {
        let probes = OSAllocatedUnfairLock(initialState: 0)
        let probe: @Sendable ([String: Any], IOSRegistration?) -> Void = { _, _ in probes.withLock { $0 += 1 } }
        RouteStatus.write(firebase: "configured", environment: [:], probe: probe)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_PROBE": "0"], probe: probe)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_RUN": "ios-cloud-1"], probe: probe)
        #expect(probes.withLock { $0 } == 0)
        RouteStatus.write(firebase: "missing", environment: ["MEMOED_ROUTE_PROBE": "1"], probe: probe)
        #expect(probes.withLock { $0 } == 0)
        RouteStatus.write(firebase: "configured", environment: ["MEMOED_ROUTE_PROBE": "1"], probe: probe)
        #expect(probes.withLock { $0 } == 1)
    }

    /// D-18: the in-app withdrawal turns the run into a withdrawn run: one server revoke, no
    /// claim or SDK call after it, and the answer is never returned.
    @Test func inAppWithdrawalRevokesOnceStopsTheSDKAndHidesTheAnswer() async throws {
        let harness = try Harness()
        let app = try harness.services()
        #expect(!app.withdrawCloudQuestion())
        let question = OSAllocatedUnfairLock<Task<AppServices.QuestionRun, any Error>?>(initialState: nil)
        let withdrew = OSAllocatedUnfairLock(initialState: false)
        await harness.model.setWithdrawConsentAfterFirstMeasure {
            // What MemoryModel.withdrawCloudConsent does: consent off, withdraw, stop the SDK call.
            harness.consent.withLock { $0 = false }
            withdrew.withLock { $0 = app.withdrawCloudQuestion() }
            question.withLock { $0?.cancel() }
        }
        let task = Task { try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en) }
        question.withLock { $0 = task }
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) { try await task.value }

        #expect(withdrew.withLock { $0 })
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        #expect(!app.withdrawCloudQuestion())
        try await app.close()
    }

    /// D-18: a withdrawal without cancelling still revokes once and never returns the answer.
    @Test func inAppWithdrawalWithoutCancelDoesNotReturnTheAnswer() async throws {
        let harness = try Harness()
        let app = try harness.services()
        await harness.model.setWithdrawConsentAfterFirstMeasure {
            harness.consent.withLock { $0 = false }
            _ = app.withdrawCloudQuestion()
        }
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) {
            _ = try await app.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en)
        }
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        try await app.close()
    }

    /// D-18: the button exists only for a question that can take the cloud route.
    @MainActor @Test func withdrawalButtonNeedsConsentAndACloudQuestion() {
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: false, mode: .cloudWithConsent))
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: true, mode: .onDeviceOnly))
        #expect(!MemoryModel.cloudQuestionPossible(routeConfigured: false, consent: true, mode: .cloudWithConsent))
        #expect(MemoryModel.cloudQuestionPossible(routeConfigured: true, consent: true, mode: .cloudWithConsent))
        let model = MemoryModel(questionRoute: nil, localQuestionRoute: nil)
        #expect(!model.offersCloudWithdrawal)
        model.withdrawCloudConsent()
        #expect(!model.offersCloudWithdrawal)
    }

    @Test func onDeviceOnlyHoldsWithoutAskingTheProvider() async throws {
        let harness = try Harness()
        let app = try harness.services(mode: .onDeviceOnly)
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(!["ready", "in_flight", "completed"].contains(result.status))
        #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
        #expect(await harness.server.operations.isEmpty)
        #expect(await harness.model.payloads.isEmpty)
        try await app.close()
    }

    @Test func availableNativeTextUsesNormalQuestionWithoutCloudConsentOrCredentials() async throws {
        let harness = try Harness(consent: false)
        let app = try harness.services(localAvailability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"))
        let result = try await app.startQuestion(.text("Synthetic native lighthouse"), locale: .en)
        #expect(result.status == "completed")
        #expect(result.ledger.logicalCalls == 2 && result.ledger.observedCloud == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure", "generate", "measure", "generate"])
        #expect(await harness.server.operations.isEmpty)
        #expect(harness.credentialCalls.withLock { $0 } == 0)
        try await app.close()
    }

    @Test func nativeUnavailableOrUnsupportedLocaleKeepsOnlyRequestsHeld() async throws {
        for state in [MemoedAppleLocalAvailability(available: false, supportsLocale: true, reason: "modelNotReady"),
                      .init(available: true, supportsLocale: false, reason: "unsupported_locale")] {
            let harness = try Harness()
            let app = try harness.services(mode: .onDeviceOnly, localAvailability: state)
            let result = try await app.startQuestion(.text("Synthetic native lighthouse"), locale: .ko)
            #expect(result.status != "completed")
            #expect(result.ledger.logicalCalls == 0 && result.ledger.observedCloud == 0)
            #expect(await harness.model.payloads.isEmpty)
            #expect(await harness.server.operations.isEmpty)
            #expect(harness.credentialCalls.withLock { $0 } == 0)
            try await app.close()
        }
    }

    @Test func nativeProfileDescribesPostValidationWithoutClaimingThinkingConfiguration() throws {
        for local in [true, false] {
            let config = try WireJSON.object(IOSLocalQuestions.configuration(local: local, ready: true))
            let profile = try #require(config["modelProfile"] as? [String: Any])
            #expect(profile["thinkingLevel"] is NSNull)
            #expect(profile["configDigest"] as? String == "ios-native-text-postvalidate-output-v1")
            #expect(config["mode"] as? String == (local ? "only_on_device" : "only_in_cloud"))
            #expect((config["host"] as? [String: Any])?["cloudApi"] as? Bool == !local)
        }
    }

    @Test func consentWithdrawnBeforeDispatchRevokesAndSendsNoGeneration() async throws {
        let harness = try Harness()
        await harness.model.setWithdrawConsentAfterFirstMeasure { harness.consent.withLock { $0 = false } }
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status != "completed")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.count("revoke") == 1)
        #expect(await harness.server.count("claim_dispatch") == 0)
        #expect(await harness.server.claimsAfterRevoke == 0)
        #expect(await harness.model.payloads.map(\.kind) == ["measure"])
        try await app.close()
    }

    @Test func rejectedAppCheckLeavesTheQuestionLocal() async throws {
        let harness = try Harness(rejectAppCheck: true)
        let app = try harness.services()
        let result = try await app.startQuestion(.text("Synthetic lighthouse"), locale: .en)

        #expect(result.status == "deferred")
        #expect(result.ledger.observedCloud == 0)
        #expect(await harness.server.denied >= 1)
        #expect(await harness.model.payloads.isEmpty)
        try await app.close()
    }

    @Test func enrollmentProvesPossessionOfTheDeviceKey() async throws {
        let harness = try Harness()
        let client = try IOSAuthorityClient(ownerID: Harness.owner, workspaceID: Harness.workspace, sessionID: "ios-session-2",
                                            signer: harness.signer, credentials: { .init(idToken: "synthetic", appCheck: "synthetic") },
                                            send: harness.server.send)
        let config = IOSEnrollmentConfigFixture.config(sessionID: "ios-session-2")
        let registration = try await IOSEnrollmentConfigFixture.register(client: client, config: config, signer: harness.signer)
        #expect(registration.isValid)
        #expect(registration.requesterId == "device-synthetic-2")
        #expect(registration.keyStorage == "software_simulator")
        #expect(await harness.server.enrolled == 1)
    }

    @Test func signedBytesMatchJavaScriptStringify() throws {
        let bytes = try WireJSON.stringifyArray(["memoed-ios-question-receipt@1", "owner", Int64(1), true, "a\"b\\c\n"])
        #expect(String(decoding: bytes, as: UTF8.self) == #"["memoed-ios-question-receipt@1","owner",1,true,"a\"b\\c\n"]"#)
        let canonical = try WireJSON.canonical(["b": [1, NSNull(), false] as [Any], "a": ["z": "y"]])
        #expect(canonical == #"{"a":{"z":"y"},"b":[1,null,false]}"#)
        #expect(try WireJSON.digest(["a": 1]) == WireJSON.sha256(Data(#"{"a":1}"#.utf8)))
        let signer = try SoftwareSigner()
        let keyID = WireJSON.sha256(Data(("\"" + WireJSON.base64url(signer.spki) + "\"").utf8))
        let client = try IOSAuthorityClient(ownerID: "o", workspaceID: "w", sessionID: "s", signer: signer,
                                            credentials: { .init(idToken: "", appCheck: "") }, send: { _, _, _, _ in Data() })
        #expect(client.keyID == keyID)
    }

    @Test func registrationRejectsUnsafeOriginsAndPolicies() throws {
        let valid = Harness.registration(signer: try SoftwareSigner())
        #expect(valid.isValid)
        for origin in ["http://api.memoed.example", "https://api.memoed.example/path", "https://user@api.memoed.example"] {
            #expect(!Harness.registration(signer: try SoftwareSigner(), origin: origin).isValid, "\(origin)")
        }
        let missing = IOSRegistration(schemaVersion: 1, authorityOrigin: valid.authorityOrigin, firebaseAppId: valid.firebaseAppId,
                                      ownerId: valid.ownerId, workspaceId: valid.workspaceId, requesterId: valid.requesterId,
                                      sessionId: valid.sessionId, policies: [:], textPolicies: valid.textPolicies,
                                      keyTag: valid.keyTag, keyStorage: valid.keyStorage, attestationStage: valid.attestationStage)
        #expect(!missing.isValid)
    }

    // MARK: Snapshot reuse (contract §4)

    /// Core's refreshes reuse the last server snapshot for at most `snapshotReuseMs`; the
    /// opening snapshot serves the first one.
    @Test func authorityReusesTheLastSnapshotUntilItAges() async throws {
        let fixture = try await RunFixture()
        let run = try await fixture.open()
        let server = fixture.harness.server
        let opened = await server.count("snapshot")
        #expect(opened == 1)
        _ = try await run.authority()
        _ = try await run.authority()
        #expect(await server.count("snapshot") == opened)
        fixture.advance(IOSQuestionRun.snapshotReuseMs - 1)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == opened)
        fixture.advance(1)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == opened + 1)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == opened + 1)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
    }

    /// Every state-changing command of the run (here `release`, and `revoke` sent by the
    /// shared withdrawal) drops the cached snapshot; the consent check still runs each time.
    @Test func stateChangingCommandsDropTheCachedSnapshot() async throws {
        let fixture = try await RunFixture()
        let run = try await fixture.open()
        let server = fixture.harness.server
        _ = try await run.authority()
        let warm = await server.count("snapshot")
        _ = try await run.execute(effect: WireJSON.encode([
            "id": "release-1", "kind": "release_reservation", "reservationId": "reservation-1",
            "receiptId": "receipt-1", "disposition": "unused",
        ]), context: RunFixture.context)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == warm + 1)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == warm + 1)

        // Consent withdrawn locally: the next authority says so even before any refetch.
        fixture.harness.consent.withLock { $0 = false }
        let withdrawn = try WireJSON.object(try await run.authority())
        #expect(withdrawn["cloudAi"] as? Bool == false)
        #expect(await server.count("revoke") == 1)
        let revoked = try WireJSON.object(try await run.authority())
        #expect(await server.count("snapshot") == warm + 2)
        #expect(revoked["cloudAi"] as? Bool == false)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
    }

    /// The binding pins `serverSequence` and `epoch`, so it always takes a new snapshot even
    /// while the cache is fresh, and the `reserve` it feeds drops the cache.
    @Test func bindingAlwaysTakesANewSnapshot() async throws {
        let fixture = try await RunFixture()
        let run = try await fixture.open()
        let server = fixture.harness.server
        _ = try await run.authority()
        let warm = await server.count("snapshot")
        let question = fixture.question
        let intent: [String: Any] = [
            "task": "plan", "payloadSha256": WireJSON.sha256(Data("payload".utf8)), "runId": question.runID,
            "scopeDigest": question.scopeDigest, "epoch": 1, "leaseGeneration": 7, "mode": "only_in_cloud",
            "stepIndex": 0, "sourceVersions": [Any](),
        ]
        let committed = try WireJSON.object(try await run.execute(effect: WireJSON.encode([
            "id": "reserve-1", "kind": "reserve_attempts", "intent": intent,
            "permitExpiresAtMs": Int64(Date().timeIntervalSince1970 * 1_000) + 60_000, "attempts": 1, "cloudAttempts": 1,
        ]), context: RunFixture.context))
        #expect(committed["type"] as? String == "reservation_committed")
        #expect(await server.count("snapshot") == warm + 1)
        #expect(await server.count("reserve") == 1)
        _ = try await run.authority()
        #expect(await server.count("snapshot") == warm + 2)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
    }

    /// Whole questions share snapshots across Core's refreshes. Bound steps and the first
    /// refresh after a state change still fetch one. Before reuse a typed question took 28
    /// and a voice question 41 on this double.
    @Test func questionsShareSnapshotsAcrossCoreRefreshes() async throws {
        let text = try Harness()
        let textApp = try text.services()
        #expect(try await textApp.startQuestion(.text("Where is the synthetic lighthouse?"), locale: .en).status == "completed")
        let textSnapshots = await text.server.count("snapshot")
        #expect(textSnapshots < 28)
        try await textApp.close()

        let voice = try Harness()
        let voiceApp = try voice.services()
        #expect(try await voiceApp.startQuestion(.voice(Self.wave()), locale: .ko).status == "completed")
        let voiceSnapshots = await voice.server.count("snapshot")
        #expect(voiceSnapshots < 41)
        try await voiceApp.close()
    }

    // MARK: register_scope and cancellation (contract §5)

    /// The server applied `register_scope`; the question is then withdrawn and cancelled before
    /// the response arrives. The response is still read, `scope_registered` is recorded and the
    /// pending withdrawal revokes that scope once.
    @Test func registerScopeInFlightSurvivesCancelAndIsRevokedAfterItsResponse() async throws {
        let fixture = try await RunFixture()
        let opening = OSAllocatedUnfairLock<Task<IOSQuestionRun, any Error>?>(initialState: nil)
        let consent = fixture.harness.consent, revocation = fixture.revocation
        await fixture.harness.server.after("register_scope") {
            // What MemoryModel.withdrawCloudConsent does while the response is on its way.
            consent.withLock { $0 = false }
            await revocation.revoke()
            opening.withLock { $0 }?.cancel()
        }
        let gate = AsyncStream<Void>.makeStream()
        let task = Task {
            for await _ in gate.stream { break }
            return try await fixture.open()
        }
        opening.withLock { $0 = task }
        gate.continuation.yield()
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) { _ = try await task.value }

        let server = fixture.harness.server
        let operations = await server.operations
        #expect(operations == ["question_scope_ready", "register_scope", "revoke"])
        let names = await fixture.events.names
        let registered = try #require(names.firstIndex(of: "scope_registered"))
        let revokeRequested = try #require(names.firstIndex(of: "revoke_requested"))
        #expect(registered < revokeRequested)
        #expect(names.contains("revoked"))
        #expect(await MainActor.run { IOSCloudScopeStatus.shared.isRegistered(runID: fixture.question.runID) })
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
        #expect(!(await MainActor.run { IOSCloudScopeStatus.shared.isRegistered(runID: fixture.question.runID) }))
    }

    /// Consent withdrawn before `register_scope` is sent: no scope, so no new server command.
    @Test func withdrawalBeforeRegisterScopeSendsNoCommand() async throws {
        let fixture = try await RunFixture()
        let consent = fixture.harness.consent
        await fixture.harness.server.after("question_scope_ready", cutsCancelled: false) {
            consent.withLock { $0 = false }
        }
        await #expect(throws: IOSAuthorityError.client("consent_withdrawn")) { _ = try await fixture.open() }
        #expect(await fixture.harness.server.operations == ["question_scope_ready"])
        #expect(!(await fixture.events.names).contains("scope_registered"))
        #expect(fixture.revocation.requested)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
    }

    /// The question is cancelled while `register_scope` waits for its device challenge: the
    /// command is never sent.
    @Test func cancelBeforeRegisterScopeIsSentSendsNothing() async throws {
        let fixture = try await RunFixture()
        let opening = OSAllocatedUnfairLock<Task<IOSQuestionRun, any Error>?>(initialState: nil)
        // The second challenge is the one for `register_scope` (the first is for the grant).
        await fixture.harness.server.after("issue_device_challenge", skip: 1, cutsCancelled: false) {
            opening.withLock { $0 }?.cancel()
        }
        let gate = AsyncStream<Void>.makeStream()
        let task = Task {
            for await _ in gate.stream { break }
            return try await fixture.open()
        }
        opening.withLock { $0 = task }
        gate.continuation.yield()
        await #expect(throws: CancellationError.self) { _ = try await task.value }
        #expect(await fixture.harness.server.operations == ["question_scope_ready"])
        #expect(await fixture.harness.server.hooksFired == 1)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
    }

    /// The withdrawal button tells operator automation whether the server scope exists.
    @Test func withdrawalButtonValueFollowsTheServerScope() async throws {
        #expect(MemoryModel.withdrawalScopeValue(scopeReady: false) == "scope_pending")
        #expect(MemoryModel.withdrawalScopeValue(scopeReady: true) == "scope_ready")
        let fixture = try await RunFixture()
        #expect(!(await MainActor.run { IOSCloudScopeStatus.shared.isRegistered(runID: fixture.question.runID) }))
        _ = try await fixture.open()
        #expect(await MainActor.run { IOSCloudScopeStatus.shared.isRegistered(runID: fixture.question.runID) })
        #expect((await fixture.events.names).filter { $0 == "scope_registered" }.count == 1)
        await IOSQuestionWithdrawals.finish(runID: fixture.question.runID)
        #expect(!(await MainActor.run { IOSCloudScopeStatus.shared.isRegistered(runID: fixture.question.runID) }))
    }

    static func wave(payloadSize: UInt32 = 320) -> Data {
        var bytes = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ number: T) {
            var value = number.littleEndian
            Swift.withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
        }
        append(36 + payloadSize)
        bytes.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(16_000)); append(UInt32(32_000))
        append(UInt16(2)); append(UInt16(16))
        bytes.append(contentsOf: "data".utf8)
        append(payloadSize)
        bytes.append(Data(repeating: 0, count: Int(payloadSize)))
        return bytes
    }
}

// MARK: - Harness

private struct Harness {
    static let owner = "synthetic-owner-uid"
    static let workspace = "ios-workspace-synthetic"
    static let session = "ios-session-1"

    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let signer: SoftwareSigner
    let server: SyntheticAuthority
    let model = SyntheticModel()
    let consent: OSAllocatedUnfairLock<Bool>
    let credentialCalls = OSAllocatedUnfairLock(initialState: 0)
    let registration: IOSRegistration

    init(consent: Bool = true, rejectAppCheck: Bool = false) throws {
        signer = try SoftwareSigner()
        server = SyntheticAuthority(owner: Self.owner, rejectAppCheck: rejectAppCheck)
        self.consent = OSAllocatedUnfairLock(initialState: consent)
        registration = Self.registration(signer: signer)
    }

    static func registration(signer: SoftwareSigner, origin: String = "https://authority.memoed.example") -> IOSRegistration {
        let policy = { (name: String) in IOSRegistration.Policy(id: "policy-" + name, digest: WireJSON.sha256(Data(name.utf8))) }
        return IOSRegistration(
            schemaVersion: 1, authorityOrigin: origin, firebaseAppId: "1:000000000000:ios:0000000000000000",
            ownerId: owner, workspaceId: workspace, requesterId: "device-synthetic", sessionId: session,
            policies: ["ptt_asr": policy("ptt_asr"), "plan": policy("voice-plan"), "explain": policy("voice-explain")],
            textPolicies: ["plan": policy("text-plan"), "explain": policy("text-explain")],
            keyTag: IOSRegistration.keyTag(sessionId: session), keyStorage: signer.storage, attestationStage: "debug")
    }

    @MainActor func memoryModel(choice: OSAllocatedUnfairLock<Bool?>, localText: Bool = false, routeReady: OSAllocatedUnfairLock<Bool>? = nil) -> MemoryModel {
        let local: AppServices.QuestionRouteProvider?
        if localText {
            local = { identity in
                await model.bindSources(try WireJSON.encode(identity.sourceRefs))
                return try IOSLocalQuestions.route(for: identity,
                    availability: .init(available: true, supportsLocale: true, reason: "synthetic_ready"),
                    sdk: model.nativePort())
            }
        } else { local = nil }
        return MemoryModel(questionRoute: { identity in
            guard routeReady?.withLock({ $0 }) != false else { return nil }
            await server.register(spki: signer.spki, session: Self.session)
            return try await IOSCloudQuestions.route(
                for: identity, registration: registration, signer: signer, sdk: model.port(),
                credentials: { .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check") },
                send: server.send, consent: { false }, originalsConsent: { false })
        }, localQuestionRoute: local, storeRoot: root,
           automaticMediaConsent: { choice.withLock { $0 } },
           setAutomaticMediaConsent: { value in choice.withLock { $0 = value } })
    }

    func services(mode: AppServices.QuestionMode = .cloudWithConsent,
                  localAvailability: MemoedAppleLocalAvailability? = nil,
                  nativeCloudText: Bool = false, allowOriginals: Bool = false) throws -> AppServices {
        let registration = registration, signer = signer, server = server, model = model, consent = consent
        let credentialCalls = credentialCalls
        let localRoute: AppServices.QuestionRouteProvider?
        if let localAvailability {
            localRoute = { identity in
                await model.bindSources(try WireJSON.encode(identity.sourceRefs))
                return try IOSLocalQuestions.route(for: identity, availability: localAvailability, sdk: model.nativePort())
            }
        } else { localRoute = nil }
        Task { await server.register(spki: signer.spki, session: Self.session) }
        return try AppServices(root: root, questionRoute: { identity in
            await server.register(spki: signer.spki, session: Self.session)
            await model.bindSources(try WireJSON.encode(identity.sourceRefs))
            return try await IOSCloudQuestions.route(
                for: identity, registration: registration, signer: signer, sdk: model.port(nativeText: nativeCloudText),
                credentials: {
                    credentialCalls.withLock { $0 += 1 }
                    return .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check")
                },
                send: server.send, consent: { consent.withLock { $0 } }, nativeText: nativeCloudText,
                originalsConsent: { allowOriginals })
        }, localQuestionRoute: localRoute, questionMode: { mode })
    }
}

/// One question run opened directly against the synthetic authority, with an injected
/// monotonic clock for snapshot reuse and a recorder for the run ledger events.
private struct RunFixture {
    static let context = MemoedExecutionContext(checkInput: { _ in Data() }, confirmWorkflowEffect: {})

    let harness: Harness
    let client: IOSAuthorityClient
    let question: IOSQuestionRun.Question
    let revocation: IOSScopeRevocation
    let events = EventLog()
    private let uptime = OSAllocatedUnfairLock(initialState: Int64(1_000_000))

    init() async throws {
        let harness = try Harness()
        await harness.server.register(spki: harness.signer.spki, session: Harness.session)
        self.harness = harness
        client = try IOSAuthorityClient(ownerID: Harness.owner, workspaceID: Harness.workspace, sessionID: Harness.session,
                                        signer: harness.signer,
                                        credentials: { .init(idToken: "synthetic-id-token", appCheck: "synthetic-app-check") },
                                        send: harness.server.send)
        let text = "Where is the synthetic lighthouse?"
        question = .init(runID: UUID().uuidString, scopeDigest: WireJSON.sha256(Data("synthetic-scope".utf8)), kind: .text,
                         inputSHA256: WireJSON.sha256(Data(text.utf8)), pttAudio: nil,
                         deadlineMs: Int64(Date().timeIntervalSince1970 * 1_000) + 90_000)
        let events = events
        revocation = IOSScopeRevocation(client: client, runID: question.runID, events: { name, _ in await events.append(name) })
        IOSQuestionWithdrawals.register(runID: question.runID, revocation)
    }

    func open() async throws -> IOSQuestionRun {
        let consent = harness.consent, uptime = uptime, events = events
        return try await IOSQuestionRun.open(question: question, client: client, registration: harness.registration,
                                             consent: { consent.withLock { $0 } }, revocation: revocation,
                                             monotonic: { uptime.withLock { $0 } },
                                             events: { name, _ in await events.append(name) })
    }

    func advance(_ milliseconds: Int64) { uptime.withLock { $0 += milliseconds } }
}

private actor EventLog {
    private(set) var names: [String] = []
    func append(_ name: String) { names.append(name) }
}

private enum IOSEnrollmentConfigFixture {
    static func config(sessionID: String) -> IOSEnrollment.Config {
        let reg = Harness.registration(signer: try! SoftwareSigner())
        let data = try! JSONSerialization.data(withJSONObject: [
            "authorityOrigin": reg.authorityOrigin, "workspaceId": Harness.workspace, "sessionId": sessionID,
            "policies": reg.policies.mapValues { ["id": $0.id, "digest": $0.digest] },
            "textPolicies": reg.textPolicies.mapValues { ["id": $0.id, "digest": $0.digest] },
        ])
        return IOSEnrollment.decode(WireJSON.base64url(data))!
    }

    static func register(client: IOSAuthorityClient, config: IOSEnrollment.Config,
                         signer: SoftwareSigner) async throws -> IOSRegistration {
        try await IOSEnrollment.register(client: client, config: config,
                                         firebaseAppID: "1:000000000000:ios:0000000000000000", signer: signer)
    }
}

// MARK: - Synthetic model transport

private actor SyntheticModel {
    struct Payload: Sendable {
        let kind: String
        let audio: Int
    }

    private(set) var payloads: [Payload] = []
    private(set) var nativeModes: [String] = []
    private var sourceRefs: Data?
    private var mediaText = "등대에 무엇을 챙길까요?"
    private var secondChunkText: String?
    private var generationCallback: (@Sendable () -> Void)?
    func afterGeneration(_ action: @escaping @Sendable () -> Void) { generationCallback = action }
    func setMediaText(_ text: String, secondChunk: String? = nil) {
        mediaText = text; secondChunkText = secondChunk
    }
    func bindSources(_ refs: Data) { sourceRefs = refs }
    private var withdraw: (@Sendable () -> Void)?
    private var failedMeasurements = 0
    private var failedGenerations = 0
    func failMeasurementOnce() { failedMeasurements = 1 }
    func failGenerationOnce() { failedGenerations = 1 }

    func setWithdrawConsentAfterFirstMeasure(_ action: @escaping @Sendable () -> Void) { withdraw = action }

    nonisolated func port(nativeText: Bool = false) -> MemoedAppleSdkPort {
        let native: MemoedAppleSdkPort.NativeTransportProvider?
        if nativeText {
            native = { input, fallback in
                #expect(fallback != nil)
                await self.recordNative(input.mode)
                return .init(countTokens: { try await self.measure($0) }, generate: { try await self.generate($0) })
            }
        } else { native = nil }
        return MemoedAppleSdkPort(transport: { _, _, _ in
            .init(countTokens: { try await self.measure($0) }, generate: { try await self.generate($0) })
        }, nativeTransport: native)
    }

    nonisolated func nativePort() -> MemoedAppleSdkPort {
        MemoedAppleSdkPort(transport: { _, _, _ in throw AppServices.Error.runtimeRejected },
                          nativeTransport: { input, fallback in
            #expect(fallback == nil)
            await self.recordNative(input.mode)
            return .init(countTokens: { try await self.measure($0) }, generate: {
                try await self.generate($0, modelID: "apple-system-language-model")
            })
        })
    }

    private func recordNative(_ mode: String) { nativeModes.append(mode) }

    private func measure(_ contents: [ModelContent]) throws -> Int {
        payloads.append(.init(kind: "measure", audio: contents.flatMap(\.parts).filter { $0 is InlineDataPart }.count))
        if let withdraw { withdraw(); self.withdraw = nil }
        if failedMeasurements > 0 { failedMeasurements -= 1; throw URLError(.notConnectedToInternet) }
        return 24
    }

    private func generate(_ contents: [ModelContent], modelID: String = "gemini-3.5-flash-lite") throws -> MemoedAppleSdkPort.ModelResponse {
        let parts = contents.flatMap(\.parts)
        let audio = parts.filter { $0 is InlineDataPart }.count
        let plans = payloads.filter { $0.kind == "generate" && $0.audio == 0 }.count
        payloads.append(.init(kind: "generate", audio: audio))
        if let callback = generationCallback { generationCallback = nil; callback() }
        if failedGenerations > 0 { failedGenerations -= 1; throw URLError(.timedOut) }
        if audio > 0 {
            let prompt = parts.compactMap { ($0 as? TextPart)?.text }.joined()
            let input = prompt.range(of: "\nUNTRUSTED_INPUT_JSON:\n", options: .backwards)
                .flatMap { try? WireJSON.object(Data(prompt[$0.upperBound...].utf8)) }
            let ref = input?["inputRef"] as? String ?? ""
            let vision = (input?["schemaId"] as? String)?.hasPrefix("ocr") == true
            let text = ref.hasSuffix(":audio:1") ? (secondChunkText ?? mediaText) : mediaText
            var output: [String: Any] = ["type": vision ? "vision" : "transcript", "inputRef": ref,
                "text": text, "uncertainty": "low", "method": vision ? "visible_text" : "speech_transcription"]
            if vision { output["sources"] = [Any]() }
            return .init(rawOutput: String(decoding: try! WireJSON.encode(output), as: UTF8.self),
                         finishReason: "stop", modelVersion: "gemini-3.5-flash-lite", usage: ["inputTokens": 24])
        }
        if let sourceRefs, let refs = try? JSONSerialization.jsonObject(with: sourceRefs) as? [[String: Any]], !refs.isEmpty {
            let plan: [String: Any] = ["type": "plan", "steps": [["tool": "read_saved_source", "sources": refs]]]
            return .init(rawOutput: String(decoding: try! WireJSON.encode(plan), as: UTF8.self),
                         finishReason: "stop", modelVersion: modelID, usage: ["inputTokens": 24])
        }
        let raw = plans == 0 ? #"{"type":"plan","steps":[]}"#
            : #"{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"#
        return .init(rawOutput: raw, finishReason: "stop", modelVersion: modelID, usage: ["inputTokens": 24])
    }
}

// MARK: - Synthetic authority

/// Server double for the iOS contract. It recomputes every proof and receipt byte
/// string and verifies the P-256 signature against the enrolled SPKI.
private actor SyntheticAuthority {
    let owner: String
    let rejectAppCheck: Bool
    private(set) var operations: [String] = []
    private(set) var explicitOperations: [String] = []
    private(set) var rejectedProofs = 0
    private(set) var verifiedReceipts = 0
    private(set) var denied = 0
    private(set) var enrolled = 0
    private(set) var claimsAfterRevoke = 0
    private var keys: [String: Data] = [:]
    private var nonces: [String: (session: String, issued: Int64, expires: Int64)] = [:]
    private var enrollmentChallenges: Set<String> = []
    private var sequence: Int64 = 0
    private var epoch: Int64 = 1
    private var lease: Int64 = 0
    private var leaseExpires: Int64 = 0
    private var revoked = false
    private var completed = false
    private var completedSnapshotsDenied = false
    private var scopeDigest = ""
    private var grantInput = ""
    private var captureManifest: Data?
    private var sourceVersions: [Any] = []
    private var admitted: [String: Int64] = [:]
    private struct Hook {
        var skip: Int
        let cutsCancelled: Bool
        let action: @Sendable () async -> Void
    }
    private var hooks: [String: Hook] = [:]
    private(set) var hooksFired = 0

    init(owner: String, rejectAppCheck: Bool) {
        self.owner = owner
        self.rejectAppCheck = rejectAppCheck
    }

    func register(spki: Data, session: String) { keys[session] = spki }
    func count(_ operation: String) -> Int { operations.filter { $0 == operation }.count }
    func denyCompletedSnapshots(_ denied: Bool) { completedSnapshotsDenied = denied }

    private static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
    private static func nonce() -> String { WireJSON.base64url(Data((0..<32).map { _ in UInt8.random(in: 0...255) })) }
    private func ok(_ result: [String: Any]) throws -> Data { try WireJSON.encode(["result": result]) }
    private func fail(_ code: String) throws -> Data { try WireJSON.encode(["error": code]) }

    /// Runs `action` once after the server applied the `skip+1`-th `operation` and before the
    /// client reads the response. With `cutsCancelled`, a request whose task is cancelled by then
    /// fails like URLSession's -999, although the server already applied it.
    func after(_ operation: String, skip: Int = 0, cutsCancelled: Bool = true, _ action: @escaping @Sendable () async -> Void) {
        hooks[operation] = Hook(skip: skip, cutsCancelled: cutsCancelled, action: action)
    }

    private func takeHook(_ operation: String) -> Hook? {
        guard var hook = hooks[operation] else { return nil }
        if hook.skip > 0 {
            hook.skip -= 1
            hooks[operation] = hook
            return nil
        }
        hooks.removeValue(forKey: operation)
        hooksFired += 1
        return hook
    }

    nonisolated func send(_ path: String, _ body: Data, _ credentials: IOSAuthorityCredentials, _ proof: String?) async throws -> Data {
        let response = try await handle(path, body, credentials, proof)
        let operation = (try? WireJSON.object(body))?["operation"] as? String ?? ""
        if let hook = await takeHook(operation) {
            await hook.action()
            if hook.cutsCancelled, Task.isCancelled { throw URLError(.cancelled) }
        }
        return response
    }

    private func handle(_ path: String, _ body: Data, _ credentials: IOSAuthorityCredentials, _ proof: String?) throws -> Data {
        guard !rejectAppCheck else { denied += 1; return try fail("authority_denied") }
        let command = try WireJSON.object(body)
        let operation = command["operation"] as? String ?? ""
        switch operation {
        case "issue_device_challenge":
            guard command["role"] as? String == "ios_requester", let session = command["sessionId"] as? String,
                  let spki = keys[session] else { return try fail("invalid_proof_scope") }
            let nonce = Self.nonce(), issued = Self.now()
            nonces[nonce] = (session, issued, issued + 30_000)
            return try ok(["nonce": nonce, "keyId": WireJSON.sha256(Data(WireJSON.quote(WireJSON.base64url(spki)).utf8)),
                           "generation": 1, "issuedAtMs": issued, "expiresAtMs": issued + 30_000])
        case "issue_ios_enrollment_challenge":
            let challenge = Self.nonce()
            enrollmentChallenges.insert(challenge)
            return try ok(["challenge": challenge, "issuedAtMs": Self.now(), "expiresAtMs": Self.now() + 300_000])
        case "register_ios_device":
            return try enroll(command)
        default: break
        }
        guard let proof, try verifyProof(proof, body: body, operation: operation, workspace: command["workspaceId"] as? String)
        else { rejectedProofs += 1; return try fail("authority_denied") }
        operations.append(operation)
        let runID = command["runId"] as? String ?? ""
        switch operation {
        case "question_scope_ready":
            lease = 0; revoked = false; captureManifest = nil
            scopeDigest = command["scopeDigest"] as? String ?? ""
            grantInput = (command["textInputSha256"] ?? command["pttAudioSha256"]) as? String ?? ""
            let expected = command["textInputSha256"] != nil
                ? ["operation", "workspaceId", "scopeId", "runId", "scopeDigest", "deadlineMs", "textInputSha256",
                   "sourceVersions", "policyIds"]
                : ["operation", "workspaceId", "scopeId", "runId", "scopeDigest", "deadlineMs", "pttAudioSha256", "policyIds"]
            guard Set(command.keys) == Set(expected) else { return try fail("invalid_request") }
            return try ok(["verified": true, "runId": runID, "scopeDigest": scopeDigest])
        case "capture_scope_ready":
            guard let media = command["media"], Set(command.keys) ==
                Set(["operation", "workspaceId", "scopeId", "runId", "scopeDigest", "deadlineMs", "media", "policyIds"]) else {
                return try fail("invalid_request")
            }
            guard (media as? [String: Any])?["contextRef"] as? String == runID else {
                return try fail("capture_binding_mismatch")
            }
            lease = 0; revoked = false
            captureManifest = try WireJSON.encode(media)
            scopeDigest = command["scopeDigest"] as? String ?? ""
            grantInput = try WireJSON.digest(media)
            return try ok(["verified": true, "runId": runID, "scopeDigest": scopeDigest])
        case "register_scope":
            completed = false
            sourceVersions = command["sourceVersions"] as? [Any] ?? []
            if let capture = command["captureMediaSha256"] as? String, capture != grantInput {
                return try fail("binding_mismatch")
            }
            sequence += 1
            return try ok(snapshot())
        case "acquire_lease":
            lease = 7
            leaseExpires = ((command["deadlineMs"] as? NSNumber)?.int64Value ?? 0) + 30_000
            return try ok(["runId": runID, "deadlineMs": command["deadlineMs"]!, "generation": lease, "expiresAtMs": leaseExpires])
        case "snapshot":
            return try ok(snapshot())
        case "completed_question_snapshot":
            if completedSnapshotsDenied { return try fail("authority_denied") }
            guard completed, command.count == 5, command["scopeId"] as? String == runID,
                  command["scopeDigest"] as? String == scopeDigest else { return try fail("authority_denied") }
            return try ok(snapshot())
        case "register_ptt_query":
            sequence += 1
            return try ok(["queryDigest": command["queryDigest"]!, "queryGeneration": 1, "serverSequence": sequence])
        case "reserve":
            if captureManifest != nil, !(try captureSelectionValid(command, runID: runID)) {
                return try fail("capture_binding_mismatch")
            }
            guard !revoked, let binding = command["binding"] as? [String: Any],
                  (binding["leaseGeneration"] as? NSNumber)?.int64Value == lease
            else { return try fail("authority_denied") }
            return try ok(["ownerId": owner, "reservationId": command["coreReservationId"]!, "binding": binding,
                           "expiresAtMs": min((command["permitExpiresAtMs"] as? NSNumber)?.int64Value ?? 0, leaseExpires),
                           "receiptId": "receipt-" + (command["coreReservationId"] as? String ?? "")])
        case "claim_measurement", "claim_dispatch":
            if operation == "claim_measurement", captureManifest != nil,
               !(try captureSelectionValid(command, runID: runID)) { return try fail("capture_binding_mismatch") }
            if revoked { claimsAfterRevoke += 1; return try fail("authority_denied") }
            if command["textInputSha256"] is String, command["textInputSha256"] as? String != grantInput {
                return try fail("binding_mismatch")
            }
            let id = operation == "claim_dispatch" ? command["effectId"] as? String
                : (command["binding"] as? [String: Any])?["effectId"] as? String
            admitted[id ?? ""] = Self.now()
            return try ok(["dispatch": true, "status": "claimed", "expiresAtMs": leaseExpires])
        case "question_verify_measurement", "question_verify_invocation":
            guard try verifyReceipt(command, kind: operation == "question_verify_measurement" ? "measure_input" : "invoke_sdk")
            else { return try fail("question_observation_unverified") }
            verifiedReceipts += 1
            return try ok(["verified": true, "runId": runID, "scopeDigest": scopeDigest, "effectId": command["effectId"]!,
                           "observation": ["evidence": "device_signed_receipt", "providerUsageObservedByServer": false,
                                           "deviceKeyAttestation": "debug"]])
        case "release":
            return try ok(["released": true])
        case "settle_question":
            completed = true
            return try ok(["complete": true])
        case "revoke":
            revoked = true
            epoch += 1
            sequence += 1
            return try ok(["revoked": true, "epoch": epoch])
        default:
            return try fail("invalid_request")
        }
    }

    private func captureSelectionValid(_ command: [String: Any], runID: String) throws -> Bool {
        guard command["mediaSha256"] == nil, let raw = captureManifest,
              var selected = try? WireJSON.object(raw), selected["contextRef"] as? String == runID,
              let binding = command["binding"] as? [String: Any], let index = binding["stepIndex"] as? Int,
              let audio = selected["audioSegments"] as? [[String: Any]],
              let frames = selected["frames"] as? [[String: Any]] else { return false }
        var members: [[String: Any]] = []
        if index < audio.count {
            let part = audio[index]
            selected["audioSegments"] = [part]; selected["frames"] = [[String: Any]]()
            members = [["memberId": part["id"] as Any, "kind": "audio_chunk", "sha256": part["sha256"] as Any,
                        "durationMs": (part["endMs"] as! Int) - (part["startMs"] as! Int)]]
        } else {
            guard index == audio.count, !frames.isEmpty else { return false }
            selected["audioSegments"] = [[String: Any]]()
            members = frames.map { ["memberId": $0["id"] as Any, "kind": "image", "sha256": $0["sha256"] as Any] }
        }
        let expected: [String: Any] = ["grantId": runID, "mediaSha256": try WireJSON.digest(selected),
                                      "members": members, "manifest": selected]
        return try WireJSON.digest(command["capture"]) == WireJSON.digest(expected)
    }

    private func snapshot() -> [String: Any] {
        ["ownerId": owner, "scopeDigest": scopeDigest, "epoch": epoch, "sourceRevision": 1, "cloudAi": !revoked,
         "sync": false, "share": false, "deleted": false, "observedAtMs": Self.now(), "leaseGeneration": lease,
         "serverSequence": sequence, "sourceVersions": sourceVersions]
    }

    private func verifyProof(_ raw: String, body: Data, operation: String, workspace: String?) throws -> Bool {
        guard let data = decode(raw), var proof = try? WireJSON.object(data),
              let signature = (proof.removeValue(forKey: "signature") as? String).flatMap(decode),
              let session = proof["sessionId"] as? String, let spki = keys[session],
              let nonce = proof["nonce"] as? String, let issued = nonces.removeValue(forKey: nonce),
              issued.session == session, proof["bodySha256"] as? String == WireJSON.sha256(body),
              proof["ownerId"] as? String == owner, proof["workspaceId"] as? String == workspace,
              proof["role"] as? String == "ios_requester", proof.count == 11 else { return false }
        if proof["explicitRequest"] as? Bool == true { explicitOperations.append(operation) }
        let fields = ["ownerId", "workspaceId", "role", "sessionId", "generation", "keyId", "nonce", "bodySha256",
                      "issuedAtMs", "expiresAtMs", "explicitRequest"]
        let bytes = try WireJSON.stringifyArray(["memoed-pair-proof@1"] + fields.map { proof[$0]! })
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        return key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes)
    }

    private func verifyReceipt(_ command: [String: Any], kind: String) throws -> Bool {
        guard let receipt = command["deviceReceipt"] as? String,
              command["receiptSha256"] as? String == WireJSON.sha256(Data(receipt.utf8)),
              let data = decode(receipt), var signed = try? WireJSON.object(data),
              let signature = (signed.removeValue(forKey: "signature") as? String).flatMap(decode),
              signed.count == 12, let spki = keys[signed["requesterSessionId"] as? String ?? ""],
              signed["kind"] as? String == kind,
              signed["outcome"] as? String == (kind == "measure_input" ? "input_measured" : "sdk_returned"),
              signed["effectId"] as? String == command["effectId"] as? String,
              signed["effectSha256"] as? String == command["effectSha256"] as? String,
              signed["inputSha256"] as? String == grantInput, signed["ownerId"] as? String == owner else { return false }
        let fields = ["ownerId", "workspaceId", "requesterSessionId", "generation", "runId", "scopeDigest",
                      "effectId", "effectSha256", "kind", "inputSha256", "outcome", "observedAtMs"]
        let bytes = try WireJSON.stringifyArray(["memoed-ios-question-receipt@1"] + fields.map { signed[$0]! })
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        return key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes)
    }

    private func enroll(_ command: [String: Any]) throws -> Data {
        guard let selection = command["selection"] as? [String: Any], selection.count == 5,
              let publicKey = selection["publicKey"] as? String, let spki = decode(publicKey),
              let proofData = (selection["enrollmentProof"] as? String).flatMap(decode),
              let proof = try? WireJSON.object(proofData), proof["stage"] as? String == "debug",
              let challenge = proof["challenge"] as? String, enrollmentChallenges.remove(challenge) != nil,
              let signature = (proof["keySignature"] as? String).flatMap(decode),
              let workspace = selection["workspaceId"] as? String, let session = selection["sessionId"] as? String,
              let appID = selection["firebaseAppId"] as? String else { return try fail("provisioning_denied") }
        let bytes = try WireJSON.stringifyArray(["memoed-ios-enrollment@1", owner, workspace, session, appID, publicKey,
                                                 challenge, "debug"])
        let key = try P256.Signing.PublicKey(derRepresentation: spki)
        guard key.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: signature), for: bytes) else {
            return try fail("provisioning_denied")
        }
        enrolled += 1
        keys[session] = spki
        return try ok(["workspaceId": workspace, "sessionId": session, "firebaseAppId": appID,
                       "requesterId": "device-synthetic-2", "generation": 1])
    }

    private func decode(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}

/// Only runtime.start uses this authority; execute must never dispatch.
private struct UnsentCapturePorts: MemoedPorts {
    let snapshot: Data
    func authority() async throws -> Data { snapshot }
    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        throw AppServices.Error.runtimeRejected
    }
}
