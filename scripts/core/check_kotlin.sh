#!/usr/bin/env bash
set -euo pipefail
kotlin="${MEMOED_KOTLIN_HOME:-$PWD/target/tools/kotlinc}"
"$kotlin/bin/kotlinc" -version
"$kotlin/bin/kotlinc" -jvm-target 17 -classpath target/core-java adapters/android/MemoedExample.kt adapters/android/KotlinConsumer.kt -d target/core-kotlin.jar
MEMOED_KOTLIN_HOME="$kotlin" python3 scripts/core/check_host_examples.py kotlin
python3 scripts/core/install_runtime_test_libs.py
runtime_libs="$PWD/target/tools/runtime-test-libs"
runtime_classpath="target/core-java:$runtime_libs/kotlinx-coroutines-core-jvm-1.11.0.jar:$runtime_libs/json-20260814.jar"
"$kotlin/bin/kotlinc" -jvm-target 17 -classpath "$runtime_classpath" adapters/android/MemoedRuntime.kt adapters/android/RuntimeConsumer.kt -d target/core-kotlin-runtime.jar
"$kotlin/bin/kotlin" -J-Djava.library.path=target/debug -classpath "target/core-kotlin-runtime.jar:$runtime_classpath" example.memoed.RuntimeConsumerKt fixtures/core/runtime-begin.json
