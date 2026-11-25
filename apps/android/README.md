# Memoed for Android

On Android 13 and later, you can set the app language under **Settings → Apps → Memoed → Language**. Choose **English**, **한국어**, or the system default.

The Android Views app opens Capture, Memories, and Preparation in English and Korean. Fresh launcher starts open Capture by default, while rotation, OS activity restoration, and external camera returns preserve the active tab and context through `savedInstanceState` without losing saved memories or plans. Capture saves notes and saved reading excerpts through the protected local Store, searches them with scope filters through Rust Core, saves text and voice questions locally, opens verified originals, and lets the user correct records that have text content. A correction preserves the untouched original and marks only dependent preparations for review, keeping named preparation plans and legacy preparations separate.

Capture also opens the system camera for photos and videos (falling back to Android's Photo Picker or Documents picker when unavailable), imports one photo or video at a time from the library, and records audio while Capture is in the foreground. It requests microphone permission only when recording or voice-question capture starts. Media originals up to 16 MiB are stored locally without fabricated analysis or uploads; open the original from Capture, the chronological Memories feed, or Preparation to inspect the photo or play the original audio or video. This build records up to about 8 minutes 44 seconds of 16 kHz mono PCM. Switching away stops recording. Completed one-second checkpoints survive process death; after reopening the app, Memoed saves the bytes that reached the Store without turning the microphone back on.

The release application ID is `co.twoweeks.memoedagent`. Android requires each segment of an application ID to start with a letter. The Kotlin namespace stays `co.twoweeks.memoed`. Debug installs as `co.twoweeks.memoedagent.debug`, separately from the UI preparation and Core proof apps. [Android application IDs](https://developer.android.com/build/configure-app-module#set_the_application_id)

## Build

Use JDK 17, Android SDK 37 and Build Tools 36.0.0. The wrapper pins Gradle 9.9.1. The project pins AGP 9.5.1, Kotlin 2.4.21 and Android NDK 30.0.16248370. The Store and Firebase port are Gradle project dependencies. Firebase AI Logic 18.2.0 is stable and Firebase AI Logic On-Device 16.0.0-beta08 is a preview dependency. [AGP 9.5](https://developer.android.com/build/releases/gradle-plugin) · [Android NDK](https://developer.android.com/ndk/downloads) · [Firebase release notes](https://firebase.google.com/support/release-notes/android)

From the repository root, build the API 26 ARM64 JNI library with Rust 1.100.0, then package the Android app.

```sh
export MEMOED_NDK_HOME="/path/to/android-sdk/ndk/30.0.16248370"
bash scripts/core/build_android.sh
bash apps/android/gradlew -p apps/android --no-daemon --dependency-verification strict \
  :app:assembleDebug :app:assembleRelease :app:assembleDebugAndroidTest :app:testDebugUnitTest
```

The package task verifies the device JNI against the current Core inputs before staging it. The product does not need Google Services configuration or a Firebase account for the local note path.

## Instrumentation

On an owned ARM64 Android test target, install the product Debug and Debug AndroidTest APKs. Use synthetic data for the navigation and product journey tests.

```sh
adb -s "$MEMOED_TEST_DEVICE" shell am instrument -w -r \
  -e expectedLanguage ko -e fontScale 2.0 \
  -e class co.twoweeks.memoed.FirstValueJourneyTest \
  co.twoweeks.memoedagent.debug.test/co.twoweeks.memoed.NavigationTestRunner
```

See [Acceptance.md](Acceptance.md) for the platform evidence and pending parts of M2-02.

For OS-level media checks on an owned device, place synthetic photo/video files in its media library. Cancel the picker once, then import each file; remove the fixture from the device library and reopen the original from Memories after `adb shell am force-stop co.twoweeks.memoedagent.debug` and a fresh launch. Deny the microphone once, then grant it and record for a few seconds. Repeat, pressing Home during the recording, and verify that captured audio plays after returning. Repeat once more and use `adb shell pm revoke co.twoweeks.memoedagent.debug android.permission.RECORD_AUDIO` after several checkpoints; relaunch and play the recovered original without granting microphone access again. Use a second run with force-stop during recording to verify process-death recovery separately. These checks do not certify the recording cap, real hardware interruption, or cloud/SDK paths.

## Server authority, sign-in and Sync (M4-01, debug entry points)

These paths talk to the Memoed server (`https://api.memoed.app`, contract in the server's `deploy/server/README.md`). They have no UI in the product screens yet; debug builds expose them through two adb-started activities.

- **Production Firebase config (local only).** Copy the submission project's config into the app before a debug build and remove it afterwards. Never commit it (`google-services.json` is ignored); the product APK check rejects packaged Firebase strings.

  ```sh
  install -m 600 ~/.config/memoed/firebase/memoed-app-20261125/google-services.json apps/android/app/google-services.json
  bash apps/android/gradlew -p apps/android --no-daemon --dependency-verification strict :app:assembleDebug
  rm apps/android/app/google-services.json
  ```

  The build reads it for the debug variant only. A Web OAuth client (`client_type` 3) in the file becomes `default_web_client_id`; Firebase adds that client only after the Google provider is enabled and the app's SHA-1 is registered.
- **App Check.** Debug builds use the App Check debug provider (`src/debug`, `firebase-appcheck-debug`), release builds Play Integrity (`src/release`). The debug provider logs a debug secret on first use; register it under App Check → the Android debug app → Manage debug tokens, then delete it after judging (ai-boundary §8).
- **Google sign-in** (`AccountSignIn.kt`): Credential Manager, then Firebase Auth with the Google ID token. Without a Web OAuth client it refuses with `OAUTH_CLIENT_MISSING`; without a Firebase config, `FIREBASE_NOT_CONFIGURED`.
- **Key Attestation enrollment** (`AndroidEnrollment.kt`): challenge → Keystore EC P-256 key with that attestation challenge → `register_android_device` → registration file (schema version 2, `authorityOrigin` `https://api.memoed.app`).
- **Signed question receipts** (`AndroidQuestionReceipt.kt`): every `question_verify_*` command carries `deviceReceipt`, signed with the enrolled key; `receiptSha256` is its SHA-256. `AndroidQuestionReceiptTest` and `tests/question-receipt-vector.test.mjs` check the same Kotlin-generated vector on both sides (the Node test imports the server's `android-receipt.mjs`; set `MEMOED_SERVER_SRC` to a server tree that has it).
- **Sync** (`SyncClient.kt`, `SyncContinuation.kt`): device registration with a Keystore-sealed device secret, Core selected-Sync (`source_transfer_*` with purpose `sync`, `source_sync_receive`) connected to `/v0/sync` and `/v0/sync-original`. Only note originals (`text/plain`) can be attached; the received projection is kept in the component's own files, not yet shown in the product UI.

```sh
P=co.twoweeks.memoedagent.debug
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.EnrollmentActivity --es workspaceId <id>
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action register
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action send \
  --es scopeId <id> --es recipientDeviceId <other device>
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action receive \
  --es scopeId <id> --es senderDeviceId <sending device>
adb shell run-as $P cat files/m401-debug/<enrollment|sync-ACTION>.json
```

Before the server is deployed, add `--es mode emulator --ei serverPort 22630 --ei authPort 29099 --es firebaseAppId 1:000000000000:android:0000000000000000` to use the local synthetic authority (`tools/m401-local-authority.mjs`, server modules on the Auth and Firestore emulators, synthetic Google account and App Check token) through `adb reverse tcp:22630 tcp:22630` and `adb reverse tcp:29099 tcp:29099`. Enrollment there still verifies the device's real attestation chain against Google's roots, so it needs the debug package and its signing certificate SHA-256 (`--signing-cert-sha256`).
