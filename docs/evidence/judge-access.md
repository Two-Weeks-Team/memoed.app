# Judge workspace acceptance

Checked November 30, 2026. The protected on-device workspace is live on [memoed.app](https://memoed.app/for-judge/). The existing standalone Companion remains available at its original origin. See [production identities and recovery](../build/operations-handoff.md).

## Live verification

- Worker `378ec3c9-9661-4f16-8add-5fd98322816f` serves source `6da2d7da33d164ac493b181bdbd3f3572d6d3207`. [Open Preview](https://memoed.app/workspace/?view=capture) opens Capture and the landing examples open their original recordings, photos and saved passages in the browser-local workspace. [For judge](https://memoed.app/for-judge/) provides the verified Chrome ZIP and Android APK downloads and opens the iPhone signing steps on GitHub. The private invitation still requires the judge ZIP to unlock the workspace.
- In Google Chrome 158.0.8127.38, the installed judge ZIP saved the Carmel passage, opened it in the judge workspace and highlighted the same passage on the reopened page. The fresh profile reported the English model as `unavailable`. The workspace showed the model status and the unavailable cloud comparison. In a separate [v0.1.1 Cloud preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview) profile, the same question and passage opened the live consent page with device-first selected, cloud consent unchecked, and sending disabled. The rehearsal stopped at consent. [Previously recorded inference runs](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/evidence#recorded-firebase-hybrid-runs)

- Worker `2f7f7c8c-6af3-4b88-83c3-69893afb00be` served the [public installation guide](https://memoed.app/for-judge/) from source `043b78ea89d51aad5e06565092823c6b520b8b2b`. The public Chrome ZIP and Android APK links responded, and the iPhone link opened the source and signing instructions. Chrome at 320, 390, and 1440 px confirmed the landing actions, guide layout, and private invitation redirect.

- Worker `a5ca4591-8f0b-4518-b015-24f4f52bd390` restored the [public Capture preview](https://memoed.app/workspace/?view=capture) from source `fed3b2444761c6c82db71873de876f10048b2498`. In Chrome without an invitation, **Open workspace** opened Capture and a synthetic note remained visible after a reload. The authenticated Chrome handoff still opened question controls in the judge workspace. Opening the same original from the public preview offered the original link and kept the question controls hidden.

- Worker `1ea9f388-e86e-44d5-bc8b-412b3fff0303` served source `df131451c756d3ffc4f149e75ecf4bbdb6d6ed67`. A valid private invitation opened the existing workspace with a clean URL. Anonymous workspace and legacy demo requests redirected to the public entry. Anonymous ZIP and Authority requests were denied. A modified session cookie was denied.
- The authenticated ZIP SHA-256 was `96e0374c2dbe72701fb9c4310d401dedd64d86597a793c847f1d6c2c09ddeea0`. On actual Google Chrome 158.0.8127.38, installation unlocked the workspace. A Chrome toolbar selection was saved, sent to the workspace, opened from the same source after a reload, and highlighted again on the original. A synthetic note created through Capture persisted after a reload. Uninstalling the extension locked the workspace.
- In a fresh headed profile with Gemma 4 enabled, Chrome reported the English Prompt API as `unavailable`. The device-only answer stayed locked. The live cloud route is pending a verified billing boundary, authorized domain and Authority update. The production Firebase project was observed with billing enabled, and `memoed.app` was absent from its Firebase Auth and reCAPTCHA Enterprise domain lists.

## Candidate verification

| Check | Result |
| --- | --- |
| Private entry and access | Two sessions from the same synthetic invitation returned a clean workspace URL. Missing, malformed, expired, or changed sessions could not open the protected workspace or API. The public entry and compatibility route were checked. The locked view shows the original Memories layout and Carmel source preview. |
| Installed extension | A fresh Google Chrome profile downloaded the authenticated ZIP and remained locked until the exact MV3 build was loaded. Removing the extension locked the workspace again. |
| Original handoff | A real Chrome toolbar action granted access to the synthetic Carmel page. The installed side panel saved the paragraph and opened it in the existing workspace. The saved ID, SHA-256, quote, surrounding anchor, and link matched. Repeated handoff resolved to one record, including after reload. On the reopened original, **Locate passage** highlighted the original quote. |
| Consent boundary | The HTTPS Cloud Companion showed the same question and quoted reading. Sending started disabled. Cancelling before consent produced zero external page requests or Authority calls. Companion tests cover withdrawal, loss of extension activation before generation, provider dispatch, and verified generation provenance using controlled SDK results. |
| Actual on-device response | In a new headed Google Chrome 158.0.8127.38 profile on macOS 27.2, the English Prompt API reported `unavailable`. Enabling the Gemma 4 flag and restarting gave the same result. The workspace kept the device-only route locked. No live answer or installed Nano version was established in this profile. |
| Live Firebase AI Logic | New-account Google sign-in, production App Check, Authority enrollment, live `PREFER_ON_DEVICE` execution, and a cloud answer for this candidate remain unverified. The local harness uses synthetic configuration and does not make those live calls. |
| Windows | Windows installation and handoff remain unverified. |

The independent Chrome workspace regression passed. The low-level CDP test timed out at the concurrent-workspace readiness check on both the baseline and the candidate. The candidate’s build, workspace state, and HTTP checks passed.

The source pins Firebase Web 13.3.0, AI Logic 3.1.0, App Check 0.13.1, and Wrangler 4.166.0. The on-device Companion serves a no-network CSP. No model was reported as Gemini Nano 4 without checking Chrome’s installed model identity. See the [competition’s Nano 4 requirement](https://firebasehybridaihackathon.devpost.com/details/faqs) and the [historical Chrome runs](README.md#chrome).

Record the deployed source, Worker version, Authority image digest, both Companion digests, and ZIP SHA-256 when reviewing a live release. The full comparison requires an actual device-only answer, an actual `PREFER_ON_DEVICE` SDK invocation, a cloud generation, and a rechecked original for the same Chrome reading and question.
