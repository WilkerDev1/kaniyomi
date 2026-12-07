package com.ishiroart.kaniyomi.bridge

import eu.kanade.tachiyomi.network.HttpException
import rx.exceptions.OnErrorThrowable
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/** Wait suggested to the client when the site did not say. */
private const val DEFAULT_RETRY_AFTER_SEC = 60L

/** Error whose message is already meant for the user, answered with the HTTP [status]. */
class BridgeException(
    val status: Int,
    message: String,
    cause: Throwable? = null,
    /** With 429: when to try again. */
    val retryAfterSec: Long? = null,
    /** With 429, if the site is being left alone: `<until ms>;<reason>`, the same header as the app's own proxy. */
    val cooldown: String? = null,
) : Exception(message, cause)

internal fun badRequest(message: String) = BridgeException(400, message)
internal fun notFound(message: String) = BridgeException(404, message)

/** The extension or its site failed, as opposed to the request or the bridge. */
internal fun sourceFailed(message: String) = BridgeException(502, message)

/** Turns anything an extension may throw into a message for the user. */
internal fun describeError(error: Throwable): BridgeException {
    // Reflection, OkHttp and RxJava wrap the interesting error. RxJava also adds a fake cause to it.
    val chain = generateSequence(error) { it.cause }.take(8).filter { it !is OnErrorThrowable.OnNextValue }.toList()
    chain.firstNotNullOfOrNull { it as? BridgeException }?.let { return it }
    chain.firstNotNullOfOrNull { it as? HostCooldownException }?.let {
        val left = (it.cooldown.until - System.currentTimeMillis() + 999) / 1000
        return BridgeException(429, it.message.orEmpty(), retryAfterSec = left.coerceAtLeast(1), cooldown = "${it.cooldown.until};${it.cooldown.reason.id}")
    }
    if (chain.any { it is HttpException && it.code == 429 }) {
        return BridgeException(429, "El sitio ha recibido demasiadas peticiones y pide esperar", retryAfterSec = DEFAULT_RETRY_AFTER_SEC)
    }
    val root = chain.last()
    return sourceFailed(
        chain.firstNotNullOfOrNull(::describeKnown)
            ?: "La extensión falló: ${root.message?.takeIf { it.isNotBlank() } ?: root.javaClass.simpleName}",
    )
}

private fun describeKnown(e: Throwable): String? = when (e) {
    // ExceptionInInitializerError only wraps the cause, which is next in the chain.
    is ExceptionInInitializerError -> null
    is LinkageError, is ClassNotFoundException ->
        "La extensión no es compatible con el puente de anime (${e.javaClass.simpleName}: ${e.message})"
    is HttpException -> when (e.code) {
        403, 503 -> "El sitio bloqueó la petición (HTTP ${e.code}), posiblemente por Cloudflare"
        else -> "El sitio respondió con un error HTTP ${e.code}"
    }
    is UnknownHostException -> "No se pudo encontrar el sitio (${e.message})"
    is ConnectException -> "No se pudo conectar con el sitio: ${e.message}"
    is SSLException -> "Falló la conexión segura con el sitio: ${e.message}"
    is InterruptedIOException -> "El sitio tardó demasiado en responder"
    is UnsupportedOperationException -> "La extensión no admite esta operación: ${e.message.orEmpty()}".removeSuffix(": ")
    else -> null
}
