# Chrome acceptance checklist

| Journey | Check |
|---|---|
| Install and grant | Load `apps/chrome/dist`. Verify no content script or host access before the toolbar action. Confirm a selected sentence alone leaves the library empty. |
| Save and revisit | Save one occurrence of a repeated sentence. Check its verbatim text and reading-reference label. Reopen the original and return to the selected occurrence. |
| Changed original | Remove or change the selected occurrence while leaving its duplicate. Reopen and confirm the report of a changed passage and the retained saved copy. |
| Page and passage questions | Ask for a term present in the page, then in a saved quote. Verify Core's evidence and the original link. Text in forms must not appear. |
| Companion | Review the scoped reading, open the pinned HTTPS document, and continue with a click in that document. Verify the same Goal returns a checked answer or an explicit unavailable state. |
| Cloud question (consented) | From the side panel, choose Cloud AI and consent on the hosted cloud page (`/cloud/`). Verify the answer is checked by Core, shows its route as cloud, and that the server authority recorded a permit and claim for the run (#189, `CHR-CLOUD`/`EXT-CLOUD`). |
| Withdraw consent | Start a cloud question and withdraw consent before dispatch. Verify no request leaves, no late answer is used, and the run ends as consent withdrawn (`CHR-REVOKE`/`EXT-REVOKE`). |
| Korean question | With a Korean question, verify the submission build answers only through the consented cloud page and records locale `ko`; the on-device Translator path is off in the submission build (D-24). |
| Stop and remove | Stop the Goal and verify no late answer appears. Remove a saved passage, reload, and verify it remains removed. |

Run the automated browser checks from the [Chrome guide](README.md#tests). The [product verification records](../../docs/evidence/README.md) describe the separate real cloud runs.
