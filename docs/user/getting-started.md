# Get started with Memoed

Use a clean Chrome profile or a device you own. The [Carmel walkthrough](../demo/README.md) supplies synthetic notes and a reading. Search and original access work without a model. Questions depend on the build and setup below.

| Surface | Start here | What you can verify |
| --- | --- | --- |
| [Coastal journeys](../demo/README.md#run-coastal-journeys-in-your-browser) | Open the public demo or run a separate local room. | Search, open an original and review a preparation. A ready English model in supported desktop Chrome can answer about an opened text original. |
| [Chrome extension and Companion](#chrome-extension-and-companion) | Load the on-device ZIP in desktop Google Chrome 157 or later. | Search and reopen a saved passage. An English model generated a verified answer in a signed-out profile. The active model generation is unknown. |
| [Android](#android) | Install the signed preview on ARM64 Android 8.0 (API 26) or later. | Capture, search and review corrections offline. A separately configured Fold8 Debug build ran Gemini Nano 4 through Firebase AI Logic. |
| [iOS](#ios) | Build from source and sign for your own device. | Build for iOS 26 or later. Apple Foundation Models needs iOS 27 or later in Memoed and a ready system model. Firebase cloud is Debug-only. |

## Judge access

Open the private link in the Devpost submission details in desktop Google Chrome 157 or later. The workspace checks the installed Memoed build in that Chrome profile.

1. From **Install in Chrome**, download and extract the judge ZIP. The judge release uses the existing extension ID. For an unpacked installation, update its folder and reload it in place to retain saved readings. A separate Chrome profile also works.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the extracted folder. Return to the workspace and choose **Check installation**.
3. Open **Carmel Beach Guide**, select the passage about morning walks, and open Memoed from the Chrome toolbar. Choose **Save selection** and then **Open in workspace** on that reading.
4. Prepare the English on-device model when prompted. If Chrome requires it, enable **Gemma 4 for Built-in AI** in `chrome://flags` and restart Chrome. Follow the [Chrome Prompt API setup guide](https://developer.chrome.com/docs/ai/prompt-api).
5. Ask the same question in **On-device only** and **Try hybrid with cloud consent**. Read the question and reading before choosing whether to send them. For a separate cloud answer, clear the device-first option in the consent screen. Reopen the original and use **Locate passage** from Memoed on the page.

## Chrome extension and Companion

1. Extract `memoed-chrome-on-device.zip` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). The `memoed-chrome-source-preview.zip` provides the reading and original workflow.
2. In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`.
3. Save the guide paragraph and follow the [Carmel walkthrough](../demo/README.md#judge-walkthrough). For Gemini Nano 4 on a supported device, enable **Gemma 4 for Built-in AI** in `chrome://flags` and relaunch. Open the Companion and choose **Prepare English on-device model**. Initial model delivery requires a compatible desktop and network access. If Chrome says internal debugging pages are disabled, open `chrome://chrome-urls` and select **Enable internal debugging pages**, then return to `chrome://on-device-internals` and check the active model identity under **Broker State**. [Official hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs) · [Chrome model setup and requirements](https://developer.chrome.com/docs/ai/get-started).
4. Ask the English question when the model is ready. Choose **Open original** in Memoed to return to the same passage. If Chrome opens a new tab, click Memoed there and choose **Locate passage**. **Find evidence** and **Open original** are available with an unready model.

The on-device package opens the existing HTTPS Companion and keeps the passage on the device during generation. The earlier English answer and original are verified. The active model generation in that run is unknown. Later preparation in a separate profile with the Gemma 4 flag enabled did not finish. [Chrome evidence](../evidence/README.md#chrome) · [Cloud setup](#cloud-questions).

## Android

Download `memoed-android-arm64.apk` and verify its SHA-256 against `SHA256SUMS` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). On an owned device without an existing Memoed installation, open the installer or run `adb install memoed-android-arm64.apk`. The package ID is `co.twoweeks.memoedagent`. Update compatibility with earlier installations is unverified.

Open **Capture**, write a note, find it in **Memories** and open its original. For Gemini Nano 4 via Firebase AI Logic, use the [configured Debug build](../build/README.md#android-configured-debug) and a [supported phone with a ready AICore model](https://developers.google.com/ml-kit/genai/#custom-generation-and-agent-device-support). Keep Cloud AI off for the local route. Save the [Carmel notes](../demo/README.md#check-what-a-correction-changes), enter the dawn and parking question in Capture and choose **Question**. Use Memories search to compare the answer against the original. If the model is unavailable, search and reopen the source directly.

The public APK ships without Firebase options. App settings do not activate AI in that APK. The emulator verifies library and UI behavior. The configured Fold8 supplies the Nano 4 evidence. [Android evidence](../evidence/README.md#android).

## iOS

Follow the [iOS source and signing steps](../build/README.md#ios-source-and-signing). For local AI, use a supported iPhone with iOS 27 or later and a ready Apple Intelligence model for the current language. In **Settings > Memoed**, use **On-device only**. Save the [Carmel notes](../demo/README.md#check-what-a-correction-changes), ask from Capture, then search in **Memories** and reopen the source.

The release provides source and build instructions. There is no downloadable IPA or TestFlight build. The simulator evidence covers save, preparation and relaunch. The two Apple Foundation Models questions ran on a separate provisioned iPhone. [Apple model availability](https://developer.apple.com/documentation/foundationmodels/systemlanguagemodel) · [iOS evidence](../evidence/README.md#ios).

## Cloud questions

For an independent trial, use your own Firebase app and build with a matching authorized authority. Memoed checks registration and per-question permits in addition to Firebase App Check. A self-configured Firebase app does not grant access to the team’s authority. Use the same synthetic note or reading in an authorized environment, verify the SDK route and server receipt, then reopen the original.

| Platform | Build and operator setup | User actions after setup |
| --- | --- | --- |
| Android | Configure the Debug app’s Firebase options, App Check, Google sign-in and authority registration for the registered app and signer. The documented production enrollment tool points to the team authority. Loopback emulator enrollment uses a separate synthetic registration. [Android build and enrollment](../build/README.md#android-configured-debug) | Save the synthetic note, open **Settings > Data permissions > Cloud AI** in Memoed, review the scope and ask from Capture after consenting. Policy and model readiness govern the text route. Reopen the matching original in Memories. |
| iOS | Configure Debug with an approved plist, register its App Check debug token and provision the device through an authorized debug-stage authority. Earlier temporary team enrollment has ended. Release omits the cloud route. [iOS build](../build/README.md#ios-source-and-signing) | In **Settings > Memoed**, turn **On-device only** off and enable **Cloud AI questions** and **Use matching original text with Cloud AI** separately. Ask about a saved note and reopen the source through Memories. |
| Chrome | Build a cloud-enabled extension and HTTPS Companion for the matching extension ID. The operator configures Firebase Auth, reCAPTCHA Enterprise App Check and the matching authority and policies. The public on-device ZIP omits the cloud route. [Chrome cloud build](../build/README.md#chrome-cloud-build) | From the saved passage, choose the cloud option and review what will be sent. Confirm consent in the Companion before **Sign in and send to Gemini**. The consented hybrid route can send the question and passage for token counting even when Chrome answers on-device. Return to the extension and choose **Open original**. |

### Chrome Cloud preview

Download the separate [v0.1.1 Cloud preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview) and verify the ZIP with its `SHA256SUMS`. Extract it and choose **Load unpacked** in `chrome://extensions`. Use an owned profile without the v0.1.0 extension installed. The preview uses the same extension ID. Follow the Chrome cloud steps above with the synthetic Carmel reading.

**New-user Google sign-in, App Check, authority enrollment, and Cloud generation were not verified.** The preview opened the live consent screen, stopped before sending and reopened the same synthetic passage. Historical Cloud answers used an earlier Hosting build and an already enrolled profile. [Cloud evidence](../evidence/README.md#chrome) · [Build inputs](../build/README.md#chrome-cloud-build).

[Build from source](../build/README.md) · [Carmel walkthrough](../demo/README.md) · [Release evidence](../evidence/README.md)
