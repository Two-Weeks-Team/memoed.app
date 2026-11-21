# Android navigation preparation

The Android Views build opens Memories and Preparation in English and Korean. The selected tab is restored when Android recreates the activity or restarts the app process. The temporary app ID is `co.twoweeks.memoed.uiprep`. The product app’s Store, capture, search and AI integration are pending M2-02.

Build with JDK 17, Android SDK 37 and Build Tools 36.0.0. This prep uses AGP 9.5.1, Kotlin 2.4.21 and the repository’s Gradle 9.9.1 pin with build and app locks. AGP’s API 37 compatibility and the current Gradle 9.9.2 release were checked independently. [Android build compatibility](https://developer.android.com/build/releases/gradle-plugin) · [Gradle releases](https://gradle.org/releases/)

```sh
apps/android/gradlew -p apps/android --no-daemon \
  :app:assembleDebug :app:assembleDebugAndroidTest
```

On an owned Android test target, install both Debug APKs and run the instrumentation for each app language.

```sh
adb -s "$MEMOED_TEST_DEVICE" shell am instrument -w -r \
  -e expectedLanguage ko -e fontScale 2.0 \
  -e class co.twoweeks.memoed.FirstValueNavigationTest \
  co.twoweeks.memoed.uiprep.test/co.twoweeks.memoed.NavigationTestRunner
```
