#!/usr/bin/env bash
set -euo pipefail
bridge=(-I adapters/swift adapters/swift/MemoedNative.swift adapters/swift/MemoedRuntime.swift adapters/swift/StoreRuntime.swift)
swift test --package-path adapters/swift/store --scratch-path target/swift-store --disable-automatic-resolution
swiftc -swift-version 6 -typecheck -I target/swift-store/out/Products/Debug -I adapters/swift/store/Sources/CSQLite "${bridge[@]}"
output=target/store-macosx
mkdir -p "$output"
swiftc -swift-version 6 -enable-testing -I adapters/swift/store/Sources/CSQLite -parse-as-library -emit-library -static \
  -emit-module -module-name MemoedStore adapters/swift/store/Sources/MemoedStore/*.swift \
  -o "$output/libMemoedStore.a" -emit-module-path "$output/MemoedStore.swiftmodule"
swiftc -swift-version 6 -I "$output" -I adapters/swift/store/Sources/CSQLite "${bridge[@]}" \
  scripts/store/AppleTextOriginalProbe.swift "$output/libMemoedStore.a" target/debug/libmemoed_native.a -lsqlite3 \
  -o "$output/apple-text-original"
"$output/apple-text-original" target/store-vectors.json scripts/store/fixtures/portrait-exif6.jpg \
  scripts/store/fixtures/apple-video-pts.mp4 scripts/store/fixtures/apple-video-iso6.mp4 scripts/store/fixtures/video-pts-rounding.webm
swiftc -swift-version 6 -I "$output" -I adapters/swift/store/Sources/CSQLite "${bridge[@]}" \
  scripts/store/AppleContextStoreProbe.swift "$output/libMemoedStore.a" target/debug/libmemoed_native.a -lsqlite3 \
  -o "$output/apple-context-store"
"$output/apple-context-store" target/store-vectors.json
for sdk in iphoneos iphonesimulator; do
  triple=arm64-apple-ios26.0
  if [[ "$sdk" == iphonesimulator ]]; then triple=arm64-apple-ios26.0-simulator; fi
  output="target/store-$sdk"
  mkdir -p "$output"
  xcrun --sdk "$sdk" swiftc -swift-version 6 -target "$triple" -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -I adapters/swift/store/Sources/CSQLite -parse-as-library -emit-library -emit-module -module-name MemoedStore adapters/swift/store/Sources/MemoedStore/*.swift -o "$output/libMemoedStore.dylib" -emit-module-path "$output/MemoedStore.swiftmodule" -lsqlite3
  xcrun --sdk "$sdk" swiftc -swift-version 6 -target "$triple" -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -I "$output" -I adapters/swift/store/Sources/CSQLite -typecheck "${bridge[@]}"
done
