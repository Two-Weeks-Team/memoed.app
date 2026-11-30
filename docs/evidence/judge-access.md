# Judge workspace acceptance

Checked November 30, 2026. This record covers the protected HTTPS candidate on loopback. The original Worker and standalone Companion are still the production services. See [production identities and recovery](../build/operations-handoff.md).

| Check | Result |
| --- | --- |
| Private entry and access | Two sessions from the same synthetic invitation returned a clean workspace URL. Missing, malformed, expired, or changed sessions could not open the protected workspace or API. The public entry and compatibility route were checked. The locked view shows the original Memories layout and Carmel source preview. |
| Installed extension | A fresh Google Chrome profile downloaded the authenticated ZIP and remained locked until the exact MV3 build was loaded. Removing the extension locked the workspace again. |
| Original handoff | A real Chrome toolbar action granted access to the synthetic Carmel page. The installed side panel saved the paragraph and opened it in the existing workspace. The saved ID, SHA-256, quote, surrounding anchor, and link matched. Repeated handoff resolved to one record, including after reload. On the reopened original, **Locate passage** highlighted the original quote. |
| Consent boundary | The HTTPS Cloud Companion showed the same question and quoted reading. Sending started disabled. Cancelling before consent produced zero external page requests or Authority calls. Companion tests cover withdrawal, loss of extension activation before generation, provider dispatch, and verified generation provenance using controlled SDK results. |
| Actual on-device response | In a new headed Google Chrome 158.0.8127.38 profile on macOS 27.2, the English Prompt API reported `unavailable`. Enabling the Gemma 4 flag and restarting gave the same result. The workspace kept the device-only route locked. No live answer or installed Nano version was established in this profile. |
| Live Firebase AI Logic | New-account Google sign-in, production App Check, Authority enrollment, live `PREFER_ON_DEVICE` execution, and a cloud answer for this candidate remain unverified. The local harness uses synthetic configuration and does not make those live calls. |
| Windows and production | Windows installation and handoff remain unverified. The candidate has not been deployed or submitted. |

The independent Chrome workspace regression passed. The low-level CDP test timed out at the concurrent-workspace readiness check on both the baseline and the candidate. The candidate’s build, workspace state, and HTTP checks passed.

The source pins Firebase Web 13.3.0, AI Logic 3.1.0, App Check 0.13.1, and Wrangler 4.166.0. The on-device Companion serves a no-network CSP. No model was reported as Gemini Nano 4 without checking Chrome’s installed model identity. See the [competition’s Nano 4 requirement](https://firebasehybridaihackathon.devpost.com/details/faqs) and the [historical Chrome runs](README.md#chrome).

Record the deployed source, Worker version, Authority image digest, both Companion digests, and ZIP SHA-256 when reviewing a live release. The full comparison requires an actual device-only answer, an actual `PREFER_ON_DEVICE` SDK invocation, a cloud generation, and a rechecked original for the same Chrome reading and question.
