# Product verification records

These runs used synthetic travel records. They identify the build and setup that produced each result. The Carmel walkthrough uses its own example inputs.

## Product screens

These two captures show the original-media views from separate mobile runs on November 27, 2026. Both use Korean app controls. The synthetic recording transcript and the text in the synthetic photo are in English.

<p>
  <img src="../assets/product/android-recording.png" width="320" alt="Fold8 Original screen displays a recording playback control and its extracted text about parking in Carmel.">
  <img src="../assets/product/ios-photo-original.png" width="260" alt="iPhone Original screen displays a synthetic host-message photo and the extracted text below it.">
</p>

- **Android labels.** Original (원본), Saved text (저장한 글), Stored on this device (이 기기에 보관), Local audio original (로컬 음성 원본), Add to preparation (준비에 담기), and Correct (정정).
- **iOS labels.** Original (원본), Done (완료), and Use in preparation (준비에 쓰기).

The Android capture omits the device status bar. The [image manifest](../assets/product/manifest.json) records the crops, original frame hashes, and device captures.

- **Android.** [Android search at 01:14](../assets/product/android-carmel-search.webp) and [Fold8 recording detail with Korean controls](../assets/product/android-reopened-recording.webp) are separate examples. The [English preparation review screen](../assets/product/android-preparation-needs-review.webp) comes from an offline Android 16 emulator running the public v0.1.0 APK.
- **Chrome.** [Save coastal reading at 00:24](../assets/product/chrome-save-coastal-reading.webp) and [ask about the synthetic Carmel guide](../assets/product/chrome-reading.webp). The captures use different passages.
- **Video question and original.** [Source-choice illustration at 00:37](../assets/product/video-question-source-choices.webp) and [iOS imported-video Original sheet at 00:43](../assets/product/ios-video-original-sheet.webp). The cut illustrates the source distinction and shows an original action.
- **iOS.** [Select trip notes at 00:47](../assets/product/ios-add-to-preparation.webp) and [edit a correction at 01:30](../assets/product/ios-edit-carmel-note.webp). The [walkthrough](../demo/README.md#check-what-a-correction-changes) explains how to verify which selection needs review.
- [Shared Rust Core and local and cloud routes at 01:55](../assets/product/shared-core-video-diagram.webp) is an explanatory slide from the video.

## What ran

**Browser walkthrough.** On November 29, 2026, an isolated Chrome 158 browser exercised the public `eef85bc` demo through its controls without preparing a model or asking it a question. The guide remained **Fictional saved reading** after adding it to preparation, and its result excerpt matched the opened original and saved file. Correcting the dawn note flagged only **Choose the dawn route**. The parking choice, guide choice and saved dawn original were unchanged, and **Review & update** accepted the corrected wording for the dawn choice. This automated check exercised the product interface. [Reproduce the browser walkthrough](../demo/README.md#browser-walkthrough).

### Android

- **Public APK.** The signed, fresh-install ARM64 preview installed and opened Capture on an Android 16 emulator. In a separate offline run of that APK, correcting the dawn note flagged one of two preparation selections. The parking note stayed in the plan, and **View original** reopened the earlier dawn wording. The preview ships without Firebase configuration. [APK setup](../user/getting-started.md#android) · [Build and configure Debug](../../apps/android/README.md#build).
- **Configured physical runs.** On a Fold8, Firebase AI Logic for Android 18.2.0 with on-device SDK 16.0.0-beta08 used `nano-v4-fast` to produce a typed plan for three questions. The app assembled the displayed answer from the checked source material. The run also opened originals and reviewed the changed preparation selection. A later build included all four conflicting originals it read and excluded the unread source. The later question made zero cloud generations. Its product debug APK and JNI fingerprints appear below. The SDK path checked the selected AICore model and confirmed on-device provenance. [Local and cloud SDK port](../../adapters/android/sdk/src/main/kotlin/dev/memoed/core/FirebaseSdkPort.kt) · [Preparation review UI](../../apps/android/app/src/main/kotlin/co/twoweeks/memoed/PreparationView.kt).

### iOS

- **Public source.** Build the local library, originals, and preparation flow with Xcode. The verified release-source simulator run used iOS 27.0 and covered save, preparation, correction and relaunch. A device build requires your own development provisioning. [Simulator and device build](../../apps/ios/README.md#build-for-an-ios-simulator).
- **Configured physical runs.** A later iPhone build ran two questions with Apple Foundation Models and reopened the originals through local search. In a separate Debug run, Firebase Apple SDK 13.2.0 with Gemini 3.5 Flash-Lite returned three answers. The originals were reopened via local search and three server receipts reconciled. That run had UI interruptions and used temporary G1 enrollment that has closed. The public Release build has no cloud question route. [Apple model port](../../adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift) · [Firebase adapter](../../adapters/swift/sdk/Sources/MemoedFirebase/FirebaseSdkPort.swift) · [Debug cloud setup](../../apps/ios/README.md#cloud-question-route-debug-only).

### Chrome

- **Earlier public on-device ZIP run.** On macOS Chrome 158.0.8127.38, a fresh signed-out profile prepared the English model and generated a Carmel reply that classified the passage as a reference with no confirmed visit. **Open original** highlighted the same saved paragraph. The package uses Firebase Web 13.3.0 and AI Logic 3.1.0 with Chrome’s on-device model. The existing HTTPS Companion serves the page. The run proves local inference and original return. Gemini Nano 4 is the Chrome target. The active model generation in this ZIP run remains unknown. A separate isolated run enabled the official Gemma 4 flag. Preparation remained pending after 240 seconds and, after reopening with the delivered manifest component, a second 105-second check. The first broker read had no performance class, a manifest that had not loaded, and no active model. That run made zero prompts. [Walkthrough](../demo/README.md#judge-walkthrough) · [Local Companion](../../apps/companion/src/main.ts) · [Model preparation](../../apps/companion/src/device-model.ts) · [Release receipt](https://github.com/Two-Weeks-Team/memoed.app/releases/download/v0.1.0/source-preview-manifest.json).
- **Gemma 4 in the v0.1.0 on-device ZIP.** On November 29, 2026 (KST), Chrome 158.0.8127.38 reused a prepared Gemma 4 environment. Before the English question, Broker State showed the ready `gemma4_component` `2026.11.3.1140`, the GPU model and an available Prompt API use case. A second read after the answer showed the same values on the original page, without a reload or independent freshness check. **Find evidence** showed no exact keyword match for the full question. **Review the reading for Companion** offered the complete saved passage. The HTTPS Companion returned a local answer identifying it as a reference with no confirmed visit. **Open original** highlighted the same passage from the [synthetic Carmel Beach guide](https://memoed.app/samples/carmel-guide). The Firebase AI Logic `ONLY_ON_DEVICE` path accepted local inference and zero cloud generations for this run. The page observed one native prompt call. The SDK’s returned model version was not recorded. [Run summary](chrome-zip-gemma4-summary.json) · [Reopened original](../assets/product/chrome-zip-gemma4-reopened-original.png) · [Local result gate](../../apps/companion/src/chrome-goal-run.ts).
- **Earlier enrolled cloud run.** A separate configured profile used Gemini 3.5 Flash-Lite, Firebase Web 13.3.0, AI Logic 3.1.0 and App Check 0.13.1. Three follow-up calls each returned an answer, reopened its saved passage and recorded a matching server receipt. The first call before the follow-ups failed to reopen the passage. The run used a different saved article and earlier hosted Companion. Cloud requires eligible sign-in, enrollment, App Check and consent. [Cloud Companion and SDK entry](../../apps/companion/src/cloud-main.ts).
- **Cloud preview.** The [separate prerelease](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview) opened the live HTTPS consent screen for a synthetic Carmel passage. The first consent could be declined, the second checkbox gated sending, and cancelling before sending preserved **Open original** for the same passage. New-user Google sign-in, App Check, authority enrollment and Cloud generation were not run. The [browser demo](demo.md#on-device-answer-in-the-demo) verifies a separate signed-out local answer. [Preview setup](../user/getting-started.md#chrome-cloud-preview).

- **Gemma 4 in the public web demo.** On November 29, 2026 (KST), Chrome 158.0.8127.38 showed the ready `gemma4_component` asset at version `2026.11.3.1140` and its GPU model in Broker State before the question. The public demo used its existing Firebase Web 13.3.0 and AI Logic 3.1.0 local path to display one on-device answer about the synthetic Dawn at Carmel note. **View answer’s original** reopened the same note (SHA-256 `82447763fbc0bca6bd723353dd9aa224b3aa535609a0927193a8fa526a835e33`). After the answer and session cleanup, a second read showed the same values on the original Broker State page, without a reload or independent freshness check. The response model version was not observed. The final native prompt counter and post-answer broker event log dump were not saved. This run used the web demo. [Product capture](../assets/product/chrome-gemma4-demo-answer.png).

![The public Cloud Companion shows the synthetic Carmel question and passage, with its consent choices and the Stop question button.](../assets/product/chrome-cloud-preview-consent.png)

*Cloud preview consent screen with synthetic input. The check stopped before sending.*

Separately configured Android and iOS media runs each extracted text from one new photo and one new recording after automatic-media consent. These are media results. The Android Nano 4 question receipt above is on-device. The iOS and Chrome cloud-question receipts cover their separately enrolled runs. [Cloud build and enrollment conditions](../user/getting-started.md#cloud-questions). The [original-media screens](#product-screens) show what the user could reopen. Those extraction runs, the iOS originals opened through search, and Chrome’s highlighted-original trial exercise different paths.

## Recorded Firebase hybrid runs

These November 27, 2026 runs used Firebase AI Logic's `PREFER_ON_DEVICE` mode under different conditions. The [allowlisted summary](firebase-hybrid-summary.json) is a new extract from four historical records and includes their SHA-256 hashes. Its private source revisions identify provenance. The public code links below show where to inspect the implementation in this repository. [Firebase Android modes](https://firebase.google.com/docs/ai-logic/hybrid/android/configuration-options) · [Firebase Web modes](https://firebase.google.com/docs/ai-logic/hybrid/web/configuration-options).

### Android chose its on-device model

A configured Android APK (SHA-256 prefix `33470185`, source `16323a5`, integrated main `99c890f`) ran one normal product question. The selection was `prefer_on_device` on the `official_hybrid` route with cloud consent enabled. The SDK trace recorded Firebase AI Logic 18.2.0 with on-device 16.0.0-beta08 and model ID `nano-v4-fast`. The ledger recorded one logical call, one local result, zero cloud results, one committed call and zero unknowns.

Nano 4 produced the typed plan. Memoed assembled the words shown to the user from verified originals (`deterministic_template`). This result applies to the earlier configured build. The public preview APK ships without Firebase. Natural Android cloud fallback and the full Android route matrix were untested in this record. [Public Android SDK port](../../adapters/android/sdk/src/main/kotlin/dev/memoed/core/FirebaseSdkPort.kt) · [Public APK and setup](../user/getting-started.md#android).

### Chrome fell back under forced API absence

An enrolled Chrome 158.0.8127.38 rehearsal used a private official App Check debug provider and forced Prompt API absence with `--disable-features=AIPromptAPI`. The web source was `740bb5e`. Its lockfile pins Firebase Web 13.3.0, AI Logic 3.1.0 and App Check 0.13.1. Requested and selected modes were `prefer_on_device`. The SDK recorded `api_missing`, `fallbackObserved: true`, settled `in_cloud` provenance and `grounded_evidence`. The synthetic English reference reopened in the extension. The recorded model field was null.

The WebCrypto-signed requester receipt and server ledger recorded completion, one charged attempt, one charged cloud attempt, zero local and one cloud result. These counters are Memoed’s attempt accounting. Provider billing was unmeasured. Chrome NetLog recorded **four AI-related requests**, including **one generation request**. The raw capture was kept private.

The rehearsal recorded three successful debug exchanges and HTTP 200 on registration revocation. Production attestation, natural model unavailability in default Chrome, returned model SKU verification, the full route matrix and sealed submission acceptance were untested. The public Cloud preview's new-user sign-in, App Check, enrollment and generation remain unverified. The earlier enrolled Cloud run and the public on-device Web Demo above are separate observations. [Public Web SDK port](../../adapters/web/firebase-port.mjs) · [Public Cloud flow](../../apps/companion/src/cloud-main.ts) · [Cloud preview conditions](../user/getting-started.md#chrome-cloud-preview).

## Match the build you install

The [source import point](https://github.com/Two-Weeks-Team/memoed.app/commit/680ec718e8324bddd3a005431f78fe43bbe22ab6) contains the retained product tree from the November 28 source freeze. The final source merge updated a private CI workflow and its internal dependency record, which were excluded from the import. The originating integration run passed nine required jobs. A macOS job timed out before the iOS unit tests started, leaving later UI checks unrun. A separate diagnostic run passed 101 iOS unit tests. The integration run closed with the macOS job failed.

Source-preview verification loaded the unpacked Chrome ZIP in an isolated Chromium profile with no AI call. The ARM64 Android Debug and unsigned Release APKs passed archive checks, and 93 Android JVM tests passed. The preview APKs' physical-device installation remains unverified. The earlier AI runs above used configured device or browser builds.

The [release manifest](https://github.com/Two-Weeks-Team/memoed.app/releases/download/v0.1.0/source-preview-manifest.json) links the build inputs and tagged source. The following fingerprints identify distinct artifacts. The configured physical-device binaries are evidence records. Only the listed release assets are distributed publicly.

| Package or check | Observed result |
| --- | --- |
| Chrome on-device ZIP, SHA-256 prefix `7045eac9` | A fresh Chrome 158.0.8127.38 profile on macOS prepared the English model, answered the Carmel Beach question and reopened the highlighted original. Generation used Chrome's local model without Google sign-in. The existing static Companion delivered the page. |
| Public Android ARM64 APK, SHA-256 `809954a9dd8431feaaee1b4e2cb816180c32ac091b95ef4e26bc290fa891f9f9` | The signed Firebase-free APK installed and displayed Capture on an Android 16 ARM64 emulator. Four selected instrumentation tests used a separate Debug package. |
| Configured Fold8 Debug, APK SHA-256 `c2146d848b5c9b086f4843b91a0d832460c2777b1274b8cd1511364b2497faf0` | Retained product source snapshot `8df36c4`, JNI SHA-256 `39c025b5d2cc6268be69ebf352f1941ac1b374a2f6c5f69f9e0fda0adf815635`. One separate question ran on `nano-v4-fast` via Firebase AI Logic 18.2.0 and On-Device 16.0.0-beta08. |
| iOS source | The simulator passed 101 unit tests and one selected save, preparation, correction and relaunch scenario. The iPhoneOS Release build was unsigned. The release-source iPhoneOS Debug executable SHA-256 `9f71de387ebfebcf980e906c6269c161dd012102348834326587e4460b44e6fc` passed development-signature verification with an existing profile. iOS is offered as source. Device installation requires your own provisioning. |
| Configured iPhone Debug | Retained product source snapshot `8df36c4`, executable SHA-256 `52dc4fc52d55a6a022125c4dac04d2dbc322c615336c5de8d3d64785ac1fe579`, native binary SHA-256 `1810e8a3ed65b54c2e6ffa3f994e70f450661fe70d58ba00e3666897dc0e8beb`. The same product executable served the two local questions and the separate three Cloud questions. |
| Public-source checks run before publication | The [v0.1.0 source check run](https://api.github.com/repos/Two-Weeks-Team/memoed.app/actions/runs/46114275511) passed Rust Core, Extension and Companion, and Authority contracts on the project's Windows WSL runner. The release manifest links the final tagged source, final check run and exact package inputs. |

Use the source tag and release checksums to identify each download. The [reviewer support issue](https://github.com/Two-Weeks-Team/memoed.app/issues/1) tracks the verified on-device path. The [operations handoff](../build/operations-handoff.md) records the confirmed review-period owner and recovery scope. Direct mobile citation taps were outside the recorded device runs.

[Carmel walkthrough](../demo/README.md) · [Access and setup](../user/getting-started.md) · [Build instructions](../build/README.md)
