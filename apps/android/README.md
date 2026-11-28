# Memoed for Android

On Android 13 and later, you can set the app language under **Settings → Apps → Memoed → Language**. Choose **English**, **한국어**, or the system default.

The Android Views app opens Capture, Memories, and Preparation in English and Korean. Fresh launcher starts open Capture by default, while rotation, OS activity restoration, and external camera returns preserve the active tab and context through `savedInstanceState` without losing saved memories or plans. Capture saves notes and saved reading excerpts through the protected local Store, searches them with scope filters through Rust Core, saves text and voice questions locally, opens verified originals, and lets the user correct records that have text content. A correction preserves the untouched original and marks only dependent preparations for review, keeping named preparation plans and legacy preparations separate.

Capture also opens the system camera for photos and videos (falling back to Android's Photo Picker or Documents picker when unavailable), imports one photo or video at a time from the library, and records audio while Capture is in the foreground. It requests microphone permission only when recording or voice-question capture starts. Media originals up to 16 MiB are stored locally without fabricated analysis or uploads; open the original from Capture, the chronological Memories feed, or Preparation to inspect the photo or play the original audio or video. This build records up to about 8 minutes 44 seconds of 16 kHz mono PCM. Switching away stops recording. Completed one-second checkpoints survive process death; after reopening the app, Memoed saves the bytes that reached the Store without turning the microphone back on.

New supported photos and recordings are saved before automatic analysis. The first automatic-media purpose choice explains the current original and future new originals. It changes only automatic media; separate Cloud AI permission must also be ON, and analysis waits while it is OFF. Later eligible saves use the existing bounded Capture route without another Analyse tap. Sync and Share remain independent. OFF-period originals are not uploaded after a later enablement, and existing failed or interrupted analysis runs are not automatically submitted again. A temporary failure before any durable analysis run remains waiting for a condition change; a recorded or unreadable run is not automatically retried. The original stays saved. Explicit per-original analysis remains available where the existing run policy permits recovery.

The release application ID is `co.twoweeks.memoedagent`. Android requires each segment of an application ID to start with a letter. The Kotlin namespace stays `co.twoweeks.memoed`. Debug installs as `co.twoweeks.memoedagent.debug`, separately from the UI preparation and Core proof apps. [Android application IDs](https://developer.android.com/build/configure-app-module#set_the_application_id)

## Build

Use JDK 17, Android SDK 37 and Build Tools 36.0.0. The wrapper pins Gradle 9.9.1. The project pins AGP 9.5.1, Kotlin 2.4.21 and Android NDK 30.0.16248370. The Store and Firebase port are Gradle project dependencies. Firebase AI Logic 18.2.0 is stable and Firebase AI Logic On-Device 16.0.0-beta08 is a preview dependency. On-device question plans go through Firebase AI Logic only: the app builds a `GenerativeModel` with `OnDeviceConfig(InferenceMode.ONLY_ON_DEVICE)` and calls `countTokens` and `generateObject` with a schema generated from `@Generable` classes by `firebase-ai-ksp-processor` 17.0.0. The app calls no ML Kit API; ML Kit GenAI is only a transitive dependency of Firebase AI Logic On-Device. [AGP 9.5](https://developer.android.com/build/releases/gradle-plugin) · [Android NDK](https://developer.android.com/ndk/downloads) · [Firebase release notes](https://firebase.google.com/support/release-notes/android)

From the repository root, build the API 26 ARM64 JNI library with Rust 1.100.0, then package the Android app.

```sh
rustup target add --toolchain 1.100.0 aarch64-linux-android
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

To check the on-device model on an owned phone without touching the app's data (isolated test Store, synthetic note, no Cloud AI consent):

```sh
adb -s "$MEMOED_TEST_DEVICE" shell am instrument -w -r -e firebaseOnDeviceProbe true \
  -e class 'co.twoweeks.memoed.FirstValueJourneyTest#testOptInFirebaseOnDeviceStatus' \
  co.twoweeks.memoedagent.debug.test/co.twoweeks.memoed.NavigationTestRunner
adb -s "$MEMOED_TEST_DEVICE" logcat -d -s MemoedFirebaseOnDevice:I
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
- **Google sign-in** (`AccountSignIn.kt`): Credential Manager, then Firebase Auth with the Google ID token. Each sign-in uses a fresh nonce: the Google option carries its SHA-256 (hex), the token's `nonce` claim is checked against it, and Firebase receives the raw nonce. Without a Web OAuth client it refuses with `OAUTH_CLIENT_MISSING`; without a Firebase config, `FIREBASE_NOT_CONFIGURED`.
- **Key Attestation enrollment** (`AndroidEnrollment.kt`): challenge → Keystore EC P-256 key with that attestation challenge → `register_android_device` → registration file (schema version 2, `authorityOrigin` `https://api.memoed.app`). If a step fails, the new key is deleted and the registration file is put back as it was. After a successful replacement (`--ez replace true`) the previous session's key is deleted.
- **Signed question receipts** (`AndroidQuestionReceipt.kt`): every `question_verify_*` command carries `deviceReceipt`, signed with the enrolled key; `receiptSha256` is its SHA-256. Its `observedAtMs` comes from the server clock bound of the session's latest device challenge, not from the device clock; the server accepts ±30 s. `AndroidQuestionReceiptTest` and `tests/question-receipt-vector.test.mjs` check the same Kotlin-generated vector on both sides (the Node test imports the server's `android-receipt.mjs`; set `MEMOED_SERVER_SRC` to a server tree that has it).
- **Sync** (`SyncClient.kt`, `SyncContinuation.kt`): device registration with a Keystore-sealed device secret, Core selected-Sync (`source_transfer_*` with purpose `sync`, `source_sync_receive`) connected to `/v0/sync` and `/v0/sync-original`. Only note originals (`text/plain`) can be attached; the received projection is kept in the component's own files, not yet shown in the product UI.
  - **Device registrations.** Each (account, workspace) has its own registration file and Keystore key, so another account or workspace never replaces a secret. If a registration exists but cannot be opened (damaged file, lost Keystore key), Sync fails with `SYNC_DEVICE_KEY_MISSING`, `SYNC_DEVICE_UNSEAL` or `SYNC_DEVICE_FILE` and does not register a new device. Recovery is described under **Device secret recovery**.
  - **Receiving.** After each apply, original copies that no installed projection names any more are deleted. A 403 `authority_denied` for a scope this device has installed is treated as a revocation (server README, "30일 넘게 오프라인이던 수신 기기"), and the scope's projection and original copies are deleted. The result is the state `revoked`. A wrong device secret also yields 403. In that case the deleted copies can be received again after the secret is recovered. The receive window uses the server's `observedAtMs` and the device's monotonic clock, not its wall clock. A device whose clock is off still receives, as long as the request and its processing take at most 5 s.
  - **Sending and resuming.** The Core's dispatch (effect ID, payload, attachment digests) is kept in a no-backup outbox until the original is active. The plain-text copies the Core asks for are deleted when `send` returns or fails. If a send fails after the dispatch, call `send` again with the same scope, recipient and note. It skips the Core run and repeats only the unfinished steps (`sync_approve`, `sync_publish`, upload, `sync_activate_original`). The server treats a repeated approval or publication with the same effect and payload as the same request, and it accepts the upload again while the original is `pending`, `uploaded` or `active`. Limits: the outbox keeps the payload (note text) in plain text in no-backup storage until the send completes or Sync data is cleared. A resumed send has no Core run, so it does not advance the Core's `sync_committed` phase again; `phase` reports the phase reached earlier, or `resumed`. A failed upload starts the server's 60 s upload cool-down (`rate_limited`), so wait before resuming. When the server refuses the scope for good (`stale_authority`, `scope_conflict`, `sync_commit_conflict`, `sync_original_mismatch`), or a resume names a different recipient or note (`SYNC_OUTBOX_CONFLICT`), the outbox entry is deleted. `send` then fails with `OutboxDiscarded`, which carries the code; send again with a new scope ID. `sync_quota_exceeded` keeps the entry: free quota (revoke a device or scope, delete originals), then resume the same send. `discardOutbox(workspaceId, scopeId)` drops an entry on request. Entries not saved for 24 hours (`savedAtMs`), temporary files a crash left behind, and plain-text copies are removed when the device next sends or receives.
  - **Accounts.** Received projections and outbox entries belong to one account. When another account uses Sync on the device, the previous account's received data and outbox are deleted, but its sealed device secrets are kept. `signout` deletes all Sync data and secrets and then signs out. It can also revoke the account's devices on the server first.
  - **Known limits.**
    - A 403 `authority_denied` on receive cannot tell a revoked scope from a wrong device secret. Both delete the installed scope's copies (see **Receiving**).
    - Registration and local-file locks belong to one `SyncClient` or `SyncContinuation` instance. Callers must share one instance per process; two instances can still race.
    - `signout --ez revokeDevices true` revokes only registrations in the per-account files. A legacy single-slot file (`memoed-sync-device-v1.json`) that was never migrated is deleted locally but not revoked on the server.
    - The debug `receipt` probe stamps `observedAtMs` with the device clock. It has no challenge to take a server time from. Product receipts use the server clock bound.
    - The Google sign-in nonce has not been checked on a device or against Firebase yet. Only the local hashing and claim parsing are unit-tested.
  - **Device secret recovery.** The server returns a device secret only once. If `sync_rotate_device_secret` succeeds on the server but its reply is lost, or the new secret cannot be stored, the stored secret no longer matches. Every Sync request then fails with 403 `authority_denied`. To recover, sign in with Google again and call `sync_rotate_device_secret` within 5 minutes (`recentLoginSeconds`); the server then rotates without the old secret. If that fails, revoke the device (`signout --ez revokeDevices true`, or `sync_revoke_device` with account credentials). This also revokes its scopes. Then register again; registration counts against the account's 8 devices and 20 registrations per day.

```sh
P=co.twoweeks.memoedagent.debug
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.EnrollmentActivity --es workspaceId <id>
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action register
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action send \
  --es scopeId <id> --es recipientDeviceId <other device>
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action receive \
  --es scopeId <id> --es senderDeviceId <sending device>
adb shell am start -W -f 0x10008000 -n $P/co.twoweeks.memoed.SyncDebugActivity --es action signout \
  [--ez revokeDevices true]
adb shell run-as $P cat files/m401-debug/<enrollment|sync-ACTION>.json
```

The two activities require `android.permission.DUMP`. The adb shell holds it. An ordinary app cannot obtain it by itself; it can be granted only through adb. So `adb shell am start` can start them and other apps cannot.

Before the server is deployed, add `--es mode emulator --ei serverPort 22630 --ei authPort 29099 --es firebaseAppId 1:000000000000:android:0000000000000000` to use the local synthetic authority (`tools/m401-local-authority.mjs`, server modules on the Auth and Firestore emulators, synthetic Google account and App Check token) through `adb reverse tcp:22630 tcp:22630` and `adb reverse tcp:29099 tcp:29099`. Enrollment there still verifies the device's real attestation chain against Google's roots, so it needs the debug package and its signing certificate SHA-256 (`--signing-cert-sha256`). An emulator-mode enrollment records the loopback origin it used (`http://127.0.0.1:<serverPort>`) in its own file, `memoed-m401-emulator-registration.json`. The product Cloud AI path reads only `memoed-voice-registration-v1.json`, so a local enrollment neither replaces nor shadows a production registration. `--es action receipt --es mode emulator` signs with the local registration. Pass the same `--es mode emulator` to `signout` to sign out of the emulator account.
