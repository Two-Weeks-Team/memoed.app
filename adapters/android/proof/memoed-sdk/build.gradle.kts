// Read-only reuse of adapters/android/sdk: identical sources, namespace and exact
// dependency coordinates. Only the build directory differs (proof/memoed-sdk/build),
// so the SDK library's own build/ and lockfiles are never written by this proof.
plugins { id("com.android.library") }
val sdkRoot = rootDir.resolve("../sdk")
val androidRoot = rootDir.resolve("..")
android {
    namespace = "dev.memoed.core"
    compileSdk = 37
    defaultConfig { minSdk = 26 }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    sourceSets["main"].apply {
        manifest.srcFile(sdkRoot.resolve("src/main/AndroidManifest.xml"))
        kotlin.srcDir(sdkRoot.resolve("src/main/kotlin"))
    }
}
abstract class GenerateFacade @javax.inject.Inject constructor(private val files: org.gradle.api.file.FileSystemOperations) : DefaultTask() {
    @get:InputFiles abstract val inputFiles: ConfigurableFileCollection
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty
    @TaskAction fun generate() { files.sync { from(inputFiles); into(outputDirectory) } }
}
// Same generic façade + byte JNI entry point the SDK library packages.
val facade = tasks.register<GenerateFacade>("generateMemoedFacade") {
    inputFiles.from(androidRoot.resolve("MemoedRuntime.kt"), androidRoot.resolve("StoreRuntime.kt"), androidRoot.resolve("example/memoed/MemoedCore.java"))
    outputDirectory.set(layout.buildDirectory.dir("generated/memoed-facade"))
}
androidComponents.onVariants { variant -> variant.sources.java?.addGeneratedSourceDirectory(facade) { it.outputDirectory } }
dependencies {
    implementation("co.twoweeks.memoed:protected-store:1.0.0")
    implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
    implementation("com.google.firebase:firebase-ai:18.2.0")
    // Explicit experimental surface, separate from the stable cloud SDK.
    implementation("com.google.firebase:firebase-ai-ondevice:16.0.0-beta08")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
dependencyLocking { lockAllConfigurations(); lockMode = LockMode.STRICT }
