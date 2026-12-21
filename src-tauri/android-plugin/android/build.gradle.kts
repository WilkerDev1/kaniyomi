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

    testOptions {
        // The unit tests run on the JVM, where OkHttp only calls android.util.Log.
        unitTests.isReturnDefaultValues = true
        // Robolectric: androidx.preference reads the resources it ships.
        unitTests.isIncludeAndroidResources = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
        // Extension APKs call the default methods of the shim's interfaces both directly and, when
        // built with an older Kotlin, through DefaultImpls.
        freeCompilerArgs.add("-Xjvm-default=all-compatibility")
    }
}

// QuickJS (see below) is only published on JitPack. The app resolves this library's dependencies as
// well, hence every project. JitPack serves that module and nothing else.
rootProject.allprojects {
    repositories {
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter { includeModule("com.github.zhanghai.quickjs-java", "quickjs-android") }
        }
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

    // Libraries that Aniyomi / Mihon extension APKs expect the app to provide (see ApkExtensionHost).
    // They are called by name at runtime, so consumer-rules.pro keeps them whole. The versions are
    // minimums set by the APKs published today; newer Kotlin libraries may need a newer compiler.
    //  - OkHttp 5.2+: every current Keiyoushi APK uses CompressionInterceptor, Brotli and Zstd.
    val okhttp = "5.4.0"
    implementation("com.squareup.okhttp3:okhttp:$okhttp")
    implementation("com.squareup.okhttp3:okhttp-brotli:$okhttp")
    implementation("com.squareup.okhttp3:okhttp-zstd:$okhttp")
    //  - serialization 1.9+: GeneratedSerializer.typeParametersSerializers() needs a default body.
    val serialization = "1.9.0"
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:$serialization")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json-okio:$serialization")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-protobuf:$serialization")
    //  - coroutines 1.11+: runBlockingK and the static Job.cancel$default.
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("org.jsoup:jsoup:1.18.3")
    implementation("io.reactivex:rxjava:1.3.8")
    implementation("androidx.preference:preference-ktx:1.2.1")
    //  - QuickJS: the fork Mihon uses. Same `app.cash.quickjs` classes as app.cash.quickjs:0.9.2, which
    //    is abandoned and whose 64-bit libquickjs.so does not support devices with 16 KiB pages.
    implementation("com.github.zhanghai.quickjs-java:quickjs-android:547f5b1597")
    implementation("org.nanohttpd:nanohttpd:2.3.1")

    testImplementation("junit:junit:4.13.2")
    // The one of Tauri, which its `Invoke` takes.
    testImplementation("com.fasterxml.jackson.core:jackson-databind:2.15.3")
    testImplementation("com.squareup.okhttp3:mockwebserver3:$okhttp")
    // Only for the tests that need real Android classes (@RunWith(RobolectricTestRunner::class)).
    testImplementation("org.robolectric:robolectric:4.14.1")
}
