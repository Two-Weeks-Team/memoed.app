plugins { id("com.android.application") }

val repoRoot = rootDir.resolve("../..").canonicalFile

android {
    namespace = "co.twoweeks.memoed"
    compileSdk = 37
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "co.twoweeks.memoedagent"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
        ndk { abiFilters += "arm64-v8a" }
        testInstrumentationRunner = "co.twoweeks.memoed.NavigationTestRunner"
    }
    buildTypes {
        debug { applicationIdSuffix = ".debug" }
    }
    packaging {
        jniLibs { keepDebugSymbols += "**/libmemoed_jni.so" }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    useLibrary("android.test.runner")
    useLibrary("android.test.base")
}

abstract class StageMemoedJni @javax.inject.Inject constructor(
    private val files: org.gradle.api.file.FileSystemOperations
) : DefaultTask() {
    @get:InputFile abstract val library: RegularFileProperty
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty

    @TaskAction
    fun stage() {
        files.sync { from(library); into(outputDirectory.dir("arm64-v8a")) }
    }
}

val verifyMemoedJni = tasks.register<Exec>("verifyMemoedJni") {
    workingDir(repoRoot)
    commandLine("python3", "-I", "scripts/core/prepare_android_proof.py", "verify-device-jni")
}

val stageMemoedJni = tasks.register<StageMemoedJni>("stageMemoedJni") {
    dependsOn(verifyMemoedJni)
    library.set(repoRoot.resolve("target/aarch64-linux-android/debug/libmemoed_jni.so"))
    outputDirectory.set(layout.buildDirectory.dir("generated/memoed-jni"))
}

androidComponents.onVariants { variant ->
    variant.sources.jniLibs?.addGeneratedSourceDirectory(stageMemoedJni) { it.outputDirectory }
}

dependencies {
    implementation("androidx.core:core:1.13.1")
    constraints {
        implementation("androidx.annotation:annotation:1.8.1")
        implementation("androidx.collection:collection:1.1.0")
    }
    implementation("co.twoweeks.memoed:protected-store:1.0.0")
    implementation("co.twoweeks.memoed:firebase-port:1.0.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
}

dependencyLocking {
    lockAllConfigurations()
    lockMode = LockMode.STRICT
}
