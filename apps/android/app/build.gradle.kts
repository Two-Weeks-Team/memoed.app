import com.android.build.api.variant.ResValue
import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("com.google.devtools.ksp")
}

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
    buildFeatures { resValues = true }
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

androidComponents.onVariants(androidComponents.selector().withBuildType("debug")) { variant ->
    val localFirebase = providers.fileContents(layout.projectDirectory.file("google-services.json")).asText.orNull
        ?: return@onVariants
    val packageName = variant.applicationId.get()
    fun obj(value: Any?) = value as? Map<*, *> ?: emptyMap<Any, Any>()
    fun list(value: Any?) = value as? List<*> ?: emptyList<Any>()
    fun entries(value: Any?) = list(value).map(::obj)
    val config = try {
        JsonSlurper().parseText(localFirebase) as? Map<*, *>
    } catch (_: Exception) {
        null
    } ?: throw GradleException("Invalid local Android Firebase JSON.")
    val project = obj(config["project_info"])
    val client = entries(config["client"]).singleOrNull {
        obj(obj(it["client_info"])["android_client_info"])["package_name"] == packageName
    } ?: throw GradleException("Local Firebase config must contain one Android client for $packageName.")
    val sender = project["project_number"] as? String ?: ""
    val projectId = project["project_id"] as? String ?: ""
    val appId = obj(client["client_info"])["mobilesdk_app_id"] as? String ?: ""
    val apiKey = entries(client["api_key"]).firstOrNull()?.get("current_key") as? String ?: ""
    if (!sender.matches(Regex("[0-9]+")) ||
        !projectId.matches(Regex("[a-z][a-z0-9-]{4,62}")) ||
        !appId.matches(Regex("1:$sender:android:[0-9a-fA-F]+")) ||
        !apiKey.matches(Regex("AIza[A-Za-z0-9_-]{35}"))
    ) throw GradleException("Invalid local Android Firebase project, app ID or API key.")
    for ((name, value) in mapOf(
        "google_app_id" to appId, "google_api_key" to apiKey,
        "project_id" to projectId, "gcm_defaultSenderId" to sender,
    )) {
        variant.resValues.put(variant.makeResValueKey("string", name), ResValue(value))
    }
    // Google sign-in needs the project's Web OAuth client (client_type 3), which Firebase adds to this file
    // only after the Google provider is enabled. Without one, AccountSignIn refuses with OAUTH_CLIENT_MISSING.
    val webClients = (entries(config["client"]).flatMap { entries(it["oauth_client"]) } +
        entries(obj(obj(client["services"])["appinvite_service"])["other_platform_oauth_client"]))
        .filter { it["client_type"] == 3 }
        .mapNotNull { it["client_id"] as? String }
        .toSet()
    if (webClients.size > 1) throw GradleException("Local Firebase config names more than one Web OAuth client.")
    webClients.singleOrNull()?.let { webClient ->
        if (!webClient.matches(Regex("$sender-[0-9a-z]{32}\\.apps\\.googleusercontent\\.com"))) {
            throw GradleException("Invalid local Web OAuth client ID.")
        }
        variant.resValues.put(variant.makeResValueKey("string", "default_web_client_id"), ResValue(webClient))
    }
}

dependencies {
    // On-device typed question plans run through Firebase AI Logic (GenerativeModel + OnDeviceConfig ONLY_ON_DEVICE).
    // The app calls no ML Kit API; ML Kit GenAI stays a transitive dependency of firebase-ai-ondevice.
    implementation("com.google.firebase:firebase-ai:18.2.0")
    implementation("com.google.firebase:firebase-ai-ondevice:16.0.0-beta08")
    add("ksp", "com.google.firebase:firebase-ai-ksp-processor:17.0.0")
    implementation("androidx.core:core:1.13.1")
    constraints {
        implementation("androidx.annotation:annotation:1.8.1")
        implementation("androidx.collection:collection:1.1.0")
        implementation("androidx.credentials:credentials:1.6.0")
        implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    }
    implementation("co.twoweeks.memoed:protected-store:1.0.0")
    implementation("co.twoweeks.memoed:firebase-port:1.0.0")
    implementation("com.google.firebase:firebase-auth:25.0.0")
    implementation("com.google.firebase:firebase-appcheck:20.1.0")
    implementation("com.google.firebase:firebase-appcheck-playintegrity:20.1.0")
    // Debug builds attest with the App Check debug provider (a registered debug token); release keeps Play Integrity.
    debugImplementation("com.google.firebase:firebase-appcheck-debug:20.1.0")
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.2.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
    // The real org.json for JVM unit tests (android.jar has only stubs); Sync and enrollment tests read their files.
    testImplementation("org.json:json:20260814")
}

dependencyLocking {
    lockAllConfigurations()
    lockMode = LockMode.STRICT
}
