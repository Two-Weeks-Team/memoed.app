# Memoed

Keep trip photos, recordings, notes, and saved reading tied to their originals. Capture on Android and iOS, save passages in Chrome, and bring the sources into your next preparation.

[Android preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) · [iOS source and build](apps/ios/README.md) · [Chrome walkthrough](docs/demo/README.md#judge-walkthrough) · [Setup](docs/user/getting-started.md) · [memoed.app](https://memoed.app/)

<img src="docs/assets/product/android-demo-scene.webp" alt="The presenter sits next to the Android demo, where Memoed finds a saved Carmel note about parking and shows the original and preparation actions.">

*01:14 · Android demo. A search for sunrise finds the saved Carmel note and shows how to reopen its source.* [Android run notes](docs/evidence/README.md#what-ran)

## Inspiration

On a second trip to Carmel, you want to know which beach you meant to revisit and what you said about parking at the inn. Your voice note, photos and saved beach guides are scattered. A guide can sound like a memory after a few weeks. Memoed keeps the record you made and the passage you saved identifiable when you look them up together.

## What Memoed does

1. **Save the record.** Capture a photo, recording or note on mobile. In Chrome, select a passage and save it as reading. Memoed saves the original first. On a configured mobile build, the automatic-media permission can make later eligible photos and recordings searchable. You can turn it off, and originals saved while it was off are excluded from later automatic uploads.
2. **Ask and check.** Find the Carmel note about the busy north end and the one about parking, then open their originals. The beach guide remains a saved reference even if it sounds like your trip.
3. **Prepare and correct.** Put the two notes into **Carmel this weekend**. If you refine the dawn note with “past the tide pools,” the affected selection is marked for review. The parking selection can still be used as before.

<img src="docs/assets/product/chrome-save-coastal-reading.webp" width="720" alt="The Chrome demo shows a coastal article with a sunset photo, a highlighted passage, and its saved-reading entry in the Memoed panel.">

*00:24 · Chrome demo. Save a coastal passage as reading and see its highlight beside the original.* [Chrome walkthrough](docs/demo/README.md#judge-walkthrough)

The Carmel walkthrough shows a question that treats the saved beach guide as reading and reopens its highlighted original. [Try the Chrome question](docs/demo/README.md#judge-walkthrough)

<p>
  <img src="docs/assets/product/android-carmel-search.webp" align="top" width="360" alt="Close view of the Android demo search, with View original and Add to preparation beside the saved Carmel note.">
  <img src="docs/assets/product/ios-add-to-preparation.webp" align="top" width="320" alt="The iOS Create preparation sheet shows selected travel notes for Carmel this weekend.">
</p>

*01:14 · Android search offers View original and Add to preparation. 00:47 · The iOS demo selects trip notes to bring along.* [Reopened Fold8 recording](docs/evidence/README.md#product-screens) · [Preparation walkthrough](docs/demo/README.md#check-what-a-correction-changes)

<img src="docs/assets/product/android-preparation-needs-review.webp" width="710" alt="On Android, a corrected recording is marked for review in its preparation, with actions to confirm the update and view the original.">

*In a separate Fold8 run, the correction flags the affected preparation item for review. View original is still available.* [Correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

## How we built it

The shared Rust Core validates source revisions and answers, checks consent, and limits inference attempts. Swift, Kotlin and TypeScript hosts own the interface, OS permissions, storage integration and model calls. Chrome uses the Core through WebAssembly.

Original media, derived text and user corrections have separate records. A preparation selection refers to a source revision. Correcting a memory preserves its original bytes and tells the app which selections need review. The same source check gives an answer a stable place to return to.

[Core source](crates/memoed-core/) · [Chrome extension](apps/chrome/) · [Companion](apps/companion/)

<a href="docs/assets/product/shared-core-video-diagram.webp"><img src="docs/assets/product/shared-core-video-diagram.webp" alt="Presentation diagram connecting Android, iOS and Chrome to the shared Rust Core, with on-device and opt-in cloud routes below it."></a>

*01:55 · Presentation diagram of the shared Core and its local and cloud routes.* The budgets and crash recovery rules govern app execution. Provider charges follow the provider’s terms. [Full-size diagram](docs/assets/product/shared-core-video-diagram.webp)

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

An earlier Android run used real on-device inference and checked the original, a correction and the affected preparation selection. A follow-up question on a newer Core kept four conflicting sources in the answer. An iPhone Debug run produced three cloud answers and reopened three originals through local search. A separate Chrome batch returned three cloud answers and reopened three passages using an enrolled profile. The [run summaries](docs/evidence/README.md) give each result its build, setup and limits.

The release Chrome package answered the synthetic Carmel Beach question with Chrome's built-in English model and reopened the highlighted original. The trial used a fresh desktop Chrome profile on macOS without Google sign-in.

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

Start with the [Android APK in v0.1.0](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) on a fresh ARM64 installation to capture and revisit a note. To try an on-device answer with a ready Chrome English model, use the [Carmel walkthrough](docs/demo/README.md#judge-walkthrough) and the on-device Chrome ZIP from the same release. The [installation guide](docs/user/getting-started.md) covers Android, Chrome, and iOS. Use the [build guide](docs/build/README.md) to compile the source.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Working with the source](CONTRIBUTING.md) · [Security](SECURITY.md)
