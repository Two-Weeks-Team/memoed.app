# Coastal journeys verification

The local candidate `2e58dce` uses seed `coastal-91caaf1506824233`. The collection contains 170 records and preserves 140 distinct CC0 originals. The exact downloaded bytes, source links, rights and record roles are documented in the [corpus manifest](../../apps/web/assets/demo/corpus.json) and [source guide](../../apps/web/assets/demo/CC0.md).

## Search and original access

A fresh Chrome 158.0.8127.38 browser profile ran against the same local Wrangler 4.166.0 room and Node 26.13.1 build. All 20 tasks returned their expected sources and excluded the listed wrong sources. We opened the expected originals from the rendered UI and matched 20 file downloads to their SHA-256 entries. Two searches returned no results. Results were produced by the workspace’s keyword retrieval.

| Search | Scope | Matches | Originals reopened |
| --- | --- | ---: | --- |
| dawn at Carmel | Personal samples | 22 | `sample-carmel-dawn` |
| dawn | Reading and references | 1 | `sample-carmel-guide` |
| Carmel dawn | All | 6 | `sample-carmel-guide`, `sample-carmel-dawn` |
| inn's parking | Personal samples | 4 | `sample-carmel-parking` |
| Saturday Sunday dates | Personal samples | 1 | `sample-monterey-memory` |
| evening shoreline | Personal samples | 2 | `sample-carmel-sunset` |
| north stairs recording | Personal samples | 3 | `sample-carmel-audio` |
| south end return | Personal samples | 3 | `sample-carmel-returns` |
| lens cloth | Personal samples | 1 | `sample-carmel-camera` |
| lower path tide pool | Personal samples | 2 | `sample-carmel-tide` |
| checkouts | All | 0 | None |
| harbor rigging | Personal samples | 4 | `sample-monterey-harbor` |
| Cleveland Museum | Reading and references | 140 | `cma-159639`, `cma-92936` |
| Swansea Wales photograph | Reading and references | 6 | `cma-159639` |
| Dieppe boats | Reading and references | 13 | `cma-74601` |
| Chichester Harbor | Reading and references | 18 | `cma-168901` |
| Maine Coast | Reading and references | 8 | `cma-92936` |
| Eddystone Lighthouse | Reading and references | 4 | `cma-114496` |
| point lobos refill | Personal samples | 4 | `sample-point-lobos-water` |
| cetacean sonar frequency | All | 0 | None |

The dawn correction marked only the linked preparation item for review. Reopening the original displayed the earlier wording. Reviewing the correction changed the dawn choice and left the parking choice in place.

## On-device answer in the demo

On November 28, 2026, a signed-out Chrome 158.0.8127.38 profile on macOS prepared its cached English model before entering a local room. The [demo adapter](../../apps/companion/src/demo-device.ts) called Firebase Web 13.3.0 / AI Logic 3.1.0 in `ONLY_ON_DEVICE` mode. We observed one native prompt and no external HTTP origins. Core returned “Own record (visit unconfirmed)” and the dawn note's recommendation to try the south end. **View answer’s original** reopened the same note. The saved file matched SHA-256 `82447763fbc0bca6bd723353dd9aa224b3aa535609a0927193a8fa526a835e33`.

The same browser run kept its hard deadline and deleted the temporary question journal after exit. Targeted tests cover rejecting a late answer after exit and after a correction. With the model API disabled, desktop and 390px browsers still searched and opened the original. This is one generated answer from a selected text. The 20 keyword retrieval tasks above exercised a separate path. [Browser verification](../../apps/web/tests/demo-ai-browser.mjs) · [Installed Chrome walkthrough](../demo/README.md#judge-walkthrough).

## Session behavior on localhost

The SQLite room accepted one of two concurrent claims while the second browser displayed the active lease’s upper-bound time. Refresh kept the exact original deadline and the session note. An original response delayed until after release could not update the closed view. The next visitor received the original preparation without the previous visitor’s correction or note. We compared the ordinary workspace’s localStorage and IndexedDB snapshots before and after and found identical data. An independent /workspace/ browser view opened while the demo room was occupied. [Run a separate local room](../../apps/web/README.md).

| Timing case | Verified result |
| --- | --- |
| Real idle warning | Appeared at 60.138 seconds. A trusted user action cleared it and left the hard deadline unchanged. |
| Real idle expiration | The view closed 70.228 seconds after the last action. Browser polling did not extend it. |
| Real disconnection | The waiting browser displayed Available 71.768 seconds after the disconnected session began. |
| Real hard deadline | After 17 trusted browser actions, the view closed at 600.170 seconds. The server's original 600.000-second deadline was unchanged, and the waiting browser became available. |

Desktop and 390px mobile rendered in both light and dark mode without horizontal overflow. The elapsed tests used the same room and session JavaScript and corpus, with an earlier copy of the page styling. This record describes localhost. Check the release and live entry guide for current supported clients and access conditions.

The existing Playwright site regression passed, including two-tab notes and reopening local media. The final serial `npm run verify` passed all four checks under Node 26.13.1. Earlier parallel test runs timed out in the existing Chromium/CDP two-tab section on both the candidate and the comparison build. All 10 corpus and room policy tests passed.

## Reproduce

Use the [local web setup](../../apps/web/README.md). From `apps/web`, run the corpus and policy tests with `node --test tests/demo-corpus.test.mjs tests/demo-session.test.mjs`. When the local Worker is running, run `node tests/demo-http.mjs http://127.0.0.1:8789` and `node tests/demo-browser.mjs http://127.0.0.1:8789`, substituting the printed port. Run `tests/demo-timing.mjs` with the local URL and `idle` or `hard` in a room unoccupied by other tests.
