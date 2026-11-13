# Third-party notices

The root MIT license applies to project-authored material. External SDKs, model files, fonts, runtimes and supplied media retain their respective licenses and service terms.

- Firebase Apple SDK and its resolved packages: licenses in the exact upstream revision recorded by `Package.resolved`.
- GRDB.swift, Argmax/WhisperKit and LiteRT-LM: use their exact package revisions and upstream license files.
- whisper.cpp reference material: the bundled upstream notice is retained at `ios-lab/Bench/Reference/LICENSE-whisper.txt` when the experiment package is present.
- Model weights and native runtime binaries are not bundled. Follow the model card, license and build provenance in the experiment documentation before downloading them.
- Synthetic assets carry input/build provenance. Future generated or third-party media must record origin, license and transformation steps alongside its manifest.
- The product-plan PDF embeds subsets of KoPubWorld Batang and KoPubWorld Dotum fonts. These embedded font programs retain their own terms and are not relicensed under the project MIT license.
- SDK/OS inference availability, experimental features and cloud data processing are governed by provider terms independently of this source license.
- The PDF design refinement method and its adaptation in `scripts/pdf/build_value_proposal.py` credit Unslop by Damir Sokolovsky (@heydamir), licensed CC BY 4.0: https://heydamir.design/unslop. This attribution is also retained in the PDF and reference notes; the root MIT license does not replace that license.
- The PDF uses KoPubWorld Dotum and Batang. Font files are not vendored; supply the named installed fonts when rebuilding and retain their applicable font terms.

- Rust common core: serde/serde_json and wasm-bindgen use their upstream licenses; exact revisions/checksums and transitive dependencies are retained in `Cargo.lock`. JNI headers, Kotlin/.NET compilers, Node and Android NDK are build/host tools with their own upstream terms; downloaded toolchains/binaries are not vendored in this repository.

Review the complete dependency and asset list before redistribution. An upstream license is not replaced by the project license.
