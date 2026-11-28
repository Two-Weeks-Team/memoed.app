# Get started with Memoed

Use a clean Chrome profile or a device you own. Start with the synthetic inputs in the [Carmel walkthrough](../demo/README.md). The evidence-only steps exercise reading or capture and original access. Model generation depends on the build and setup described below.

The source preview covers the local reading path in Chrome and build outputs for Android. The recorded AI sessions used separately configured environments. Sign-in, registration and real generation with the preview packages remain unverified for a new visitor.

| Surface | Device or browser | Model and access |
| --- | --- | --- |
| Chrome extension and Companion | Desktop Google Chrome 157 or later for the extension | Core WASM can find a passage without a model. On-device generation needs a supported Chrome device and profile, a ready model and an eligible language. The recorded cloud path used an existing signed-in and enrolled profile with App Check and purpose consent. |
| Android | ARM64 Android. Use Android 13 or later for the app-language setting. | The source-preview APK supports local capture and notes. Gemini Nano requires a Debug build with approved Firebase configuration, a compatible device and a ready model. Cloud and enrollment have separate requirements. |
| iOS | Xcode project targets iOS 26 or later. Physical installation requires a compatible Apple provisioning profile and device. | Apple Foundation Models requires iOS 27 or later and an available system model. The Firebase cloud route is Debug-only and requires configured App Check, device enrollment and consent. |

## Chrome extension and Companion

The extension saves a passage, finds evidence in it and reopens the original page. A configured Companion and a ready model can answer a question about a passage. The mobile app covers named preparations and correction review.

1. Build the extension using the [Chrome build guide](../../apps/chrome/README.md#build). You can also [package the build as a ZIP](../build/README.md#chrome-zip) and extract it. Open `chrome://extensions` in desktop Google Chrome, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`.
2. Serve and open the Carmel sample page as shown in the [walkthrough](../demo/README.md#open-the-source-for-a-reading-question). Select the guide paragraph and choose **Save to Memoed**. Open the extension side panel.
3. Choose **Ask about passage**, enter `morning walks`, and choose **Find evidence**. Open the cited original. If Chrome opens a new tab, click Memoed there and choose **Locate passage**.
4. For AI, use the full question from the walkthrough, choose the Companion action, and review the question and excerpt before continuing. On-device generation needs a compatible Chrome installation, sufficient device resources, a downloaded model and a language supported by the installed build. The source manifest requires Chrome 157 or later.
5. If your build offers a cloud option, review the data prompt and sign-in requirements before continuing. That route requires internet access, a trusted HTTPS Companion, an eligible Google sign-in and device registration, and App Check. You can continue inspecting saved reading if the model or route is unavailable. A private synthetic article was used in the cloud experiment. This guide uses its own local walkthrough page.

## Android

Follow the [Android build guide](../../apps/android/README.md#build) for a local package. The source preview produced a credential-free ARM64 Debug APK signed with a build-only debug key. Device installation of that APK remains unverified. Its ID is `co.twoweeks.memoedagent.debug`. The Release build output uses `co.twoweeks.memoedagent` and requires signing before installation. The earlier device-test APK contains its test environment configuration and is unavailable as a download. Android may ask you to allow installation from the app opening the APK.

Open **Capture**, write a note, find it in your library and open its original. To try on-device AI, build Debug with an approved `apps/android/app/google-services.json` for `co.twoweeks.memoedagent.debug`. Keep this file local. The question path needs an initialized Firebase app, a compatible device and a ready model. Consult the [Android guide](../../apps/android/README.md) for authority and Sync setup.

## iOS

Build and sign for your own device using the [iOS instructions](../../apps/ios/README.md). The simulator build runs the local capture and library path. The test used a development-signed Debug app on its provisioned iPhone. Firebase Debug cloud requires authorized local configuration, App Check debug registration, device registration and separate consent for Cloud AI and matching original text. The temporary G1 access window used for the recorded run has closed. Release has no cloud route. The recorded build was distributed to the test device through development signing.

[Build from source](../build/README.md) · [Carmel walkthrough](../demo/README.md) · [Release evidence](../evidence/README.md)
