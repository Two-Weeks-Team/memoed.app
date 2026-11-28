# A second trip to Carmel

You are returning to Carmel and want to check where you meant to go and what you wrote about parking. These inputs are fictional and are provided for the walkthrough.

## Judge walkthrough

Use the [Chrome setup guide](../user/getting-started.md#chrome-extension-and-companion) to load the extension in a fresh desktop Chrome profile. Desktop Chrome must meet the extension's minimum version of 157. The source-preview ZIP supports the reading and original-access steps below. A verified AI trial also needs an extension build configured for the Companion.

Serve the synthetic Carmel page as described below and save its passage. For an on-device answer, use a compatible device with a ready Chrome model and a supported language. For a cloud answer, open the Companion from the extension, review the question and passage, consent and sign in. The cloud route requires browser enrollment and a production App Check token. After the answer appears, use **Open original** in the extension and locate the saved paragraph.

[The judge-access issue](https://github.com/Two-Weeks-Team/memoed.app/issues/1) tracks the separate new-profile AI check and available setup and recovery conditions.

| Input | Synthetic content |
| --- | --- |
| Personal note | “Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.” |
| Another personal note | “The inn's parking was a nightmare. Next time, somewhere with real parking.” |
| Saved reading | The [Carmel Beach Guide](carmel-guide.html) paragraph about morning walks. |
| Correction | “Try the south end after the point, past the tide pools.” |

## Open the source for a reading question

Serve the sample guide over HTTP from this directory with `python3 -m http.server 8000 --bind 127.0.0.1`, then open `http://127.0.0.1:8000/carmel-guide.html` in Chrome. Save the passage using the [Chrome guide](../user/getting-started.md#chrome-extension-and-companion). Enter `morning walks` and choose **Find evidence**, then open the original. On a build with a working Companion route, ask “What does the saved Carmel Beach guide say about morning walks?” and check which passage supports its answer. Wording can vary. The source remains a saved reference even if it describes a plausible outing.

## Check what a correction changes

1. In the mobile app, create the two synthetic personal notes and save the guide as reading using an available reading input.
2. Search for `dawn` and `parking` separately. Open the two notes to confirm the wording. Keep the guide classified as reading. On a build with a working model, you can ask “What did I write about where to go at dawn and parking at the inn?”
3. Create a preparation called **Carmel this weekend** and select both personal notes. This collects the notes you want to bring along for the trip.
4. Correct the dawn note using the text in the table. Reopen the original and confirm its wording remains available.
5. Reopen **Carmel this weekend** and check that the dawn selection needs review. The parking selection is the comparison for an unaffected source.

The Chrome steps cover reading, question and original. The mobile steps cover personal notes, preparation and correction. The dated [verification records](../evidence/README.md) describe separate sessions using related synthetic inputs.
