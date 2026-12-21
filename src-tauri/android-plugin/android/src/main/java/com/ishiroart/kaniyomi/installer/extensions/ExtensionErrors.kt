package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.network.HttpException
import eu.kanade.tachiyomi.network.interceptor.CloudflareChallengeException
import org.json.JSONObject
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.UnknownHostException
import java.net.UnknownServiceException
import javax.net.ssl.SSLException

/** Error whose message is already meant for the user. */
internal class ApkExtensionException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** Turns anything an extension may throw into a message for the user. */
internal fun describeExtensionError(error: Throwable): String {
    // Reflection, OkHttp and RxJava wrap the interesting error.
    val chain = generateSequence(error) { it.cause }.take(8).toList()
    // The prefix is for the rest of Kaniyomi, which shows when the site can be used again.
    chain.firstNotNullOfOrNull { it as? HostCooldownException }?.let { return "[cooldown ${it.details}] ${it.message}" }
    chain.firstNotNullOfOrNull(::describeKnown)?.let { return it }
    val root = chain.last()
    return "La extensión falló: ${root.message?.takeIf { it.isNotBlank() } ?: root.javaClass.simpleName}"
}

/** Splits, in the text of a rejected call, what the user reads from what the log keeps. See `failure.rs`. */
internal const val FAILURE_MARK = '\u001e'
private const val FRAMES = 12
private const val MAX_FAILURE_CHARS = 3500

/** Frames of these packages do not say which part of the extension failed. */
private val PLUMBING = listOf("java.", "javax.", "android.", "dalvik.", "libcore.", "sun.", "jdk.", "kotlin.", "kotlinx.", "okhttp3.", "okio.", "rx.", "com.android.")

/** [describeExtensionError] and, behind [FAILURE_MARK], the exception. A paused site has nothing to add. */
internal fun describeWithFailure(error: Throwable): String {
    val message = describeExtensionError(error)
    if (message.startsWith("[cooldown ")) return message
    val at = failingFrame(error)
    return message + FAILURE_MARK + JSONObject().putOpt("at", at?.toString()).put("stack", failureStack(error))
}

/** The root cause with its first frames, and one line for each exception that wrapped it. */
internal fun failureStack(error: Throwable): String {
    val chain = generateSequence(error) { it.cause }.take(8).toList().asReversed()
    val lines = chain.flatMapIndexed { i, e ->
        // `toString` may be the extension's own.
        val head = e.javaClass.name + (runCatching { e.message }.getOrNull()?.let { ": ${it.take(500)}" } ?: "")
        listOf(if (i == 0) head else "Wrapped by: $head") + e.stackTrace.take(if (i == 0) FRAMES else 2).map { "\tat $it" }
    }
    return lines.joinToString("\n").take(MAX_FAILURE_CHARS)
}

/** The first frame of the extension or of Kaniyomi, in the cause that is nearest to the problem. */
private fun failingFrame(error: Throwable): StackTraceElement? =
    generateSequence(error) { it.cause }.take(8).toList().asReversed().firstNotNullOfOrNull { e ->
        e.stackTrace.firstOrNull { frame -> PLUMBING.none(frame.className::startsWith) }
    }

private fun describeKnown(e: Throwable): String? = when (e) {
    is ApkExtensionException, is CloudflareChallengeException -> e.message
    // ExceptionInInitializerError only wraps the cause, which is next in the chain.
    is ExceptionInInitializerError -> null
    is LinkageError, is ClassNotFoundException ->
        "La extensión no es compatible con esta versión de Kaniyomi (${e.javaClass.simpleName}: ${e.message})"
    is OutOfMemoryError -> "No hay memoria suficiente para ejecutar la extensión"
    is HttpException -> when (e.code) {
        403, 503 -> "El sitio bloqueó la petición (HTTP ${e.code}), posiblemente por Cloudflare"
        else -> "El sitio respondió con un error HTTP ${e.code}"
    }
    is UnknownHostException -> "No se pudo encontrar el sitio. Revisa tu conexión (${e.message})"
    is UnknownServiceException ->
        if (e.message.orEmpty().startsWith("CLEARTEXT")) {
            // Typically a server at home, whose address the user types in the settings of the source.
            "Kaniyomi no se conecta a direcciones http://, que viajan sin cifrar. " +
                "Si es tu propio servidor, pon su dirección https:// en los ajustes de la fuente"
        } else {
            "Android bloqueó la conexión con el sitio: ${e.message}"
        }
    is ConnectException -> "No se pudo conectar con el sitio: ${e.message}"
    is SSLException -> "Falló la conexión segura con el sitio: ${e.message}"
    is InterruptedIOException -> "El sitio tardó demasiado en responder"
    is UnsupportedOperationException -> "La extensión no admite esta operación"
    else -> null
}
