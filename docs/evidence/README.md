# Product verification records

These runs used synthetic travel records. They identify the build and setup that produced each result. The Carmel walkthrough uses its own example inputs.

## Product screens

These two captures show the original-media views from separate mobile runs on November 27, 2026. On Android, the view includes the playback control and the extracted text. On iOS, the view shows the synthetic photo above its extracted text.

<p>
  <img src="../assets/product/android-recording.png" width="320" alt="Fold8 Original screen displays a recording playback control and its extracted text about parking in Carmel.">
  <img src="../assets/product/ios-photo-original.png" width="260" alt="iPhone Original screen displays a synthetic host-message photo and the extracted text below it.">
</p>

The Android capture omits the device status bar. The [image manifest](../assets/product/manifest.json) records the crops, original frame hashes, and device captures.

- **Android.** [Android search at 01:14](../assets/product/android-carmel-search.webp), [Fold8 recording detail](../assets/product/android-reopened-recording.webp), and [preparation selection after correction](../assets/product/android-preparation-needs-review.webp). These show separate examples.
- **Chrome.** [Save coastal reading at 00:24](../assets/product/chrome-save-coastal-reading.webp) and [ask about the synthetic Carmel guide](../assets/product/chrome-reading.webp). The captures use different passages.
- **iOS.** [Select trip notes at 00:47](../assets/product/ios-add-to-preparation.webp) and [edit a correction at 01:30](../assets/product/ios-edit-carmel-note.webp). The [walkthrough](../demo/README.md#check-what-a-correction-changes) explains how to verify which selection needs review.
- [Shared Rust Core and local and cloud routes at 01:55](../assets/product/shared-core-video-diagram.webp) is an explanatory slide from the video.

## What ran

| Route | Observed result | Conditions and limits |
| --- | --- | --- |
| Android on-device | An earlier build answered three questions with Gemini Nano on device, checked originals and exercised one correction and its affected preparation. A later Core check answered one question, included four read sources and excluded one unread candidate. | The follow-up used `nano-v4-fast` with Firebase AI Logic 18.2.0 and the on-device preview SDK 16.0.0-beta08, and made zero cloud generations for that question. The installed Debug APK was configured for the device experiment. |
| iOS on-device | A later build answered two remaining questions with Apple Foundation Models on device and reopened the originals through local search. The Q1, preparation and correction steps come from an earlier build. | These observations cover individual steps across builds. They establish no direct question-citation tap or uninterrupted end-to-end session. |
| iOS Firebase cloud | A development-signed Debug app generated three answers with Firebase Apple SDK 13.2.0 and Gemini 3.5 Flash-Lite. The originals were reopened via local search, and three server receipts were reconciled. | The run included UI interruptions and an original recovery with no new SDK call. It used temporary G1 access, which has closed. Release has no cloud route. |
| Chrome Companion cloud | Three follow-up runs returned a grounded answer, reopened the passage and recorded a matching server receipt on each run. The first run in the batch before the follow-up generated an answer but failed to reopen the passage. | The recorded extension was loaded unpacked in Chrome 158.0.8127.38 with Firebase Web 13.3.0, AI 3.1.0 and App Check 0.13.1. Production App Check was in use. The three follow-ups selected Gemini 3.5 Flash-Lite in the cloud and made zero local generations. They used a previously enrolled profile, an earlier hosted Companion build and a private synthetic article. |

The two automatic-media sessions each completed extraction for a new photo and recording after the appropriate consent. The published screens preserve the extracted text shown by the app. The product stores corrections separately and carries the source revision into preparation. The tested preparation organized selected evidence, including the affected item after a correction.

## Match the build you install

The [source import point](https://github.com/Two-Weeks-Team/memoed.app/commit/680ec718e8324bddd3a005431f78fe43bbe22ab6) contains the retained product tree from the November 28 source freeze. The final source merge updated a private CI workflow and its internal dependency record, which were excluded from the import. The originating integration run passed nine required jobs. A macOS job timed out before the iOS unit tests started, leaving later UI checks unrun. A separate diagnostic run passed 101 iOS unit tests. The integration run closed with the macOS job failed.

Source-preview verification loaded the unpacked Chrome ZIP in an isolated Chromium profile with no AI call. The ARM64 Android Debug and unsigned Release APKs passed archive checks, and 93 Android JVM tests passed. The preview APKs' physical-device installation remains unverified. The earlier AI runs above used configured device or browser builds.

The [v0.1.0 release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) packages the following verified paths:

| Package or check | Observed result |
| --- | --- |
| Chrome on-device ZIP, SHA-256 prefix `7045eac9` | A fresh Chrome 158.0.8127.38 profile on macOS prepared the English model, answered the Carmel Beach question and reopened the highlighted original. Generation used Chrome's local model without Google sign-in. The existing static Companion delivered the page. |
| Android ARM64 release APK | The signed APK installed and displayed Capture on a fresh Android 16 ARM64 emulator. Four selected instrumentation tests used a separate Debug package. |
| iOS source | The simulator passed 101 unit tests and one selected save, preparation, correction and relaunch scenario. The iPhoneOS Release build was unsigned. The iPhoneOS Debug build passed verification with a development signature and existing provisioning profile. Device installation requires your own provisioning. This release offers iOS source and build instructions. |
| Public-source checks run before publication | The [previously verified main run](https://github.com/Two-Weeks-Team/memoed.app/actions/runs/46107918725) passed Rust Core, Extension and Companion, and Authority contracts on the project's Windows WSL runner. The release manifest links the final tagged source, final check run and exact package inputs. |

Use the source tag and release checksums to identify each download. The [reviewer support issue](https://github.com/Two-Weeks-Team/memoed.app/issues/1) tracks the verified on-device path. The Hosting maintainer and recovery contact for the review period are pending assignment. Direct mobile citation taps were outside the recorded device runs.

[Carmel walkthrough](../demo/README.md) · [Access and setup](../user/getting-started.md) · [Build instructions](../build/README.md)
