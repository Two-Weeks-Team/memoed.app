# Memoed

Plan your next trip with photos, recordings, and saved reading you can trace back to their originals.

[![MIT license](docs/assets/badges/mit-license.svg)](LICENSE) [![v0.1.0 preview](docs/assets/badges/v0.1.0-preview.svg)](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0)

[**Try the demo**](https://memoed.app/demo/) · **Search → Open original → Prepare & correct** · [Browser walkthrough](docs/demo/README.md#browser-walkthrough)

The room admits one visitor at a time. Search and originals work without AI. Answers require a ready on-device model in supported desktop Chrome.

<p>
  <a href="docs/assets/product/android-carmel-search.webp"><img src="docs/assets/product/android-carmel-search.webp" align="top" width="31%" alt="Android search results with View original and Add to preparation."></a>
  <a href="docs/assets/product/ios-add-to-preparation.webp"><img src="docs/assets/product/ios-add-to-preparation.webp" align="top" width="31%" alt="iOS preparation with selected Carmel trip notes."></a>
  <a href="docs/assets/product/chrome-save-coastal-reading.webp"><img src="docs/assets/product/chrome-save-coastal-reading.webp" align="top" width="31%" alt="Chrome saves a highlighted Gyeongpo passage as reading."></a>
</p>

[Android preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) · [iOS source and build](apps/ios/README.md) · [Chrome walkthrough](docs/demo/README.md#judge-walkthrough)

<img src="docs/assets/product/android-demo-scene.webp" width="560" alt="The presenter sits next to the Android demo, where Memoed finds a saved Carmel note about parking and shows the original and preparation actions.">

*01:14 · Android demo. A search for sunrise finds the saved Carmel note and shows how to reopen its source.* [Android run notes](docs/evidence/README.md#what-ran)

## Inspiration

Memoed is for people who travel often and draw on their own records and saved reading when planning a return.

In a 2001 observational study of how people saved web information, participants used several tools, and many participants' browser bookmarks gave them little context or reminder of why a page mattered. [Jones, Bruce and Dumais, CIKM 2001](https://www.microsoft.com/en-us/research/publication/keeping-found-things-found-web/)

A 2003 study brought previously seen personal information into one search index and found that time and people helped users retrieve it. [Dumais et al., SIGIR 2003](https://www.microsoft.com/en-us/research/publication/stuff-ive-seen-a-system-for-personal-information-retrieval-and-re-use/)

For the next trip, Memoed distinguishes personal notes from saved reading and takes you back to the source. A correction flags the affected preparation choice. Supported, configured builds can answer eligible questions on-device.

You’re returning to Carmel and choosing where to walk at dawn and where to stay. A guide, a dawn note, and a parking note can all sound like trip memories when they turn up together. Here’s how checking the sources changes your preparation.

| Decision | Before → after checking |
| --- | --- |
| Beach stop | A guide sounds like a visit → Open the guide and keep the beach as a reading suggestion. |
| Dawn route | “Try the south end” → Adding “past the tide pools” flags the selection for review. Reopen the original for the earlier wording. |
| Where to stay | Avoid the inn’s parking → The parking selection stays in the plan while you review dawn. |

[Carmel guide question](docs/demo/README.md#judge-walkthrough) · [Mobile correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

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

### A Carmel question you can verify

In a separate v0.1.0 Chrome trial without Google sign-in, we asked “What does the saved Carmel Beach guide say about morning walks?” The on-device model returned this answer.

> Reference with no confirmed visit: Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.

**Open original** reopened the saved guide and highlighted the same paragraph. You can check the wording yourself and see where the recommendation came from. [Original guide](https://memoed.app/samples/carmel-guide) · [Release receipt](https://github.com/Two-Weeks-Team/memoed.app/releases/download/v0.1.0/source-preview-manifest.json) · [Observation and source code](docs/evidence/README.md#chrome)

<p>
  <img src="docs/assets/product/android-carmel-search.webp" align="top" width="360" alt="Close view of the Android demo search, with View original and Add to preparation beside the saved Carmel note.">
  <img src="docs/assets/product/ios-add-to-preparation.webp" align="top" width="320" alt="The iOS Create preparation sheet shows selected travel notes for Carmel this weekend.">
</p>

*01:14 · Android search offers View original and Add to preparation. 00:47 · The iOS demo selects trip notes to bring along.* [Reopened Fold8 recording](docs/evidence/README.md#product-screens) · [Preparation walkthrough](docs/demo/README.md#check-what-a-correction-changes)

<img src="docs/assets/product/android-preparation-needs-review.webp" width="710" alt="On an Android emulator running the English v0.1.0 preview, the corrected dawn note shows Needs review, Review &amp; update, and View original.">

*Android v0.1.0 on an emulator. Correcting the dawn note marks only that selection **Needs review**. **View original** reopens the earlier wording, and the parking selection stays in the plan.* [Correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

## How we built it

The shared Rust Core [binds questions to the source revisions they read](crates/memoed-core/src/runtime/workflow.rs) so a host can withhold stale evidence. Originals, extracted text, and corrections have separate records. The [preparation logic](crates/memoed-core/src/runtime/prepare.rs) tracks which revised source a selection depends on, and the [Android preparation UI](apps/android/app/src/main/kotlin/co/twoweeks/memoed/PreparationView.kt) exposes the item that needs review.

Swift and Kotlin own the device UI and model calls. The Chrome extension uses Core through WebAssembly to [reopen a saved passage](apps/chrome/src/sidepanel.ts). These examples use separate captures and records.

<a href="docs/assets/product/shared-core-video-diagram.webp"><img src="docs/assets/product/shared-core-video-diagram.webp" alt="Presentation diagram connecting Android, iOS and Chrome to the shared Rust Core, with on-device and opt-in cloud routes below it."></a>

*01:55 · Presentation diagram of the shared Core and its local and cloud routes.* The budgets and crash recovery rules govern app execution. Provider charges follow the provider’s terms. [Full-size diagram](docs/assets/product/shared-core-video-diagram.webp)

## Firebase AI Logic and hybrid inference

- **When the device and model are ready, answer locally.** A configured Android Debug build used Gemini Nano 4 through Firebase AI Logic to plan questions about personal notes. On iOS, Apple Foundation Models runs locally and Firebase provides the Gemini adapter for the same session API. Chrome’s release ZIP generated an English on-device answer through Firebase AI Logic. In a separate run with Gemma 4 ready in Chrome, the public web demo answered one question and reopened the same synthetic Carmel note. [Chrome run evidence and model limits](docs/evidence/README.md#chrome) · [Chrome local Companion](apps/companion/src/main.ts) · [Android SDK port](adapters/android/sdk/src/main/kotlin/dev/memoed/core/FirebaseSdkPort.kt) · [Apple model port](adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift)
- **When a configured host has permission for the task, use cloud where needed.** A configured build can extract text from a photo or transcribe a recording after separate media consent, making the original searchable. Cloud questions require consent and App Check. The enrolled Chrome page shows the question and passage before you choose to send them. iOS Debug requires a separate opt-in for matching original text. [Media and question runs](docs/evidence/README.md#what-ran) · [Chrome cloud Companion](apps/companion/src/cloud-main.ts) · [iOS Debug setup](apps/ios/README.md#cloud-question-route-debug-only)
- **Keep private passages on the device.** A saved passage can include lodging details you only meant to keep for the trip. Chrome's on-device Companion keeps that passage on the device during generation. **Find evidence** and **Open original** still work when the model is unavailable. The Core checks capability and consent before a cloud request can start, then tracks attempts for permitted runs. The public on-device Chrome ZIP omits the cloud route. [On-device Companion page](apps/companion/index.html) · [Companion route check](apps/companion/src/main.ts) · [Core route policy](crates/memoed-core/src/runtime/policy.rs) · [Attempt ledger](crates/memoed-core/src/runtime/ledger.rs) · [Chrome source lookup](apps/chrome/src/sidepanel.ts)

**Recorded `PREFER_ON_DEVICE` runs.** An earlier configured Android APK used Nano 4 for a local typed plan (local 1, cloud 0). Memoed assembled the displayed answer from the verified originals. An enrolled Chrome rehearsal used a private App Check debug provider and disabled the Prompt API with `--disable-features=AIPromptAPI`. That run fell back to the cloud (local 0, cloud 1) and reopened the same original. [Hybrid run evidence, SDKs and limits](docs/evidence/README.md#recorded-firebase-hybrid-runs).

## Challenges

**Preserving what a correction changes.** Editing a transcription can make a previous preparation selection stale even though the source recording remains valid. The app stores the correction separately and tracks the revision each selection used. A user can review the affected selection while keeping access to the source.

**Keeping conflicting evidence visible.** A question about records that disagree can have useful sources outside the answer's primary focus. The Core was updated to retain sources it actually read when they form part of that disagreement. The app can show why the records differ and let the user inspect them.

**Keeping search useful when a model is unavailable.** Model access depends on the host and the model's readiness. The Chrome extension can still return a scoped extract and open its source when the Companion cannot generate. The interface keeps evidence retrieval separate from an AI answer.

## What we built

| Start here | What you can try |
| --- | --- |
| **Android** [APK setup](docs/user/getting-started.md#android) | Local capture and original lookup in the ARM64 preview APK. The APK ships without Firebase. AI requires a separately configured Debug build. Installation and first launch were checked on an Android 16 emulator. [Device runs and SDK code](docs/evidence/README.md#android) |
| **iOS** [Source and simulator build](apps/ios/README.md#build-for-an-ios-simulator) | Build the local library and preparation flow from source. Sign with your own development provisioning for an iPhone. There is no downloadable IPA. [Simulator and configured iPhone runs](docs/evidence/README.md#ios) |
| **Chrome on-device** [Carmel walkthrough](docs/demo/README.md#judge-walkthrough) | Save reading and reopen its highlighted original. Answers need supported desktop Chrome and a ready English model. The ZIP answered in a fresh Chrome 158 profile without Google sign-in. [Model and run evidence](docs/evidence/README.md#chrome) |
| **Chrome Cloud preview** [Setup and access conditions](docs/user/getting-started.md#chrome-cloud-preview) | The separate ZIP opens the consent screen. Cloud access depends on eligible sign-in, App Check, enrollment and consent. New-user sign-in and Cloud generation were unverified. |

All 20 keyword retrieval tasks in local Wrangler candidate `2e58dce` with Chrome 158 returned the expected originals, omitted the listed wrong sources and matched saved file hashes. The dawn correction flagged only the linked preparation choice. [Local search, original access and correction checks](docs/evidence/demo.md#search-and-original-access).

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

Open [Coastal journeys](https://memoed.app/demo/) to search 170 records, reopen originals and see which preparation choice changes after a correction. If the shared room is occupied, [open the independent workspace or run a separate Carmel room](docs/demo/README.md#run-coastal-journeys-in-your-browser). Supported desktop Chrome can also [answer a question on-device](docs/demo/README.md#optional-on-device-answer-in-the-browser-demo) once its model is ready. [Demo verification](docs/evidence/demo.md).

Start with the [Chrome Carmel walkthrough](docs/demo/README.md#judge-walkthrough) or the [mobile preparation and correction walkthrough](docs/demo/README.md#check-what-a-correction-changes). For model access, follow the [Android configured Debug](docs/user/getting-started.md#android), [iOS source and signing](docs/user/getting-started.md#ios), or [Chrome model setup](docs/user/getting-started.md#chrome-extension-and-companion). [Chrome Cloud preview and access requirements](docs/user/getting-started.md#chrome-cloud-preview). The [v0.1.0 release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) provides the Android APK and Chrome ZIPs. [Build from source](docs/build/README.md).

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Working with the source](CONTRIBUTING.md) · [Security](SECURITY.md)
