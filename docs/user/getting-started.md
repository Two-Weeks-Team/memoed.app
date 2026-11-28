# Get started with Memoed

Use a clean Chrome profile or a device you own. Start with the synthetic inputs in the [Carmel walkthrough](../demo/README.md). The evidence-only steps exercise reading or capture and original access. Model generation depends on the build and setup described below.

Download the Chrome packages, signed Android APK and checksums from [Memoed v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). The recommended on-device Chrome package was verified with an actual English answer in a fresh profile without Google sign-in.

| Surface | Start here | What the current package or source supports |
| --- | --- | --- |
| [Coastal journeys](../demo/README.md#run-coastal-journeys-in-your-browser) | Run your own local room. Search and open originals in a regular browser. | A supported desktop Chrome profile can use its ready English model to answer about an opened text original. The sample workspace at `/workspace/` has independent access. |
| [Chrome extension and Companion](#chrome-extension-and-companion) | Load the on-device ZIP in desktop Google Chrome 157 or later. | Search and reopen a saved passage. An English model generated a verified reply in a signed-out profile. The earlier cloud evidence used a separate, enrolled build. [Chrome evidence](../evidence/README.md#chrome) |
| [Android](#android) | Install the signed preview on ARM64 Android 8.0 (API 26) or later. | Capture, search and review corrections offline. Actual Nano generation was verified on a separately configured Fold8. Build Debug with approved Firebase options and a ready model to try it. [Android evidence](../evidence/README.md#android) |
| [iOS](#ios) | Build the public source for iOS 26 or later. Use your own development provisioning for a device. | The local library and preparation ran on the simulator. Apple Foundation Models requires iOS 27 and a ready system model. Firebase cloud is Debug-only. The earlier temporary Debug enrollment has ended. [iOS evidence](../evidence/README.md#ios) |

## Chrome extension and Companion

The extension saves a passage, finds evidence in it and reopens the original page. A configured Companion and a ready model can answer a question about a passage. The mobile app covers named preparations and correction review.

1. Extract `memoed-chrome-on-device.zip` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). For the local reading trial, use `memoed-chrome-source-preview.zip`.
2. Open `chrome://extensions` in desktop Google Chrome, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`.
3. Follow the [Carmel walkthrough](../demo/README.md#judge-walkthrough) to save and ask about the sample passage. On a supported device, enable **Gemma 4 for Built-in AI** in `chrome://flags` if needed and relaunch Chrome when prompted. [Official hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs). When Chrome asks to prepare the model, let the one-time download finish. The current walkthrough uses English.
4. Use **Open original** in Memoed to return to the passage. If Chrome opens a new tab, click Memoed there and choose **Locate passage**.

The on-device package opens the existing static HTTPS Companion. Chrome runs the model on your device. The optional cloud route in a separately configured build requires an eligible sign-in, registration, App Check and consent. To build from source, use the [Chrome build guide](../../apps/chrome/README.md#build).

## Android

Download `memoed-android-arm64.apk` and verify its SHA-256 against `SHA256SUMS` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). Android may ask you to allow APK installation from the app opening the file. ADB users can run `adb install memoed-android-arm64.apk`. The signed package uses `co.twoweeks.memoedagent`. Start on a device without an existing Memoed installation. Installation and first launch were verified on a fresh ARM64 Android 16 emulator. Compatibility with updates over earlier installations is unverified.

Open **Capture**, write a note, find it in your library and open its original. To try on-device AI, build Debug with an approved `apps/android/app/google-services.json` for `co.twoweeks.memoedagent.debug`. Keep this file local. The question path needs an initialized Firebase app, a compatible device and a ready model. Consult the [Android guide](../../apps/android/README.md) for authority and Sync setup.

## iOS

Build with Xcode and sign for your own device using the [iOS instructions](../../apps/ios/README.md). This release offers source for iOS. The release-source Debug build passed Apple Development signature verification with an existing provisioning profile, and the simulator build ran the local path. There is no downloadable IPA or TestFlight build. An earlier provisioned iPhone trial used temporary Firebase Debug access that has closed. Firebase Debug cloud requires authorized local configuration, App Check debug registration, device registration and separate consent for Cloud AI and matching original text. Release has no cloud route.

[Build from source](../build/README.md) · [Carmel walkthrough](../demo/README.md) · [Release evidence](../evidence/README.md)
