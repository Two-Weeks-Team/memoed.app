# Memoed

Keep trip photos, recordings, notes, and saved reading tied to their originals. Capture on Android and iOS, save passages in Chrome, and bring the sources into your next preparation.

[Android preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) · [iOS source and build](apps/ios/README.md) · [Chrome walkthrough](docs/demo/README.md#judge-walkthrough) · [Setup](docs/user/getting-started.md) · [memoed.app](https://memoed.app/)

<img src="docs/assets/product/android-demo-scene.webp" alt="The presenter sits next to the Android demo, where Memoed finds a saved Carmel note about parking and shows the original and preparation actions.">

*01:14 · Android demo. A search for sunrise finds the saved Carmel note and shows how to reopen its source.* [Android run notes](docs/evidence/README.md#what-ran)

## Inspiration

You’re returning to Carmel and planning a dawn walk. Your note says the north end was crowded, your recording mentions the inn’s parking, and a saved guide describes a beach you haven’t confirmed visiting. Treating the guide as a memory could put the wrong stop in your plan.

Reopen the note before choosing where to go. If you correct the south-end directions, the dawn selection needs another look. The parking note keeps its place in the plan. [Try this with the supplied Carmel records](docs/demo/README.md#check-what-a-correction-changes).

## What Memoed does

1. **Save.** Capture a photo, recording, or note on mobile, or save a selected passage as reading in Chrome. Memoed stores the original first.
2. **Ask and check.** Check whether a result comes from a personal note or saved reading, then open the source that supports it.
3. **Prepare and correct.** Select the notes for **Carmel this weekend**. Refining “try the south end” to “past the tide pools” flags the dawn selection for review. The original and the parking selection stay available.

<img src="docs/assets/product/chrome-save-coastal-reading.webp" width="720" alt="The Chrome demo shows a coastal article with a sunset photo, a highlighted passage, and its saved-reading entry in the Memoed panel.">

*00:24 · Chrome demo. The Gyeongpo article is saved as reading with a link to its highlighted source.* [Save and reopen the supplied Carmel sample](docs/demo/README.md#judge-walkthrough)

<p>
  <img src="docs/assets/product/video-question-source-choices.webp" align="top" width="370" alt="Presentation illustration alongside the question: a roadside photo, your own Carmel words, and a saved article are shown as three distinct kinds of evidence.">
  <img src="docs/assets/product/ios-video-original-sheet.webp" align="top" width="370" alt="The iOS Original sheet for an imported video offers Open video.">
</p>

*00:37 · Presentation illustration. A roadside photo, your words, and saved reading carry different evidence. 00:43 · The iOS Original sheet offers Open video for the imported clip.* [iOS original access observations](docs/evidence/README.md#ios)

In the separate Carmel release trial, the actual Chrome reply began **“Reference with no confirmed visit.”** **Open original** returned to the highlighted guide paragraph. [Release observation and code](docs/evidence/README.md#chrome)

<p>
  <img src="docs/assets/product/android-carmel-search.webp" align="top" width="360" alt="Close view of the Android demo search, with View original and Add to preparation beside the saved Carmel note.">
  <img src="docs/assets/product/ios-add-to-preparation.webp" align="top" width="320" alt="The iOS Create preparation sheet shows selected travel notes for Carmel this weekend.">
</p>

*01:14 · Android search offers View original and Add to preparation. 00:47 · The iOS demo selects trip notes to bring along.* [Reopened Fold8 recording](docs/evidence/README.md#product-screens) · [Preparation walkthrough](docs/demo/README.md#check-what-a-correction-changes)

<img src="docs/assets/product/android-preparation-needs-review.webp" width="710" alt="On Android, a corrected recording is marked for review in its preparation, with actions to confirm the update and view the original.">

*In a separate Fold8 run, the correction flags the affected preparation item for review. View original is still available.* [Correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

## How we built it

The shared Rust Core [binds questions to the source revisions they read](crates/memoed-core/src/runtime/workflow.rs) so a host can withhold stale evidence. Originals, extracted text, and corrections have separate records. The [preparation logic](crates/memoed-core/src/runtime/prepare.rs) tracks which revised source a selection depends on, and the [Android preparation UI](apps/android/app/src/main/kotlin/co/twoweeks/memoed/PreparationView.kt) exposes the item that needs review.

Swift and Kotlin own the device UI and model calls. The Chrome extension uses Core through WebAssembly to [reopen a saved passage](apps/chrome/src/sidepanel.ts). These examples use separate captures and records.

<a href="docs/assets/product/shared-core-video-diagram.webp"><img src="docs/assets/product/shared-core-video-diagram.webp" alt="Presentation diagram connecting Android, iOS and Chrome to the shared Rust Core, with on-device and opt-in cloud routes below it."></a>

*01:55 · Presentation diagram of the shared Core and its local and cloud routes.* The budgets and crash recovery rules govern app execution. Provider charges follow the provider’s terms. [Full-size diagram](docs/assets/product/shared-core-video-diagram.webp)

## Firebase AI Logic and hybrid inference

Use local generation when the device and language support it. **Find evidence** and **Open original** work in Chrome without a model, so the saved guide remains useful during model setup. The release Companion uses [Firebase AI Logic in on-device mode](apps/companion/src/main.ts) with Chrome’s ready English model. A configured Android Debug build uses [Firebase AI Logic and Gemini Nano](adapters/android/sdk/src/main/kotlin/dev/memoed/core/FirebaseSdkPort.kt). iOS uses [Apple Foundation Models](adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift) on supported devices.

Where a configured cloud route is available, the [Core policy](crates/memoed-core/src/runtime/policy.rs) evaluates consent and capabilities before a request, and the [execution ledger](crates/memoed-core/src/runtime/ledger.rs) tracks attempts. Chrome’s [cloud page](apps/companion/src/cloud-main.ts) shows the question and passage before sending them, with account, App Check and authority checks. The configured [iOS Debug route](apps/ios/README.md#cloud-question-route-debug-only) asks separately for permission to send matching original text. Automatic photo and recording analysis has its own consent.

## Challenges

**Preserving what a correction changes.** Editing a transcription can make a previous preparation selection stale even though the source recording remains valid. The app stores the correction separately and tracks the revision each selection used. A user can review the affected selection while keeping access to the source.

**Keeping conflicting evidence visible.** A question about records that disagree can have useful sources outside the answer's primary focus. The Core was updated to retain sources it actually read when they form part of that disagreement. The app can show why the records differ and let the user inspect them.

**Keeping search useful when a model is unavailable.** Model access depends on the host and the model's readiness. The Chrome extension can still return a scoped extract and open its source when the Companion cannot generate. The interface keeps evidence retrieval separate from an AI answer.

## What we built

| Start here | What you can try with v0.1.0 |
| --- | --- |
| **Android** [APK setup](docs/user/getting-started.md#android) | Local capture and original lookup in a fresh ARM64 install. Installation and first launch were checked on an Android 16 emulator. [Device runs and SDK code](docs/evidence/README.md#android) |
| **iOS** [Source and simulator build](apps/ios/README.md#build-for-an-ios-simulator) | Build the local library and preparation flow. Use your own development provisioning for a device. [Simulator and configured iPhone runs](docs/evidence/README.md#ios) |
| **Chrome** [Carmel walkthrough](docs/demo/README.md#judge-walkthrough) | Save reading, generate with a ready English model, and reopen the highlighted original. Checked on Chrome 158 in a fresh profile without Google sign-in. [Model and cloud evidence](docs/evidence/README.md#chrome) |

[Demo walkthrough](docs/demo/README.md) · [Release evidence](docs/evidence/README.md) · [Development history](docs/development-history.md)

## What we learned

An answer only helps with preparation if the source is easy to reopen and the user can tell what they saved from what they experienced. A correction also needs a visible place to act. Keeping it beside the original gave us a way to surface that change in the preparation.

## What's next

Two questions remain for this experience. Can someone find the affected selection after correcting a note without guidance? Can a new installation explain why the on-device model is unavailable and still get the person to the source? Both can be checked by repeating the same travel task with a fresh profile.

## Built with

| Technology | Role |
| --- | --- |
| Rust and WebAssembly | Shared source, policy and output validation across hosts |
| Swift and Kotlin | Native capture, library, preparation and platform integration |
| TypeScript and Manifest V3 | Chrome extension and document Companion |
| Firebase AI Logic and App Check | Supported Gemini inference paths and cloud request verification |
| Node.js and Docker | Packaging and running the Memoed authority |

## Try it out

For a hands-on AI run, start with the [Chrome Carmel walkthrough](docs/demo/README.md#judge-walkthrough). For the preparation and correction flow, use the [mobile walkthrough](docs/demo/README.md#check-what-a-correction-changes) and the [Android and iOS setup](docs/user/getting-started.md). The [v0.1.0 release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) provides the Android APK and Chrome ZIPs. [Build from source](docs/build/README.md).

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Working with the source](CONTRIBUTING.md) · [Security](SECURITY.md)
