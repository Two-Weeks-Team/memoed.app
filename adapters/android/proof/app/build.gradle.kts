// Proof-only Android application. No google-services plugin, resources or keys:
// Firebase is initialised programmatically from a RAM-only config received over
// a loopback LocalServerSocket (see ProofServer.kt).
plugins { id("com.android.application") }
val repoRoot = rootDir.resolve("../../..")
android {
    namespace = "dev.memoed.coreproof"
    compileSdk = 37
    defaultConfig {
        applicationId = "dev.memoed.coreproof"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0-proof"
        ndk { abiFilters += "arm64-v8a" }
    }
    buildTypes {
        getByName("release") { isMinifyEnabled = false }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    packaging { jniLibs { keepDebugSymbols += "**/libmemoed_jni.so" } }
    testOptions {
        unitTests.all {
            // Host build of the same Rust core + adapters/android/memoed_jni.c, produced by
            // scripts/core/prepare_android_proof.py host-jni. Tests requiring it fail when the binary or source manifest is absent/stale.
            val hostJni = repoRoot.resolve("target/android-proof/host-jni")
            it.systemProperty("memoed.hostJniDir", hostJni.path)
            it.jvmArgs("-Djava.library.path=" + hostJni.path)
        }
    }
}
abstract class CopyJni @javax.inject.Inject constructor(private val files: org.gradle.api.file.FileSystemOperations) : DefaultTask() {
    @get:InputFile abstract val library: RegularFileProperty
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty
    @TaskAction fun copy() {
        // Explicit copy of the actual Rust JNI library; the source file is never moved.
        files.sync { from(library); into(outputDirectory.dir("arm64-v8a")) }
    }
}
val jni = tasks.register<CopyJni>("copyMemoedJni") {
    library.set(repoRoot.resolve("target/aarch64-linux-android/debug/libmemoed_jni.so"))
    outputDirectory.set(layout.buildDirectory.dir("generated/memoed-jni"))
}
androidComponents.onVariants { variant -> variant.sources.jniLibs?.addGeneratedSourceDirectory(jni) { it.outputDirectory } }
dependencies {
    implementation(project(":memoed-sdk"))
    implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
    implementation("com.google.firebase:firebase-common")
    implementation("com.google.firebase:firebase-appcheck")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20260814")
}
dependencyLocking { lockAllConfigurations(); lockMode = LockMode.STRICT }
