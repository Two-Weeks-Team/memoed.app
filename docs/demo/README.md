# A second trip to Carmel

You are returning to Carmel and want to check where you meant to go and what you wrote about parking. These inputs are fictional and are provided for the walkthrough.

| Input | Synthetic content |
| --- | --- |
| Personal note | “Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.” |
| Another personal note | “The inn's parking was a nightmare. Next time, somewhere with real parking.” |
| Saved reading | The [Carmel Beach Guide](carmel-guide.html) paragraph about morning walks. |
| Correction | “Try the south end after the point, past the tide pools.” |

## Open the source for a reading question

Serve the sample guide over HTTP from this directory with `python3 -m http.server 8000 --bind 127.0.0.1`, then open `http://127.0.0.1:8000/carmel-guide.html` in Chrome. Save the passage using the [Chrome guide](../user/getting-started.md#chrome-extension-and-companion). Ask “What does the saved Carmel Beach guide say about morning walks?” and open the original. If the Companion can answer, check which passage supports its answer. Wording can vary. The source remains a saved reference even if it describes a plausible outing.

## Check what a correction changes

1. In the mobile app, create the two synthetic personal notes and save the guide as reading using an available reading input.
2. Look up “What did I write about where to go at dawn and parking at the inn?” Open the personal notes to confirm the wording. Keep the guide classified as reading.
3. Create a preparation called **Carmel this weekend** and select both personal notes. This collects the notes you want to bring along for the trip.
4. Correct the dawn note using the text in the table. Reopen the original and confirm its wording remains available.
5. Reopen **Carmel this weekend** and check that the dawn selection needs review. The parking selection is the comparison for an unaffected source.

The Chrome steps cover reading, question and original. The mobile steps cover personal notes, preparation and correction. The dated [verification records](../evidence/README.md) describe separate sessions using related synthetic inputs.
