pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories { google(); mavenCentral() } }
rootProject.name = "MemoedFirebasePort"
includeBuild("../store") {
    dependencySubstitution { substitute(module("co.twoweeks.memoed:protected-store")).using(project(":")) }
}
