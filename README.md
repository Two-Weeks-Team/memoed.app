# Memoed

**Find the memory. Check the original. Prepare for what comes next.**

Memoed is a personal memory agent for photos, recordings, notes and saved reading. Ask what you remember, check whether it came from your own record or from something you read, and bring the original into your next preparation.

[Try Memoed in Chrome](docs/demo/README.md#judge-walkthrough) · [Download v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) · [Get started](docs/user/getting-started.md) · [Visit memoed.app](https://memoed.app/)

[![MIT license](https://img.shields.io/badge/License-MIT-58735d.svg)](LICENSE)
[![Firebase AI Logic](https://img.shields.io/badge/Firebase-AI%20Logic-dd8614?logo=firebase&logoColor=white)](adapters/)

![The Memoed Chrome side panel shows a Carmel Beach passage as reading with no confirmed visit, alongside a link to the original.](docs/assets/product/chrome-reading.webp)

## Inspiration

On a second trip to Carmel, you want to know which beach you meant to revisit and what you said about parking at the inn. Your voice note, photos and saved beach guides are scattered. A guide can sound like a memory after a few weeks. Memoed keeps the record you made and the passage you saved identifiable when you look them up together.

## What Memoed does

1. **Save the record.** Capture a photo, recording or note on mobile. In Chrome, select a passage and save it as reading. Memoed saves the original first. On a configured mobile build, the automatic-media permission can make later eligible photos and recordings searchable. You can turn it off, and originals saved while it was off are excluded from later automatic uploads.
2. **Ask and check.** Find the Carmel note about the busy north end and the one about parking, then open their originals. The beach guide remains a saved reference even if it sounds like your trip.
3. **Prepare and correct.** Put the two notes into **Carmel this weekend**. If you refine the dawn note with “past the tide pools,” the affected selection is marked for review. The parking selection can still be used as before.

<p>
  <img src="docs/assets/product/ios-preparation.webp" width="280" alt="The iOS Create preparation sheet for Carmel this weekend shows two selected personal notes and an unselected saved reading item.">
  <img src="docs/assets/product/ios-correction.webp" width="280" alt="The iOS Correct memory sheet displays the original Carmel excerpt above a separate correction field.">
</p>

The [Carmel walkthrough](docs/demo/README.md) uses synthetic inputs and includes checkpoints for the original and the preparation. [The gallery](docs/evidence/README.md#product-screens) shows a recording with extracted text on Android and a photo beside its extracted text on iOS.

## How we built it

The shared Rust Core holds the rules for source revisions, answer validation and permitted execution. Swift, Kotlin and TypeScript hosts own the interface, OS permissions, storage integration and model calls. Chrome uses the Core through WebAssembly.

Original media, derived text and user corrections have separate records. A preparation selection refers to a source revision. Correcting a memory preserves its original bytes and tells the app which selections need review. The same source check gives an answer a stable place to return to.

[Core source](crates/memoed-core/) · [Chrome extension](apps/chrome/) · [Companion](apps/companion/)

## Firebase AI Logic and hybrid inference

The extension's **Find evidence** action searches a page or a saved passage in Core WASM. **Ask about passage** can carry that same evidence into the Companion, where a compatible Chrome installation and a ready on-device model can generate an answer. The local Companion is built separately from the cloud page.

Cloud questions require a configured route and explicit consent. The Companion displays the question and passage before sending them. App Check and the Memoed authority participate in the request. Withdrawing consent stops the flow. Automatic media analysis and questions that send matching original text have separate consent.

Android's tested local route used Gemini Nano through Firebase AI Logic. The iOS host uses Apple Foundation Models on supported iOS 27 or later devices. Its Firebase cloud question route requires a configured Debug build and an enrolled device. Chrome's tested cloud batch used the Companion with production App Check, while on-device generation requires a supported browser, device, language and a ready local model.

[Companion local model code](apps/companion/src/device-model.ts) · [Android Firebase adapter](adapters/android/sdk/src/main/kotlin/dev/memoed/core/FirebaseSdkPort.kt) · [iOS build modes](apps/ios/README.md#cloud-question-route-debug-only)

## Challenges

**Preserving what a correction changes.** Editing a transcription can make a previous preparation selection stale even though the source recording remains valid. The app stores the correction separately and tracks the revision each selection used. A user can review the affected selection while keeping access to the source.

**Keeping conflicting evidence visible.** A question about records that disagree can have useful sources outside the answer's primary focus. The Core was updated to retain sources it actually read when they form part of that disagreement. The app can show why the records differ and let the user inspect them.

**Keeping search useful when a model is unavailable.** Model access depends on the host and the model's readiness. The Chrome extension can still return a scoped extract and open its source when the Companion cannot generate. The interface keeps evidence retrieval separate from an AI answer.

## What we built

The release Chrome package answered the synthetic Carmel Beach question with Chrome's built-in English model and reopened the highlighted original. The trial used a fresh desktop Chrome profile on macOS without Google sign-in.

An earlier Android run used real on-device inference and checked the original, a correction and the affected preparation selection. A follow-up question on a newer Core kept four conflicting sources in the answer. An iPhone Debug run produced three cloud answers and reopened three originals through local search. A separate Chrome batch returned three cloud answers and reopened three passages using an enrolled profile. The [run summaries](docs/evidence/README.md) give each result its build, setup and limits.

[Demo walkthrough](docs/demo/README.md) · [Release evidence](docs/evidence/README.md) · [Development history](docs/development-history.md)

## What we learned

An answer only helps with preparation if the source is easy to reopen and the user can tell what they saved from what they experienced. A correction also needs a visible place to act. Keeping it beside the original gave us a way to surface that change in the preparation.

## What's next

Two questions remain for this experience. Can someone find the affected selection after correcting a note without guidance? Can a new installation explain why the on-device model is unavailable and still get the person to the source? Both can be checked by repeating the same travel task with a fresh profile.

## Built with

| Technology | Role |
| --- | --- |
| Rust and WebAssembly | Shared source, policy and output validation across hosts |
| Swift and Kotlin | Native capture, library, preparation and platform integration |
| TypeScript and Manifest V3 | Chrome extension and document Companion |
| Firebase AI Logic and App Check | Supported Gemini inference paths and cloud request verification |
| Node.js and Docker | Packaging and running the Memoed authority |

## Try it out

Start with the [Carmel walkthrough](docs/demo/README.md#judge-walkthrough) and the on-device Chrome ZIP in [v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0). The [installation guide](docs/user/getting-started.md) also covers Android and iOS. Use the [build guide](docs/build/README.md) to compile the source.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Working with the source](CONTRIBUTING.md) · [Security](SECURITY.md)
