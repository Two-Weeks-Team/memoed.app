# A second trip to Carmel

You are returning to Carmel and choosing a place for a dawn walk and somewhere to stay. A guide can suggest a walk. Your own notes record which end was crowded and what you said about the inn’s parking.

The [public web preview](https://memoed.app/workspace/?view=capture) opens the workspace with sample records. For the installed judge experience, use the [private invitation instructions](#judge-walkthrough).

## Browser walkthrough

Start the [local Coastal journeys room](#run-coastal-journeys-in-your-browser). When the room says **Available**, choose **Start demo**. This walkthrough uses the supplied fictional samples.

1. **Find the two kinds of evidence.** Type `Carmel dawn` in **Search the collection**, keep **Source type** on **All records**, and choose **Find evidence**. **Carmel dawn guide clipping** says **Fictional saved reading** and recommends the north end. **Dawn at Carmel** says **Fictional personal note** and recommends the south end. The guide remains a reference and does not confirm a visit.
2. **Compare the source and add it.** On **Carmel dawn guide clipping**, choose **Open original**. Compare the result excerpt with the saved text, including “Saved for comparison, not evidence of a visit.” **Open saved file** opens the underlying text. Choose **Add to preparation**. Under **Carmel this weekend**, the clipping's **View original** still opens it as **Fictional saved reading**.
3. **Correct the dawn choice.** Under **Carmel this weekend**, choose **View original** on **Choose the dawn route**. Select **Correct**, replace the **Correction** text with “Try the south end after the point, past the tide pools.” and choose **Save correction**. Only **Choose the dawn route** shows **Needs review**. **Find a place with parking** and the guide choice stay the same. Choose **View original** again to compare the original ending “Try the south end.” with **Your correction**. **Review & update** accepts the new wording for that choice.

Choose **End demo** when finished. If the expected cards are missing, clear any source filter by choosing **All records** and search for `Carmel dawn` again. [Observed browser results](../evidence/README.md#what-ran).

## Run Coastal journeys in your browser

Use the [local web setup](../../apps/web/README.md) with the legacy room flag, then open `http://127.0.0.1:8787/demo/`. The 170-record room admits one visitor at a time for up to 10 minutes. The room closes after 60 seconds without an action plus a 10-second warning. Your temporary notes, answers and corrections are cleared when the room resets.

The hosted `/demo/` link leads to the [judge entry](https://memoed.app/for-judge/). The [public Gyeongpo sample](https://memoed.app/workspace/?preview=1&view=memories&open=src-w-sunrise) opens the saved reading and original in the browser-local workspace. [Sample sources and rights](../../apps/web/assets/demo/CC0.md) · [Demo verification](../evidence/demo.md)

### Optional on-device answer in the browser demo

This separate Firebase AI Logic path needs a ready English model in supported desktop Chrome 157 or later. For Gemini Nano 4 on a supported device, enable **Gemma 4 for Built-in AI** in `chrome://flags` and relaunch. [Official hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs).

Before **Start demo**, open **On-device model setup**. **Prepare on-device model** is the initial disabled label. When the supported browser loads the SDK, choose **Prepare English on-device model**. The first download can take several minutes. Follow the [Chrome setup guide to check the active model identity](../user/getting-started.md#chrome-extension-and-companion). If the control is unavailable, the browser walkthrough still works.

Open **Dawn at Carmel** and use **Ask on this device** with “Where did my note suggest going after finding photographers at the north end?” Choose **View answer’s original** to check the source. If you have corrected the note, compare **Your correction** with the saved original directly. [Observed on-device run](../evidence/demo.md#on-device-answer-in-the-demo).

## Judge walkthrough

In desktop Chrome 157 or later, open the private link in the Devpost submission. Download and load the judge ZIP from the workspace, then check the installation. Save the [Carmel Beach Guide](https://memoed.app/samples/carmel-guide) paragraph with the extension and choose **Open in workspace**. Ask about morning walks when the on-device model is ready, then reopen the original and choose **Locate passage**. [Full instructions](../user/getting-started.md#judge-access) · [Live verification](../evidence/judge-access.md#live-verification)

## Public Chrome ZIP walkthrough

Use the standalone release to save and check the supplied Carmel page. The earlier Chrome video scene saves a Gyeongpo article.

1. Download `memoed-chrome-on-device.zip` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). Use the [Chrome setup guide](../user/getting-started.md#chrome-extension-and-companion) to load it in desktop Google Chrome 157 or later. For Gemini Nano 4, follow the [model setup and active identity check](../user/getting-started.md#chrome-extension-and-companion).
2. Open the [hosted Carmel Beach Guide](https://memoed.app/samples/carmel-guide) in Chrome. Select its first paragraph, open Memoed, and choose **Save selection**.
3. Choose **Ask about passage**, enter `morning walks`, and select **Find evidence**. Choose **Open original** to highlight the same paragraph. If Chrome opens a new tab, open Memoed there and choose **Locate passage**. This source check uses keyword search and requires no model.
4. To try an on-device answer, enter “What does the saved Carmel Beach guide say about morning walks?” and choose **Find evidence**. This full question may show **No exact reading match.** Expand **Review the reading for Companion** to check the complete saved Carmel paragraph, then choose **Open companion for an on-device answer**. If prompted, choose **Prepare English on-device model**. Once ready, choose **Continue on this device**. The verified reply identified the white-sand cove and the guide's mention of morning walks, classified as reading with no confirmed visit. Return to Memoed and choose **Open original** again.

The English answer and original were verified on macOS with Chrome 158.0.8127.38 without Google sign-in. The active model generation was unknown in the earlier ZIP run. A separate Gemma 4 setup did not finish model preparation. The later [recorded Gemma 4 ZIP run](../evidence/chrome-zip-gemma4-summary.json) reused a prepared model and reopened the same paragraph. If preparation is unavailable, use **Find evidence** and **Open original** to check the same reading. [Chrome verification](../evidence/README.md#chrome) · [Setup and support](https://github.com/Two-Weeks-Team/memoed.app/issues/1).

| Input | Synthetic content |
| --- | --- |
| Personal note | “Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.” |
| Another personal note | “The inn's parking was a nightmare. Next time, somewhere with real parking.” |
| Saved reading | The [Carmel Beach Guide](https://memoed.app/samples/carmel-guide) paragraph about morning walks. |
| Correction | “Try the south end after the point, past the tide pools.” |

## Open the source for a reading question

The [hosted guide](https://memoed.app/samples/carmel-guide) serves the same [synthetic HTML](carmel-guide.html) as the repository. If the hosted page is unavailable, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs/demo` from the repository root, then open `http://127.0.0.1:8000/carmel-guide.html` in Chrome and follow the same save and source-check steps. The guide remains a saved reference. Wording can vary on the optional Companion answer.

## Check what a correction changes

1. On [Android or iOS](../user/getting-started.md), create and save the two synthetic personal notes. Keep the guide labelled as reading if you save it on mobile.
2. Search for `dawn` and `parking` separately. Open the two notes to confirm the wording. Keep the guide classified as reading. On a build with a working model, you can ask “What did I write about where to go at dawn and parking at the inn?”
3. Create a preparation called **Carmel this weekend** and select both personal notes. This collects the notes you want to bring along for the trip.
4. Correct the dawn note using the text in the table. Reopen the original and confirm its wording remains available.
5. Reopen **Carmel this weekend**. Review the dawn selection against the correction and open the original to check the earlier wording. The parking selection stays available as before.

Before the correction, the plan says to try the south end. Afterwards, **Needs review** marks the dawn selection, and **View original** lets you check the earlier wording before you update the plan. The parking selection stays in place. [Android v0.1.0 emulator review screen](../assets/product/android-preparation-needs-review.webp).

For the Android model check, follow the [configured Nano 4 setup](../user/getting-started.md#android). For iOS, follow the [signed source and Apple Foundation Models setup](../user/getting-started.md#ios). On either mobile platform, search the saved note in Memories and reopen the original to verify the cited words. The [cloud setup](../user/getting-started.md#cloud-questions) is a separate, consented path. The dated [verification records](../evidence/README.md) describe separate sessions using related synthetic inputs.
