# Memoed for Android

The Android Views app opens Memories and Preparation in English and Korean. The Memories screen saves notes and reference excerpts through the protected local Store. It searches them through Rust Core, opens the original text bound to a result, and lets the user prepare or correct a selected memory. A correction preserves the original and invalidates preparation linked to the prior revision. The selected tab is restored after activity and process recreation.

Memories also imports one photo or video at a time through Android's Photo Picker (Documents picker on older OS versions) and records audio while the Memories screen is in the foreground. It requests microphone permission only when recording starts. Media originals up to 16 MiB are stored locally without analysis or uploads; use the dated original buttons to inspect the photo or play the original audio or video. This build records up to about 8 minutes 44 seconds of 16 kHz mono PCM. Switching away stops recording. Completed one-second checkpoints survive process death; after reopening the app, Memoed saves the bytes that reached the Store without turning the microphone back on.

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
