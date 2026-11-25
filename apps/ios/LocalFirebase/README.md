# Local Firebase configuration

Place the approved local `GoogleService-Info.plist` in this directory. Only that file is gitignored. The directory stays present in clean checkouts so it can be a declared optional-copy input without requiring the plist to exist.

The build phase reads only this plist, copies it to the Debug app bundle root when present, and removes any stale bundled copy in every configuration. Release never copies it. See [the iOS README](../README.md) for validation and fallback behavior.
