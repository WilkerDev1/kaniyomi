package com.ishiroart.kaniyomi.bridge

import com.android.apksig.ApkVerifier
import com.googlecode.d2j.dex.BaseDexExceptionHandler
import com.googlecode.d2j.dex.Dex2jar
import com.googlecode.d2j.reader.BaseDexFileReader
import com.googlecode.d2j.reader.DexFileReader
import com.googlecode.d2j.reader.MultiDexFileReader
import java.io.IOException
import java.nio.file.Path
import java.security.MessageDigest
import java.util.zip.ZipFile

private const val FEATURE = "tachiyomi.animeextension"
private const val MAX_MANIFEST_BYTES = 1L shl 20

/** Uncompressed. Real extensions are below 3 MiB; translating takes many times this in memory. */
private const val MAX_DEX_BYTES = 24L shl 20

/** Signatures are checked like this version and later ones do: API 28, Android 9. */
private const val MIN_ANDROID = 28

private val DEX_NAME = Regex("""classes\d*\.dex""")
private val PKG_NAME = Regex("""[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+""")

/** Package names become file names, so nothing else is accepted. */
internal fun checkPkg(pkg: String): String =
    if (pkg.length <= 200 && PKG_NAME.matches(pkg)) pkg else throw badRequest("Nombre de paquete no válido: ${pkg.take(200)}")

/** A verified Aniyomi extension APK. */
internal class ApkPackage private constructor(
    private val file: Path,
    val pkg: String,
    val versionCode: Int,
    val versionName: String,
    val name: String,
    val nsfw: Boolean,
    /** Names of the classes that implement `AnimeSource` or `AnimeSourceFactory`. */
    val sourceClasses: List<String>,
    /** SHA-256 of each certificate that signed the APK. */
    val signers: Set<String>,
) {
    /** Translates the Dalvik code of the APK to JVM classes, stored in [jar]. */
    fun translateTo(jar: Path) {
        val failures = ArrayList<String>()
        val handler = object : BaseDexExceptionHandler() {
            override fun handleFileException(e: Exception) {
                throw IllegalStateException(e)
            }

            override fun handleMethodTranslateException(
                method: com.googlecode.d2j.Method,
                node: com.googlecode.d2j.node.DexMethodNode,
                visitor: org.objectweb.asm.MethodVisitor,
                e: Exception,
            ) {
                // The method is replaced by one that throws: the rest may still be useful.
                failures += "$method: $e"
                super.handleMethodTranslateException(method, node, visitor, e)
            }
        }
        try {
            Dex2jar.from(dexReader())
                .withExceptionHandler(handler)
                .skipDebug(false)
                .topoLogicalSort()
                .computeFrames(true)
                // Otherwise `Result.constructor-impl` and the like become `constructor_impl`.
                .dontSanitizeNames(true)
                .to(jar)
        } catch (e: Exception) {
            throw BridgeException(422, "No se pudo convertir el código de la extensión", e)
        }
        if (failures.isNotEmpty()) log.warn("$pkg: ${failures.size} methods could not be translated, such as ${failures[0]}")
    }

    private fun dexReader(): BaseDexFileReader = ZipFile(file.toFile()).use { zip ->
        val entries = zip.entries().asSequence().filter { DEX_NAME.matches(it.name) }.sortedBy { it.name }.toList()
        if (entries.isEmpty()) throw BridgeException(422, "El APK no contiene código")
        var budget = MAX_DEX_BYTES
        val files = entries.associateTo(LinkedHashMap()) { entry ->
            // The declared size may lie, so the limit applies to what is read.
            val bytes = zip.getInputStream(entry).use { it.readNBytes(budget.toInt() + 1) }
            budget -= bytes.size
            if (budget < 0) throw BridgeException(413, "El código de la extensión es demasiado grande")
            entry.name to bytes
        }
        files.values.singleOrNull()?.let(::DexFileReader) ?: MultiDexFileReader(files.map { (_, bytes) -> DexFileReader(bytes) })
    }

    companion object {
        /** Checks that [file] is a signed anime extension and reads its manifest. */
        fun read(file: Path): ApkPackage {
            val manifest = try {
                ZipFile(file.toFile()).use { zip ->
                    val entry = zip.getEntry("AndroidManifest.xml") ?: throw IOException("No manifest")
                    if (entry.size > MAX_MANIFEST_BYTES) throw IOException("The manifest is too big")
                    BinaryManifest.parse(zip.getInputStream(entry).use { it.readNBytes(MAX_MANIFEST_BYTES.toInt()) })
                        // `ZipFile` does not check the CRC, so a damaged manifest may still parse. A bad name in
                        // it is the fault of the file, not of the request.
                        .also { checkPkg(it.pkg) }
                }
            } catch (e: Exception) {
                throw BridgeException(422, "El archivo descargado no es un APK válido", e)
            }
            val pkg = manifest.pkg
            val classes = (manifest.metaData["$FEATURE.class"] as? String).orEmpty()
                .split(';')
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .map { if (it.startsWith('.')) pkg + it else it }
            if (FEATURE !in manifest.features || classes.isEmpty()) {
                throw BridgeException(422, "El APK no es una extensión de anime de Aniyomi")
            }
            return ApkPackage(
                file = file,
                pkg = pkg,
                versionCode = manifest.versionCode,
                versionName = manifest.versionName,
                name = manifest.metaData["aniyomix.name"] as? String ?: pkg.substringAfterLast('.'),
                nsfw = manifest.metaData["$FEATURE.nsfw"] == 1 || (manifest.metaData["aniyomix.contentWarning"] as? Int ?: 0) > 0,
                sourceClasses = classes,
                signers = signers(file),
            )
        }

        private fun signers(file: Path): Set<String> {
            val result = try {
                ApkVerifier.Builder(file.toFile()).setMinCheckedPlatformVersion(MIN_ANDROID).build().verify()
            } catch (e: Exception) {
                throw BridgeException(422, "No se pudo comprobar la firma del APK", e)
            }
            if (!result.isVerified) {
                log.warn("Invalid signature: ${result.allErrors.joinToString()}")
                throw BridgeException(422, "La firma del APK no es válida")
            }
            return result.signerCertificates.mapTo(sortedSetOf()) { certificate ->
                MessageDigest.getInstance("SHA-256").digest(certificate.encoded).toHexString()
            }
        }
    }
}
