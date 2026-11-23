pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories { google(); mavenCentral() }
}
rootProject.name = "MemoedAndroid"
include(":app")
includeBuild("../../adapters/android/store") {
    dependencySubstitution {
        substitute(module("co.twoweeks.memoed:protected-store")).using(project(":"))
    }
}
includeBuild("../../adapters/android/sdk") {
    dependencySubstitution {
        substitute(module("co.twoweeks.memoed:firebase-port")).using(project(":"))
    }
}
