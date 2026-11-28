# Working with Memoed's source

This public release repository distributes the source and verification records. Pull requests and GitHub Actions are disabled after publication. You can use the [build guide](docs/build/README.md) and [development history](docs/development-history.md) to work on your own copy under the [MIT license](LICENSE).

## Local verification

1. State the behavior or decision being changed and the evidence needed to assess it.
2. Verify current official SDK/toolchain support and preserve exact locks for executable code.
3. Add or run meaningful checks appropriate to the change. Keep mock, device, network and user-study results separate.
4. Check local links, attribution and secrets before committing. For workflow changes, run `actionlint .github/workflows/public-source.yml` locally.

Source files, synthetic fixtures and reviewed evidence belong in Git. Model weights, SDK/vendor binaries, local Firebase configuration, build caches and bulk screenshots do not. Experimental evidence must identify its real environment and coverage.
