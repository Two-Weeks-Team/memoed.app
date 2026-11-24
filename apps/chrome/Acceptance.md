# Chrome acceptance checklist

| Journey | Check |
|---|---|
| Install and grant | Load `apps/chrome/dist`. Verify no content script or host access before the toolbar action. Confirm a selected sentence alone leaves the library empty. |
| Save and revisit | Save one occurrence of a repeated sentence. Check its verbatim text and reading-reference label. Reopen the original and return to the selected occurrence. |
| Changed original | Remove or change the selected occurrence while leaving its duplicate. Reopen and confirm the report of a changed passage and the retained saved copy. |
| Page and passage questions | Ask for a term present in the page, then in a saved quote. Verify Core's evidence and the original link. Text in forms must not appear. |
| Companion | Review the scoped reading, open the pinned HTTPS document, and continue with a click in that document. Verify the same Goal returns a checked answer or an explicit unavailable state. |
| Stop and remove | Stop the Goal and verify no late answer appears. Remove a saved passage, reload, and verify it remains removed. |

The automated browser commands and the host, synthetic model and production status are recorded in the [M2-03 report](../../docs/execution/v5.5/reports/M2-03.md).
