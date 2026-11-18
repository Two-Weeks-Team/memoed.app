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
    @TaskAction fun generate() { files.sync { from(inputFile); into(outputDirectory) } }
}
val fixtureVectors = tasks.register<GenerateStoreFixtures>("prepareStoreVectors") {
    inputFile.set(file("../../../target/store-vectors.json"))
    outputDirectory.set(layout.buildDirectory.dir("generated/store-fixtures"))
}
androidComponents.onVariants { variant -> variant.androidTest?.sources?.assets?.addGeneratedSourceDirectory(fixtureVectors) { it.outputDirectory } }
