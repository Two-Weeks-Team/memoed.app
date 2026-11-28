# Third-party notices

The root MIT license applies to project-authored material. External SDKs, model files, fonts, runtimes and supplied media retain their respective licenses and service terms.

- The iOS and Android apps bundle Nanum Myeongjo Regular by NHN Corporation under the SIL Open Font License 1.1. The complete notices accompany the font in `apps/ios/Memoed/Fonts/OFL.txt` and `apps/android/app/src/main/assets/licenses/OFL.txt`.
- The Android app uses vector drawables adapted from [Google Material Icons](https://github.com/google/material-design-icons) under the Apache License 2.0. The full license is included in `apps/android/app/src/main/assets/licenses/Material-Icons-LICENSE.txt`.

- Firebase Apple SDK and its resolved packages: licenses in the exact upstream revision recorded by `Package.resolved`.
- GRDB.swift, Argmax/WhisperKit and LiteRT-LM: use their exact package revisions and upstream license files.
- whisper.cpp reference material: the bundled upstream notice is retained at `ios-lab/Bench/Reference/LICENSE-whisper.txt` when the experiment package is present.
- Model weights and native runtime binaries are not bundled. Follow the model card, license and build provenance in the experiment documentation before downloading them.
- Synthetic assets carry input/build provenance. Future generated or third-party media must record origin, license and transformation steps alongside its manifest.
- The product-plan PDF embeds subsets of KoPubWorld Batang and KoPubWorld Dotum fonts. These embedded font programs retain their own terms and are not relicensed under the project MIT license.
- SDK/OS inference availability, experimental features and cloud data processing are governed by provider terms independently of this source license.
- The PDF design refinement method and its adaptation in `scripts/pdf/build_value_proposal.py` credit Unslop by Damir Sokolovsky (@heydamir), licensed CC BY 4.0: https://heydamir.design/unslop. This attribution is also retained in the PDF and reference notes; the root MIT license does not replace that license.
- The PDF uses KoPubWorld Dotum and Batang. Font files are not vendored; supply the named installed fonts when rebuilding and retain their applicable font terms.

- Rust common core: serde/serde_json and wasm-bindgen use their upstream licenses; exact revisions/checksums and transitive dependencies are retained in `Cargo.lock`. JNI headers, Kotlin/.NET compilers, Node and Android NDK are build/host tools with their own upstream terms; full compiler/runtime distributions are build tools; the limited wrapper and public SDK redistributions are listed below.
- The Android SDK and proof projects include the Gradle 9.9.1 wrapper JAR (Apache-2.0); the Gradle distribution checksum is pinned in each wrapper properties file. The developer site build bundles Firebase JavaScript SDK 13.3.0 (Apache-2.0) and retains its legal comments. The official Firebase license is retained in `docs-site/vendor/firebase-LICENSE.txt` and published as `firebase-sdk-LICENSE.txt`; the root MIT license does not replace those notices.
- The developer site's SDK bundle also contains idb 7.1.1 (ISC), copyright Jake Archibald. Its complete license is retained in `docs-site/vendor/idb-LICENSE.txt`, checked against the locked package, and included in the generated `local-sdk.mjs` banner.
- The Coastal journeys demo uses the Firebase JavaScript SDK 13.3.0 and the locked idb 7.1.1 package through the Companion. Its web build serves the same Firebase and idb license texts from `/demo/` alongside the SDK bundle.
- Source calendar policy uses Jiff 0.2.44 and jiff-tzdb 0.1.10 (Unlicense OR MIT), with the bundled IANA TZDB 2026f. Source search projections use unicode-normalization 0.1.26 ((MIT OR Apache-2.0) AND Unicode-3.0). Their exact resolved dependencies and registry checksums are retained in `Cargo.lock`; upstream licenses remain applicable. Jiff system-zone, system-tzdb and JS features are disabled.

Review the complete dependency and asset list before redistribution. An upstream license is not replaced by the project license.
