import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.ishiroart.kaniyomi.installer"
    compileSdk = 36

    defaultConfig {
        // Android 8.0 (API 26) introduced per-app "install unknown apps" + canRequestPackageInstalls().
        minSdk = 26
        consumerProguardFiles("consumer-rules.pro")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    // FileProvider. 1.13.x only requires compileSdk 34 in the consuming app.
    implementation("androidx.core:core-ktx:1.13.1")
    implementation(project(":tauri-android"))
}
