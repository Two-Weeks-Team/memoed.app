// AGP is put on the root classpath (same 9.5.1 artifact the SDK library uses through its
// plugin marker) so the library and application modules share one plugin classloader.
buildscript {
    repositories { google(); mavenCentral() }
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
    configurations.classpath { resolutionStrategy.activateDependencyLocking() }
}
