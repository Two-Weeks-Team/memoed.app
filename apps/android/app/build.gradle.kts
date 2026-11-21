plugins { id("com.android.application") }

android {
    namespace = "co.twoweeks.memoed"
    compileSdk = 37
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "co.twoweeks.memoed.uiprep"
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "co.twoweeks.memoed.NavigationTestRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    useLibrary("android.test.runner")
    useLibrary("android.test.base")
}

dependencyLocking {
    lockAllConfigurations()
    lockMode = LockMode.STRICT
}
