#!/usr/bin/env bash
set -euo pipefail
mkdir -p target/core-java
case "$(uname -s)" in
 Darwin)
  jdk="${JAVA_HOME:-$(/usr/libexec/java_home)}"
  platform=darwin
  libname=libmemoed_jni.dylib
  shared=-dynamiclib
  ;;
 Linux)
  jdk="${JAVA_HOME:?Set JAVA_HOME to the JDK used for JNI headers}"
  platform=linux
  libname=libmemoed_jni.so
  shared=-shared
  ;;
 *) echo 'Use check_consumers.py for the Windows DLL consumer'; exit 1;;
esac
export JAVA_HOME="$jdk"
export PATH="$jdk/bin:$PATH"
java -version
cc -std=c11 -Wall -Wextra -Werror adapters/native/smoke.c -L target/debug -lmemoed_native -Wl,-rpath,"$PWD/target/debug" -o target/core-c
target/core-c
cc -std=c11 -Wall -Wextra -Werror -fPIC "$shared" -I "$jdk/include" -I "$jdk/include/$platform" adapters/android/memoed_jni.c -L target/debug -lmemoed_native -Wl,-rpath,"$PWD/target/debug" -o "target/debug/$libname"
javac -encoding UTF-8 -d target/core-java adapters/android/example/memoed/*.java
java -Djava.library.path=target/debug -cp target/core-java example.memoed.Consumer
python3 scripts/core/check_host_examples.py jni
if [[ "$platform" == darwin ]]; then
 swiftc -I adapters/swift adapters/swift/Consumer.swift -L target/debug -lmemoed_native -Xlinker -rpath -Xlinker "$PWD/target/debug" -o target/core-swift
 python3 scripts/core/check_host_examples.py swift
 swiftc -swift-version 6 -parse-as-library -I adapters/swift adapters/swift/MemoedNative.swift adapters/swift/MemoedRuntime.swift adapters/swift/RuntimeConsumer.swift -L target/debug -lmemoed_native -Xlinker -rpath -Xlinker "$PWD/target/debug" -o target/core-swift-runtime
 target/core-swift-runtime fixtures/core/runtime-begin.json
 xcrun --sdk iphoneos swiftc -swift-version 6 -target arm64-apple-ios15.0 -sdk "$(xcrun --sdk iphoneos --show-sdk-path)" -I adapters/swift -typecheck adapters/swift/MemoedNative.swift adapters/swift/MemoedRuntime.swift
 xcrun --sdk iphoneos swiftc -target arm64-apple-ios15.0 -sdk "$(xcrun --sdk iphoneos --show-sdk-path)" -I adapters/swift -typecheck adapters/swift/Consumer.swift
fi
