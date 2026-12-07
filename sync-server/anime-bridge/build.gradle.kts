import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    application
    kotlin("jvm") version "2.4.21"
    kotlin("plugin.serialization") version "2.4.21"
}

version = "0.1.0" // Keep in sync with VERSION in Models.kt.

/** Source of an extension that the tests pack into an APK. It must not be in their classpath. */
val fixture: SourceSet = sourceSets.create("fixture") {
    compileClasspath += sourceSets.main.get().output + configurations.runtimeClasspath.get()
}

dependencies {
    // Libraries that extension APKs expect the app to provide, at the versions they link against.
    //  - OkHttp 5: with 4.12, 142 of 163 published APKs fail on CacheControl.Builder.maxAge(Duration).
    val okhttp = "5.4.0"
    implementation("com.squareup.okhttp3:okhttp:$okhttp")
    implementation("com.squareup.okhttp3:okhttp-brotli:$okhttp")
    implementation("com.squareup.okhttp3:okhttp-zstd:$okhttp")
    //  - serialization 1.9+: GeneratedSerializer.typeParametersSerializers() needs a default body.
    val serialization = "1.9.0"
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:$serialization")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json-okio:$serialization")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-protobuf:$serialization")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    implementation("org.jsoup:jsoup:1.18.3")
    implementation("io.reactivex:rxjava:1.3.8")
    implementation("app.cash.quickjs:quickjs-jvm:0.9.2")
    implementation("org.nanohttpd:nanohttpd:2.3.1")

    // Part of Android itself.
    implementation("com.vaadin.external.google:android-json:0.0.20131108.vaadin1")
    implementation("org.bouncycastle:bcprov-jdk18on:1.85")

    // Maintained fork of dex2jar, and Android's own APK signature verifier.
    implementation("de.femtopedia.dex2jar:dex-translator:2.4.39")
    implementation("com.android.tools.build:apksig:8.13.2")

    testImplementation(kotlin("test-junit5"))
    testImplementation("com.squareup.okhttp3:mockwebserver3:$okhttp")
    testImplementation("com.android.tools:r8:9.5.34")
}

java {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_21
        allWarningsAsErrors = true
    }
}

application {
    mainClass = "com.ishiroart.kaniyomi.bridge.MainKt"
    applicationDefaultJvmArgs = listOf("-Xss64m") // See the Dockerfile.
}

tasks.test {
    useJUnitPlatform()
    maxHeapSize = "512m"
    inputs.files(fixture.output)
    val classes = fixture.output.classesDirs
    val libraries = fixture.compileClasspath
    doFirst {
        systemProperty("fixture.classes", classes.asPath)
        systemProperty("fixture.libraries", libraries.asPath)
    }
}
