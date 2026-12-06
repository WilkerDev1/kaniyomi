pluginManagement {
    repositories {
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        mavenCentral()
        google {
            content {
                includeGroup("com.android.tools.build") // apksig
                includeGroup("com.android.tools") // r8, for the tests
                includeGroup("androidx.annotation") // quickjs-jvm
            }
        }
    }
}

rootProject.name = "kaniyomi-anime-bridge"
