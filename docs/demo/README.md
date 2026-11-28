# A second trip to Carmel

You are returning to Carmel and choosing a place for a dawn walk and somewhere to stay. A guide can suggest a walk. Your own notes record which end was crowded and what you said about the inn’s parking.

The two walkthroughs use supplied fictional inputs and separate records. The earlier Chrome video scene saves a Gyeongpo article. The public Chrome walkthrough below saves the supplied Carmel page.

## Run Coastal journeys in your browser

Open [Coastal journeys](https://memoed.app/demo/). One visitor can enter at a time for up to 10 minutes. Search the 170 records, open an original, then prepare a choice and check what a correction changes. The room closes after 60 seconds without an action plus a 10-second warning. Your temporary notes, answers and corrections are cleared when the room resets.

In supported desktop Chrome 157 or later, choose **Prepare English on-device model** before **Start demo**. Open the **Dawn at Carmel** original and ask “Where did my note suggest going after finding photographers at the north end?” Choose **View answer’s original** to check the source. After correcting a record, review the correction and the saved original directly. Search and original access remain available if your browser cannot generate an answer.

If the shared room is busy, follow [the local web setup](../../apps/web/README.md) for an independent room or open the [browser-local sample workspace](https://memoed.app/workspace/). The installed Chrome walkthrough below also runs independently. [Sample sources and rights](../../apps/web/assets/demo/CC0.md) · [Demo verification](../evidence/demo.md).

## Judge walkthrough

1. Download `memoed-chrome-on-device.zip` from [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). Use the [Chrome setup guide](../user/getting-started.md#chrome-extension-and-companion) to load it in desktop Google Chrome 157 or later. On a supported device, enable **Gemma 4 for Built-in AI** in `chrome://flags` if needed and relaunch Chrome when prompted. [Official hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs).
2. [Serve the synthetic Carmel page](#open-the-source-for-a-reading-question) and save its guide paragraph. Choose **Ask about passage** and enter “What does the saved Carmel Beach guide say about morning walks?” Choose **Find evidence**, then open the on-device Companion.
3. If prompted, choose **Prepare English on-device model**. Once ready, choose **Continue on this device**. The verified reply identified the white-sand cove and the guide's mention of morning walks, classified as reading with no confirmed visit.
4. Return to Memoed and choose **Open original** to see the highlighted guide paragraph.

This path was verified on macOS with Chrome 158.0.8127.38 and its English model, without Google sign-in. Model availability is device-dependent. The extension can still find the saved passage and reopen the original when the model is unavailable. [Verification and support](https://github.com/Two-Weeks-Team/memoed.app/issues/1).

| Input | Synthetic content |
| --- | --- |
| Personal note | “Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.” |
| Another personal note | “The inn's parking was a nightmare. Next time, somewhere with real parking.” |
| Saved reading | The [Carmel Beach Guide](carmel-guide.html) paragraph about morning walks. |
| Correction | “Try the south end after the point, past the tide pools.” |

## Open the source for a reading question

From the repository root, serve the sample with `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs/demo`, then open `http://127.0.0.1:8000/carmel-guide.html` in Chrome. Save the passage using the [Chrome guide](../user/getting-started.md#chrome-extension-and-companion). Enter `morning walks` and choose **Find evidence**, then open the original. On a build with a working Companion route, ask “What does the saved Carmel Beach guide say about morning walks?” and check which passage supports its answer. Wording can vary. The source remains a saved reference even if it describes a plausible outing.

## Check what a correction changes

1. On [Android or iOS](../user/getting-started.md), create and save the two synthetic personal notes. Keep the guide labelled as reading if you save it on mobile.
2. Search for `dawn` and `parking` separately. Open the two notes to confirm the wording. Keep the guide classified as reading. On a build with a working model, you can ask “What did I write about where to go at dawn and parking at the inn?”
3. Create a preparation called **Carmel this weekend** and select both personal notes. This collects the notes you want to bring along for the trip.
4. Correct the dawn note using the text in the table. Reopen the original and confirm its wording remains available.
5. Reopen **Carmel this weekend**. Review the dawn selection against the correction and open the original to check the earlier wording. The parking selection stays available as before.

Before the correction, the plan says to try the south end. Afterwards, **Needs review** marks the dawn selection, and **View original** lets you check the earlier wording before you update the plan. The parking selection stays in place. [Android v0.1.0 emulator review screen](../assets/product/android-preparation-needs-review.webp).

The Chrome steps cover reading, question and original. The mobile steps cover personal notes, preparation and correction. The dated [verification records](../evidence/README.md) describe separate sessions using related synthetic inputs.
