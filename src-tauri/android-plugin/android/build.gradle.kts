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
    // ComponentActivity (back dispatcher) + ActivityResult for the native player.
    implementation("androidx.activity:activity-ktx:1.9.3")
    // Native video player. Keep in sync with MEDIA3_VERSION in ApkInstallerPlugin.kt.
    val media3 = "1.5.1"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-datasource:$media3")
    implementation("androidx.media3:media3-ui:$media3")
    implementation(project(":tauri-android"))
}
