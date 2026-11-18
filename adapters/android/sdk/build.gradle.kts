buildscript {
    repositories { google(); mavenCentral() }
    dependencies { classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21") }
    configurations.classpath { resolutionStrategy.activateDependencyLocking() }
}
plugins { id("com.android.library") version "9.5.1" }
android {
    namespace = "dev.memoed.core"
    compileSdk = 37
    defaultConfig { minSdk = 26 }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}
abstract class GenerateFacade @javax.inject.Inject constructor(private val files: org.gradle.api.file.FileSystemOperations) : DefaultTask() {
    @get:InputFiles abstract val inputFiles: ConfigurableFileCollection
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty
    @TaskAction fun generate() { files.sync { from(inputFiles); into(outputDirectory) } }
}
val facade = tasks.register<GenerateFacade>("generateMemoedFacade") {
    inputFiles.from(file("../MemoedRuntime.kt"), file("../StoreRuntime.kt"), file("../example/memoed/MemoedCore.java"))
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
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20260814")
}
dependencyLocking { lockAllConfigurations(); lockMode = LockMode.STRICT }
