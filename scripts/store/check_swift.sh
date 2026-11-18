#!/usr/bin/env bash
set -euo pipefail
bridge=(-I adapters/swift adapters/swift/MemoedNative.swift adapters/swift/MemoedRuntime.swift adapters/swift/StoreRuntime.swift)
swift test --package-path adapters/swift/store --scratch-path target/swift-store --disable-automatic-resolution
swiftc -swift-version 6 -typecheck -I target/swift-store/out/Products/Debug -I adapters/swift/store/Sources/CSQLite "${bridge[@]}"
for sdk in iphoneos iphonesimulator; do
  triple=arm64-apple-ios26.0
  if [[ "$sdk" == iphonesimulator ]]; then triple=arm64-apple-ios26.0-simulator; fi
  output="target/store-$sdk"
  mkdir -p "$output"
  xcrun --sdk "$sdk" swiftc -swift-version 6 -target "$triple" -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -I adapters/swift/store/Sources/CSQLite -parse-as-library -emit-library -emit-module -module-name MemoedStore adapters/swift/store/Sources/MemoedStore/*.swift -o "$output/libMemoedStore.dylib" -emit-module-path "$output/MemoedStore.swiftmodule" -lsqlite3
  xcrun --sdk "$sdk" swiftc -swift-version 6 -target "$triple" -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -I "$output" -I adapters/swift/store/Sources/CSQLite -typecheck "${bridge[@]}"
done
