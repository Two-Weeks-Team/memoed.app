#!/usr/bin/env bash
set -euo pipefail
kotlin="${MEMOED_KOTLIN_HOME:-$PWD/target/tools/kotlinc}"
"$kotlin/bin/kotlinc" -version
"$kotlin/bin/kotlinc" -jvm-target 17 -classpath target/core-java adapters/android/MemoedExample.kt adapters/android/KotlinConsumer.kt -d target/core-kotlin.jar
MEMOED_KOTLIN_HOME="$kotlin" python3 scripts/core/check_host_examples.py kotlin
