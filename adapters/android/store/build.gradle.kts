buildscript {
    repositories { google(); mavenCentral() }
    dependencies { classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21") }
    configurations.classpath { resolutionStrategy.activateDependencyLocking() }
}
plugins { id("com.android.library") version "9.5.1" }
group = "co.twoweeks.memoed"
version = "1.0.0"
android {
    namespace = "co.twoweeks.memoed.store"
    testNamespace = "co.twoweeks.memoed.store.fixture.m101"
    compileSdk = 37
    buildToolsVersion = "36.0.0"
    defaultConfig { minSdk = 26; testApplicationId = "co.twoweeks.memoed.store.fixture.m101"; testInstrumentationRunner = "android.test.InstrumentationTestRunner" }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    useLibrary("android.test.runner"); useLibrary("android.test.base"); useLibrary("android.test.mock")
}
dependencyLocking { lockAllConfigurations(); lockMode = LockMode.STRICT }
abstract class GenerateStoreFixtures @javax.inject.Inject constructor(private val files: org.gradle.api.file.FileSystemOperations) : DefaultTask() {
    @get:InputFile abstract val inputFile: RegularFileProperty
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty
    @get:Input abstract val subdirectory: Property<String>
    init { subdirectory.convention("") }
    @TaskAction fun generate() { files.sync { from(inputFile) { into(subdirectory.get()) }; into(outputDirectory) } }
}
val fixtureVectors = tasks.register<GenerateStoreFixtures>("prepareStoreVectors") {
    inputFile.set(file("../../../target/store-vectors.json"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-fixtures"))
}
val fixtureVideo = tasks.register<GenerateStoreFixtures>("prepareStoreVideo") {
    inputFile.set(file("../../../scripts/store/fixtures/apple-video-pts.mp4"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-fixture-video"))
}
val fixtureVideoCfr = tasks.register<GenerateStoreFixtures>("prepareStoreVideoCfr") {
    inputFile.set(file("../../../scripts/store/fixtures/android-video-h264-2997.mp4"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-fixture-video-cfr"))
}
val fixtureCoreBridge = tasks.register<GenerateStoreFixtures>("prepareStoreCoreBridge") {
    inputFile.set(file("../example/memoed/MemoedCore.java"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-core-bridge"))
}
val fixtureCoreBinary = tasks.register<GenerateStoreFixtures>("prepareStoreCoreBinary") {
    inputFile.set(file("../../../target/aarch64-linux-android/debug/libmemoed_jni.so"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-core-binary"))
    subdirectory.set("arm64-v8a")
}
androidComponents.onVariants { variant ->
    variant.androidTest?.sources?.apply {
        assets?.addGeneratedSourceDirectory(fixtureVectors) { it.outputDirectory }
        assets?.addGeneratedSourceDirectory(fixtureVideo) { it.outputDirectory }
        assets?.addGeneratedSourceDirectory(fixtureVideoCfr) { it.outputDirectory }
        java?.addGeneratedSourceDirectory(fixtureCoreBridge) { it.outputDirectory }
        jniLibs?.addGeneratedSourceDirectory(fixtureCoreBinary) { it.outputDirectory }
    }
}
