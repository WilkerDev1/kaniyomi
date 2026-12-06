package com.ishiroart.kaniyomi.bridge

import com.android.apksig.ApkSigner
import com.android.apksig.KeyConfig
import com.android.tools.r8.D8
import com.android.tools.r8.D8Command
import com.android.tools.r8.OutputMode
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.io.path.readBytes

/** Builds extension APKs like the Android SDK does, from the classes of the `fixture` source set. */
internal object TestApk {
    const val PKG = "eu.kanade.tachiyomi.animeextension.all.fixture"

    private val work: Path = Files.createTempDirectory("test-apk").also { it.toFile().deleteOnExit() }

    private val dex: ByteArray by lazy {
        fun paths(property: String) = System.getProperty(property).split(File.pathSeparator).filter { it.isNotEmpty() }.map(Path::of)
        val classes = paths("fixture.classes").filter(Files::isDirectory)
            .flatMap { dir -> dir.toFile().walk().filter { it.extension == "class" }.map(File::toPath) }
        D8.run(
            D8Command.builder()
                .addProgramFiles(classes)
                .addClasspathFiles(paths("fixture.libraries").filter { it.toString().endsWith(".jar") })
                .addLibraryResourceProvider(com.android.tools.r8.JdkClassFileProvider.fromSystemJdk())
                .setMinApiLevel(24)
                .setOutput(work, OutputMode.DexIndexed)
                .build(),
        )
        work.resolve("classes.dex").readBytes()
    }

    fun build(
        pkg: String = PKG,
        versionName: String = "16.1",
        feature: String = "tachiyomi.animeextension",
        sourceClass: String = "fixture.Factory",
        signer: String? = "author",
        dex: ByteArray = this.dex,
    ): ByteArray {
        val unsigned = Files.createTempFile(work, "unsigned", ".apk")
        ZipOutputStream(Files.newOutputStream(unsigned)).use { zip ->
            fun add(name: String, bytes: ByteArray) {
                zip.putNextEntry(ZipEntry(name))
                zip.write(bytes)
            }
            add("AndroidManifest.xml", manifest(pkg, versionName, feature, sourceClass))
            add("classes.dex", dex)
            add("assets/studio.txt", "Estudio Fixture".toByteArray())
        }
        if (signer == null) return unsigned.readBytes()
        val signed = Files.createTempFile(work, "signed", ".apk")
        val (key, certificate) = identity(signer)
        ApkSigner.Builder(listOf(ApkSigner.SignerConfig.Builder(signer, KeyConfig.Jca(key), listOf(certificate)).build()))
            .setInputApk(unsigned.toFile())
            .setOutputApk(signed.toFile())
            .setV1SigningEnabled(false)
            .setV2SigningEnabled(true)
            .setV3SigningEnabled(false)
            .build()
            .sign()
        return signed.readBytes()
    }

    fun fingerprint(name: String): String =
        MessageDigest.getInstance("SHA-256").digest(identity(name).second.encoded).toHexString()

    private val identities = HashMap<String, Pair<PrivateKey, X509Certificate>>()

    private fun identity(name: String) = identities.getOrPut(name) {
        val file = work.resolve("$name.p12")
        val command = "${System.getProperty("java.home")}/bin/keytool -genkeypair -keystore $file -storetype PKCS12 " +
            "-storepass password -alias key -keyalg RSA -keysize 2048 -dname CN=$name"
        check(ProcessBuilder(command.split(' ')).redirectErrorStream(true).start().run { inputStream.readAllBytes(); waitFor() } == 0)
        val store = KeyStore.getInstance("PKCS12").apply { Files.newInputStream(file).use { load(it, "password".toCharArray()) } }
        store.getKey("key", "password".toCharArray()) as PrivateKey to store.getCertificate("key") as X509Certificate
    }

    /** Compiles the manifest. Attribute names are dropped, as resource shrinkers do, leaving only their ids. */
    fun manifest(
        pkg: String = PKG,
        versionName: String = "16.1",
        feature: String = "tachiyomi.animeextension",
        sourceClass: String = "fixture.Factory",
        utf8: Boolean = false,
    ): ByteArray {
        val ids = listOf(0x01010003, 0x01010024, 0x0101021b, 0x0101021c)
        val (name, value, versionCode, version) = listOf(0, 1, 2, 3)
        val strings = ArrayList(listOf("", "", "", ""))
        fun string(s: String) = strings.indexOf(s).takeIf { it >= ids.size } ?: strings.size.also { strings += s }

        val elements = ByteArrayOutputStream()
        fun element(tag: String, vararg attributes: Pair<Int, Any>) {
            val body = buffer(20 + attributes.size * 20)
            body.putInt(-1).putInt(string(tag)).putShort(20).putShort(20).putShort(attributes.size.toShort())
            body.putShort(0).putShort(0).putShort(0)
            for ((attribute, v) in attributes) {
                body.putInt(-1).putInt(attribute).putInt(-1).putShort(8).put(0)
                if (v is String) body.put(0x03).putInt(string(v)) else body.put(0x10).putInt(v as Int)
            }
            elements.write(chunk(0x0102, 16, buffer(8).putInt(1).putInt(-1).array() + body.array()))
        }
        element("manifest", versionCode to 7, version to versionName, string("package") to pkg)
        element("uses-feature", name to feature)
        element("application")
        element("meta-data", name to "tachiyomi.animeextension.class", value to sourceClass)
        element("meta-data", name to "tachiyomi.animeextension.nsfw", value to 1)
        element("meta-data", name to "aniyomix.name", value to "Extensión")

        val data = ByteArrayOutputStream()
        val offsets = strings.map { s ->
            data.size().also {
                val bytes = s.toByteArray(if (utf8) Charsets.UTF_8 else Charsets.UTF_16LE)
                if (utf8) data.write(byteArrayOf(s.length.toByte(), bytes.size.toByte())) else data.write(buffer(2).putShort(s.length.toShort()).array())
                data.write(bytes)
                data.write(ByteArray(if (utf8) 1 else 2))
            }
        }
        while (data.size() % 4 != 0) data.write(0)
        val pool = buffer(20 + offsets.size * 4)
        pool.putInt(strings.size).putInt(0).putInt(if (utf8) 1 shl 8 else 0).putInt(28 + offsets.size * 4).putInt(0)
        offsets.forEach(pool::putInt)

        val resources = buffer(ids.size * 4).also { ids.forEach(it::putInt) }.array()
        return chunk(0x0003, 8, chunk(0x0001, 28, pool.array() + data.toByteArray()) + chunk(0x0180, 8, resources) + elements.toByteArray())
    }

    private fun buffer(size: Int): ByteBuffer = ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN)

    private fun chunk(type: Int, headerSize: Int, rest: ByteArray): ByteArray =
        buffer(8).putShort(type.toShort()).putShort(headerSize.toShort()).putInt(8 + rest.size).array() + rest
}
