pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories { google(); mavenCentral() } }
rootProject.name = "MemoedCoreProof"
// memoed-sdk compiles the unchanged ../sdk sources with the same exact dependencies so
// that no build output is written into the SDK library's own directory.
include(":memoed-sdk", ":app")
includeBuild("../store") {
    dependencySubstitution { substitute(module("co.twoweeks.memoed:protected-store")).using(project(":")) }
}
