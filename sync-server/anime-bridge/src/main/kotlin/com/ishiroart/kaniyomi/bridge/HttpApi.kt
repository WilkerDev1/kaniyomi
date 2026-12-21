package com.ishiroart.kaniyomi.bridge

import android.net.Uri
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import kotlinx.serialization.serializer
import java.io.IOException
import java.net.InetSocketAddress
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** Both are shorter than the timeout of `kaniyomi-sync`'s proxy, so that the client gets our error. */
private const val CALL_TIMEOUT_MS = 120_000L
private const val INSTALL_TIMEOUT_MS = 210_000L

/** Urls may be long: some extensions store JSON in them. */
private const val MAX_BODY_BYTES = 1 shl 20

/** The REST API. It has no authentication: only `kaniyomi-sync` must be able to reach it. */
class HttpApi(private val bridge: AnimeBridge, address: InetSocketAddress) {

    private val server: HttpServer = HttpServer.create(address, 0)
    private val workers: ExecutorService = Executors.newFixedThreadPool(16)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    val port: Int get() = server.address.port

    init {
        server.executor = workers
        server.createContext("/", ::handle)
    }

    fun start() = server.start()

    fun stop() {
        server.stop(0)
        workers.shutdownNow()
    }

    private class Response(val status: Int, val json: String, val headers: Map<String, String> = emptyMap())

    private fun handle(exchange: HttpExchange) = exchange.use {
        val response = try {
            route(exchange)
        } catch (e: Throwable) {
            val error = describeError(e)
            if (error.status == 429) {
                log.warn("${exchange.requestMethod} ${exchange.requestURI.rawPath}: ${error.message}") // Nothing broke.
            } else if (e !is BridgeException || e.cause != null) {
                log.warn("${exchange.requestMethod} ${exchange.requestURI.rawPath} failed", e)
            }
            val headers = buildMap {
                error.retryAfterSec?.let { put("Retry-After", "$it") }
                error.cooldown?.let { put("X-Kaniyomi-Cooldown", it) }
            }
            Response(error.status, ApiJson.encodeToString(ErrorBody(error = error.message.orEmpty(), retryAfterSec = error.retryAfterSec)), headers)
        }
        if (response.status == 0) return@use
        try {
            val bytes = response.json.toByteArray()
            exchange.responseHeaders["Content-Type"] = "application/json; charset=utf-8"
            exchange.responseHeaders["Cache-Control"] = "no-store"
            response.headers.forEach { (name, value) -> exchange.responseHeaders[name] = value }
            if (exchange.requestMethod == "HEAD") {
                exchange.sendResponseHeaders(response.status, -1)
            } else {
                exchange.sendResponseHeaders(response.status, bytes.size.toLong())
                exchange.responseBody.write(bytes)
            }
        } catch (_: IOException) {
            // The client left.
        }
    }

    private fun route(exchange: HttpExchange): Response {
        val method = exchange.requestMethod.let { if (it == "HEAD") "GET" else it }
        val path = exchange.requestURI.rawPath.trim('/').split('/').map(Uri::decode)
        if (path == listOf("api", "local-stream")) {
            if (method != "GET") throw BridgeException(405, "Método no admitido: se esperaba GET")
            LocalStream.serve(exchange)
            return Response(0, "")
        }
        val query = Uri.parse("?" + exchange.requestURI.rawQuery.orEmpty())

        fun expect(expected: String) {
            if (method != expected) throw BridgeException(405, "Método no admitido: se esperaba $expected")
        }

        if (path == listOf("") || path == listOf("api", "health")) {
            expect("GET")
            return ok(Health(sourceCount = bridge.sources().size))
        }
        if (path == listOf("api", "extensions")) {
            expect("GET")
            return ok(bridge.extensions())
        }
        if (path == listOf("api", "extensions", "install")) {
            expect("POST")
            val request = exchange.readJson<InstallRequest>()
            return ok(call(INSTALL_TIMEOUT_MS) { bridge.install(request) })
        }
        if (path.size == 3 && path[0] == "api" && path[1] == "extensions") {
            expect("DELETE")
            return ok(call { bridge.uninstall(path[2]) })
        }
        if (path == listOf("api", "sources")) {
            expect("GET")
            return ok(bridge.sources())
        }
        if (path.size == 4 && path[0] == "api" && path[1] == "sources") {
            val id = path[2]
            when (path[3]) {
                "popular", "latest", "search", "filters" -> {
                    expect("GET")
                    if (path[3] == "filters") {
                        return Response(200, call { bridge.filters(id) }.toString())
                    }
                    val page = query.page()
                    return when (path[3]) {
                        "popular" -> ok(call { bridge.popular(id, page) })
                        "latest" -> ok(call { bridge.latest(id, page) })
                        else -> ok(call {
                            bridge.search(
                                id,
                                query.getQueryParameter("q").orEmpty().trim(),
                                page,
                                FilterJson.parse(query.getQueryParameter("filters")),
                            )
                        })
                    }
                }
                "details", "episodes", "videos" -> {
                    expect("POST")
                    val url = exchange.readJson<UrlRequest>().url.ifBlank { throw badRequest("Falta el parámetro «url»") }
                    return when (path[3]) {
                        "details" -> ok(call { bridge.details(id, url) })
                        "episodes" -> ok(call { bridge.episodes(id, url) })
                        else -> ok(call { bridge.videos(id, url) })
                    }
                }
            }
        }
        throw notFound("Ruta desconocida")
    }

    private fun Uri.page(): Int {
        val page = getQueryParameter("page") ?: return 1
        return page.toIntOrNull()?.takeIf { it >= 1 } ?: throw badRequest("«page» debe ser un número desde 1")
    }

    private inline fun <reified T> ok(body: T) = Response(200, ApiJson.encodeToString(serializer<T>(), body))

    private inline fun <reified T> HttpExchange.readJson(): T {
        val bytes = requestBody.readNBytes(MAX_BODY_BYTES + 1)
        if (bytes.size > MAX_BODY_BYTES) throw BridgeException(413, "La petición es demasiado grande")
        return try {
            ApiJson.decodeFromString(serializer<T>(), bytes.decodeToString())
        } catch (_: SerializationException) {
            throw badRequest("El cuerpo de la petición no es JSON válido")
        }
    }

    /** Extensions may throw anything, or block for ever. */
    private fun <T : Any> call(timeoutMs: Long = CALL_TIMEOUT_MS, block: suspend () -> T): T = runBlocking {
        // Not a child of the timeout: an extension stuck in blocking code cannot be cancelled.
        val work = scope.async { runCatching { block() } }
        val result = withTimeoutOrNull(timeoutMs) { work.await() }
        if (result == null) {
            work.cancel()
            throw BridgeException(504, "La extensión tardó demasiado en responder")
        }
        result.getOrThrow()
    }
}

private inline fun HttpExchange.use(block: () -> Unit) = try {
    block()
} finally {
    close()
}
