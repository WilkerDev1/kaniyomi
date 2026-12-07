// The Android plugin and sync-server/anime-bridge have the same copy of this file. Change both.
package com.ishiroart.kaniyomi.installer.extensions

import android.util.Log
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.Call
import okhttp3.CompressionInterceptor
import okhttp3.Gzip
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response
import okhttp3.brotli.Brotli
import okhttp3.zstd.Zstd
import okio.Buffer
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

private const val SECOND = 1_000L
private const val MINUTE = 60 * SECOND
private const val HOUR = 60 * MINUTE

private const val MIN_RETRY_AFTER = 5 * SECOND
private const val MAX_COOLDOWN = 6 * HOUR

/** Shorter cooldowns are not worth writing to disk. */
private const val PERSIST_OVER = MINUTE

/** A site that behaved, or was not used, for this long after a cooldown starts again from the first step. */
private const val STRIKES_LAST = 24 * HOUR

/** How far back the clock may go before it counts as a change of the clock. */
private const val CLOCK_SLACK = MINUTE

/** How often a request that waits for its turn checks that it still makes sense. */
private const val POLL_MS = 100L

/** Hosts whose traffic is remembered. Those without requests are forgotten past it. */
private const val MAX_IDLE_HOSTS = 512

private const val PEEK_BYTES = 4096L
private const val MAX_PEEKED_TEXT = 64 * 1024L

private val RATE_LIMIT_STEPS = longArrayOf(1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE)

private val MEDIA_PATH = Regex(
    """\.(avif|bmp|gif|ico|jfif|jpe?g|jxl|png|svg|webp|aac|key|m3u8|m4a|m4s|mkv|mp3|mp4|mpd|ogg|ts|webm|ass|srt|vtt)$""",
    RegexOption.IGNORE_CASE,
)

/** Cloudflare's "Access denied" pages for banned addresses and firewall rules, with their tags removed. */
private val BAN_CODE = Regex("""\berror(?:[\s_:"'-]|code)*(1006|1007|1008|1106|1020)\b""", RegexOption.IGNORE_CASE)

/** Cloudflare refuses an image used by another site. It says nothing about the visitor. */
private val HOTLINK_CODE = Regex("""\berror(?:[\s_:"'-]|code)*1011\b""", RegexOption.IGNORE_CASE)
private val HTML_TAG = Regex("<[^>]*>")

/** Tag of the requests that are known to be for an image or a video, whatever their url looks like. */
object MediaRequest

enum class CooldownReason(val id: String) {
    RATE_LIMITED("rate_limited"),
    CHALLENGE("challenge"),
    BLOCKED("blocked"),
    ;

    /** The [strike]th time in a row, which starts at 1. */
    internal fun duration(strike: Int): Long = when (this) {
        RATE_LIMITED -> RATE_LIMIT_STEPS[(strike - 1).coerceIn(RATE_LIMIT_STEPS.indices)]
        CHALLENGE -> (10 * MINUTE shl (strike - 1).coerceIn(0, 10)).coerceAtMost(2 * HOUR)
        BLOCKED -> (30 * MINUTE shl (strike - 1).coerceIn(0, 10)).coerceAtMost(6 * HOUR)
    }

    internal fun describe(host: String): String = when (this) {
        RATE_LIMITED -> "$host ha recibido demasiadas peticiones y pide esperar"
        CHALLENGE -> "$host está protegido por una comprobación anti-bots que Kaniyomi no puede superar"
        BLOCKED -> "$host ha bloqueado el acceso desde esta conexión"
    }
}

/** A `HostCooldown` of `shared/types.ts`. */
data class HostCooldown(
    val host: String,
    /** Unix time in milliseconds. */
    val until: Long,
    val reason: CooldownReason,
    val strikes: Int,
    val httpStatus: Int?,
    val message: String,
)

/** The site asked to be left alone, so the request was not sent or not repeated. The message is for the user. */
class HostCooldownException internal constructor(val cooldown: HostCooldown, now: Long) :
    IOException("${cooldown.message}. ${retryHint(cooldown.until - now)}") {

    /** `host=… until=… reason=…`, as the rest of Kaniyomi reads it. */
    val details: String get() = "host=${cooldown.host} until=${cooldown.until} reason=${cooldown.reason.id}"
}

private fun retryHint(ms: Long): String {
    val seconds = ((ms + SECOND - 1) / SECOND).coerceAtLeast(1)
    val minutes = (seconds + 59) / 60
    val time = when {
        seconds < 60 -> "$seconds s"
        minutes < 60 -> "$minutes min"
        minutes % 60 == 0L -> "${minutes / 60} h"
        else -> "${minutes / 60} h ${minutes % 60} min"
    }
    return "Vuelve a intentarlo en $time"
}

/**
 * Keeps extensions from hammering a site, and leaves a site alone once it says so.
 *
 * Every host has a limit of simultaneous requests and of requests per second. An answer that means
 * "stop" (HTTP 429, an anti-bot challenge, a ban) starts a cooldown during which requests to that host
 * fail at once, without reaching it. Challenges are only recognized, never solved.
 *
 * It needs both [HostGuardPrecheckInterceptor] and [HostGuardNetworkInterceptor].
 */
class HostGuard internal constructor(
    private val now: () -> Long = System::currentTimeMillis,
    private val maxConcurrent: Int = 5, // OkHttp's own default, which blocking calls ignore.
    private val maxPerSecond: Int = 4,
) {
    private class Entry(
        var reason: CooldownReason,
        var since: Long,
        var until: Long,
        var strikes: Int,
        var httpStatus: Int?,
        /** Requests with a lower number were sent before the cooldown: they know nothing about its end. */
        var sequence: Long,
    ) {
        var trialGranted = false
        var trialCall: Call? = null
        var trialSent = false
    }

    private class Traffic(maxConcurrent: Int) {
        val permits = Semaphore(maxConcurrent, true)

        /** When the latest requests were, or will be, sent. In nanoseconds. */
        val slots = ArrayDeque<Long>()
        val idle: Boolean get() = synchronized(slots) { slots.isEmpty() || System.nanoTime() - slots.last > 1_000_000_000L }
    }

    /** Also guards what is inside each entry. */
    private val entries = HashMap<String, Entry>()
    private val traffic = ConcurrentHashMap<String, Traffic>()
    private val sequence = AtomicLong()

    /** Hosts for which this thread already holds a permit. */
    private val held = ThreadLocal<Set<String>>()

    private val fileLock = Any()
    private var file: File? = null

    // ── For the app ─────────────────────────────────────────────────────────

    /** Remembers long cooldowns in [target], and restores those it has. */
    fun persistTo(target: File) {
        synchronized(fileLock) {
            file = target
            val saved = try {
                if (target.isFile) parse(target.readText()) else emptyMap()
            } catch (e: Exception) {
                Log.w("HostGuard", "Ignoring a damaged ${target.name}", e)
                emptyMap()
            }
            synchronized(entries) { for ((host, entry) in saved) if (host !in entries) entries[host] = entry }
        }
    }

    fun cooldowns(): List<HostCooldown> = synchronized(entries) {
        entries.keys.toList().mapNotNull { host -> active(host)?.describe(host) }.sortedBy { it.host }
    }

    /** Ends the cooldown of [host], or all of them, and forgets how many there were in a row. */
    fun reset(host: String?) {
        synchronized(entries) { if (host == null) entries.clear() else entries.remove(normalize(host)) }
        save()
    }

    /** Lets one request through to [host], or to each host. Its answer decides whether the cooldown ends. */
    fun grantTrial(host: String?) = synchronized(entries) {
        val hosts = if (host == null) entries.keys.toList() else listOf(normalize(host))
        hosts.mapNotNull(::active).forEach { if (it.trialCall == null) it.trialGranted = true }
    }

    /** Fails if a request to [url] would. Unlike a request, it does not use up the trial. */
    fun requireAvailable(url: String) {
        val host = url.toHttpUrlOrNull()?.let(::keyOf) ?: return
        synchronized(entries) { active(host)?.takeUnless { it.trialGranted }?.let { throw failure(host, it) } }
    }

    // ── For the interceptors ────────────────────────────────────────────────

    /** Fails if [host] is in a cooldown, unless [call] is, or becomes, its trial. */
    internal fun admit(host: String, call: Call): Unit = synchronized(entries) {
        val entry = active(host) ?: return
        if (entry.trialCall === call) return
        if (!entry.trialGranted) throw failure(host, entry)
        entry.trialGranted = false
        entry.trialCall = call
        entry.trialSent = false
    }

    /** [call] ended. If it never reached the host (e.g. it was in the cache) the trial is still available. */
    internal fun release(call: Call) = synchronized(entries) {
        for (entry in entries.values) {
            if (entry.trialCall !== call) continue
            entry.trialCall = null
            entry.trialGranted = !entry.trialSent
        }
    }

    /** Runs [send] when it is the turn of [call], and fails if the answer, or a previous one, starts a cooldown. */
    internal fun send(host: String, call: Call, request: Request, send: () -> Response): Response {
        val media = isMedia(request)
        return withPermit(host, call) { traffic ->
            if (!media) pace(traffic, host, call)
            admit(host, call)
            val number = sequence.incrementAndGet()
            synchronized(entries) { entries[host]?.let { if (it.trialCall === call) it.trialSent = true } }
            // Without an answer (no network, timeout…) there is nothing to learn about the site.
            val response = send()
            val error = try {
                observe(host, number, media, response)
            } catch (e: Throwable) {
                response.close()
                throw e
            }
            if (error != null) {
                response.close()
                throw error
            }
            response
        }
    }

    /**
     * Up to [maxConcurrent] requests wait for the headers of their answer at once, like in OkHttp's
     * dispatcher. Bodies do not count, since extensions may never close them.
     */
    private fun withPermit(host: String, call: Call, block: (Traffic) -> Response): Response {
        if (traffic.size > MAX_IDLE_HOSTS) traffic.values.removeAll { it.permits.availablePermits() == maxConcurrent && it.idle }
        val state = traffic.getOrPut(host) { Traffic(maxConcurrent) }
        // An interceptor of the extension may send another request in the middle of this one.
        val outer = held.get().orEmpty()
        if (host in outer) return block(state)
        waitUntil(host, call) { state.permits.tryAcquire(POLL_MS, TimeUnit.MILLISECONDS) }
        held.set(outer + host)
        try {
            return block(state)
        } finally {
            if (outer.isEmpty()) held.remove() else held.set(outer)
            state.permits.release()
        }
    }

    /** At most [maxPerSecond] requests in any second. Extensions with a stricter limit never wait here. */
    private fun pace(traffic: Traffic, host: String, call: Call) {
        val slot = synchronized(traffic.slots) {
            val time = System.nanoTime()
            val earliest = if (traffic.slots.size < maxPerSecond) time else traffic.slots.removeFirst() + 1_000_000_000L
            (if (earliest - time > 0) earliest else time).also(traffic.slots::addLast)
        }
        waitUntil(host, call) {
            val left = slot - System.nanoTime()
            if (left > 0) TimeUnit.NANOSECONDS.sleep(minOf(left, POLL_MS * 1_000_000))
            slot - System.nanoTime() <= 0
        }
    }

    // Not inline: R8 keeps a standalone copy whose InlineMarker calls inside synchronized are rejected by ART.
    private fun waitUntil(host: String, call: Call, attempt: () -> Boolean) {
        try {
            while (!attempt()) {
                if (call.isCanceled()) throw IOException("Canceled")
                synchronized(entries) {
                    active(host)?.takeUnless { it.trialCall === call || it.trialGranted }?.let { throw failure(host, it) }
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw InterruptedIOException("interrupted")
        }
    }

    // ── Cooldowns ───────────────────────────────────────────────────────────

    private class Verdict(val reason: CooldownReason, val retryAfter: Long? = null)

    private fun observe(host: String, number: Long, media: Boolean, response: Response): HostCooldownException? {
        val verdict = classify(response, media)
        if (verdict == null) {
            // Other errors do not tell whether the site still refuses requests.
            if (response.code < 400 || response.code == 404) recover(host, number)
            return null
        }
        val error = synchronized(entries) { failure(host, start(host, number, verdict, response.code)) }
        save()
        return error
    }

    private fun recover(host: String, number: Long) {
        synchronized(entries) {
            val entry = entries[host] ?: return
            if (number < entry.sequence) return
            entries.remove(host)
        }
        save()
    }

    private fun start(host: String, number: Long, verdict: Verdict, httpStatus: Int): Entry {
        val time = now()
        val previous = entries[host]?.also { it.adjustToClock(time) }?.takeIf { time < it.until + STRIKES_LAST }
        // Sent along with the one that started the cooldown: it is the same strike.
        val late = previous != null && number < previous.sequence
        val strikes = if (late) previous.strikes else (previous?.strikes ?: 0) + 1
        val until = time + (verdict.retryAfter ?: verdict.reason.duration(strikes))
        if (late) {
            if (until > previous.until + SECOND) {
                previous.since = time
                previous.until = until
                previous.reason = verdict.reason
                previous.httpStatus = httpStatus
            }
            return previous
        }
        return Entry(verdict.reason, time, until, strikes, httpStatus, sequence.incrementAndGet()).also { entries[host] = it }
    }

    private fun classify(response: Response, media: Boolean): Verdict? {
        val code = response.code
        if (code == 429) return Verdict(CooldownReason.RATE_LIMITED, retryAfter(response))
        // MangaDex sends suspicious visitors there.
        if (code in 300..399 && response.header("Location").orEmpty().contains("/edge/challenge")) {
            return Verdict(CooldownReason.CHALLENGE)
        }
        val challenged = response.header("cf-mitigated").equals("challenge", ignoreCase = true)
        if (code != 403 && code != 503) return if (challenged) Verdict(CooldownReason.CHALLENGE) else null

        val type = response.header("Content-Type").orEmpty().lowercase()
        val text = if (code == 403 && !type.isMediaType()) peekText(response) else ""
        if (BAN_CODE.containsMatchIn(text)) return Verdict(CooldownReason.BLOCKED)
        if (challenged) return Verdict(CooldownReason.CHALLENGE)
        if (!response.header("Server").orEmpty().startsWith("cloudflare", ignoreCase = true)) return null
        // Cloudflare also passes on the errors of the site itself. Its own are web pages, never JSON or an
        // image, so a chapter that needs an account or a missing Referer do not stop the whole site.
        val itsOwn = if (media) "html" in type && !HOTLINK_CODE.containsMatchIn(text) else "json" !in type && !type.isMediaType()
        return if (itsOwn) Verdict(CooldownReason.CHALLENGE) else null
    }

    private fun retryAfter(response: Response): Long? {
        val header = response.header("Retry-After")?.trim().orEmpty()
        val wait = when {
            // Too many digits for a Long is still a number.
            header.isNotEmpty() && header.all(Char::isDigit) -> (header.toLongOrNull() ?: Long.MAX_VALUE).coerceAtMost(MAX_COOLDOWN) * SECOND
            else -> response.headers.getDate("Retry-After")?.let { it.time - now() }
        } ?: response.header("X-RateLimit-Retry-After")?.trim()?.toLongOrNull()
            ?.takeIf { it in 1..Long.MAX_VALUE / SECOND }?.let { it * SECOND - now() }
        return wait?.coerceIn(MIN_RETRY_AFTER, MAX_COOLDOWN)
    }

    /** Start of the body without its tags. Extensions and OkHttp decompress it later than this. */
    private fun peekText(response: Response): String = try {
        val bytes = response.peekBody(PEEK_BYTES).bytes()
        val algorithm: CompressionInterceptor.DecompressionAlgorithm? =
            listOf(Gzip, Brotli, Zstd).firstOrNull { it.encoding.equals(response.header("Content-Encoding"), ignoreCase = true) }
        val text = if (algorithm == null) {
            bytes.decodeToString()
        } else {
            val plain = Buffer()
            try {
                algorithm.decompress(Buffer().write(bytes)).use {
                    do {
                        val count = it.read(plain, PEEK_BYTES)
                    } while (count != -1L && plain.size < MAX_PEEKED_TEXT)
                }
            } catch (_: IOException) {
                // Expected, as the input is cut.
            }
            plain.readUtf8()
        }
        text.replace(HTML_TAG, " ")
    } catch (_: IOException) {
        ""
    }

    /** Call it, and use what it returns, with [entries] locked. */
    private fun active(host: String): Entry? {
        val entry = entries[host] ?: return null
        val time = now()
        entry.adjustToClock(time)
        return entry.takeIf { time < it.until }
    }

    /** After the clock goes back, a cooldown would last until it catches up. */
    private fun Entry.adjustToClock(time: Long) {
        if (time >= since - CLOCK_SLACK) return
        until = time + (until - since)
        since = time
    }

    private fun Entry.describe(host: String) = HostCooldown(host, until, reason, strikes, httpStatus, reason.describe(host))

    private fun failure(host: String, entry: Entry) = HostCooldownException(entry.describe(host), now())

    // ── Disk ────────────────────────────────────────────────────────────────

    private fun save() {
        synchronized(fileLock) {
            val target = file ?: return
            val time = now()
            val saved = synchronized(entries) {
                entries.values.removeAll { time >= it.until + STRIKES_LAST }
                entries.filterValues { it.until - it.since > PERSIST_OVER }.map { (host, it) ->
                    JsonObject(
                        mapOf(
                            "host" to JsonPrimitive(host),
                            "since" to JsonPrimitive(it.since),
                            "until" to JsonPrimitive(it.until),
                            "reason" to JsonPrimitive(it.reason.id),
                            "strikes" to JsonPrimitive(it.strikes),
                            "httpStatus" to JsonPrimitive(it.httpStatus),
                        ),
                    )
                }
            }
            try {
                if (saved.isEmpty()) {
                    target.delete()
                } else {
                    val temp = File(target.path + ".tmp")
                    temp.writeText(JsonArray(saved).toString())
                    if (!temp.renameTo(target)) throw IOException("Cannot replace $target")
                }
            } catch (e: Exception) {
                Log.w("HostGuard", "Cannot save the cooldowns", e)
            }
        }
    }

    private fun parse(text: String): Map<String, Entry> {
        val time = now()
        return Json.parseToJsonElement(text).jsonArray.mapNotNull { element ->
            val json = element.jsonObject
            fun number(key: String) = json[key]?.jsonPrimitive?.longOrNull
            val host = json["host"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val reason = CooldownReason.entries.find { it.id == json["reason"]?.jsonPrimitive?.contentOrNull } ?: return@mapNotNull null
            val since = number("since") ?: return@mapNotNull null
            val length = ((number("until") ?: return@mapNotNull null) - since).coerceIn(0, MAX_COOLDOWN)
            val strikes = json["strikes"]?.jsonPrimitive?.intOrNull?.coerceAtLeast(1) ?: 1
            val entry = Entry(reason, since, since + length, strikes, json["httpStatus"]?.jsonPrimitive?.intOrNull, sequence = 0)
            entry.adjustToClock(time)
            if (time < entry.until + STRIKES_LAST) host to entry else null
        }.toMap()
    }

    companion object {
        /** The one used by every extension. */
        val shared = HostGuard()

        /** What [url] counts as, or null for the user's own network, which is never limited. */
        fun keyOf(url: HttpUrl): String? {
            if (isLocal(url.host)) return null
            val port = if (url.port == HttpUrl.defaultPort(url.scheme)) "" else ":${url.port}"
            val host = if (':' in url.host) "[${url.host}]" else url.host
            return normalize(host + port)
        }

        private fun normalize(host: String): String {
            val full = host.trim().lowercase().removePrefix("www.")
            val name = full.substringBefore(':')
            // Its API, covers and site share the same limits.
            return if (name.endsWith(".mangadex.org")) "mangadex.org" + full.removePrefix(name) else full
        }

        /** By name only: asking the DNS here would block. */
        internal fun isLocal(host: String): Boolean {
            if (':' in host) {
                val start = host.substringBefore(':').toIntOrNull(16) ?: 0
                return host == "::1" || host == "::" || start and 0xfe00 == 0xfc00 || start and 0xffc0 == 0xfe80
            }
            val parts = host.split('.')
            val ip = parts.mapNotNull(String::toIntOrNull)
            if (parts.size == 4 && ip.size == 4) {
                val (a, b) = ip
                return a == 10 || a == 127 || a == 0 || (a == 172 && b in 16..31) || (a == 192 && b == 168) ||
                    (a == 169 && b == 254) || (a == 100 && b in 64..127) // The last one is for VPNs such as Tailscale.
            }
            return parts.size == 1 || parts.last() in setOf("localhost", "local", "lan", "internal") || host.endsWith(".home.arpa")
        }

        private fun isMedia(request: Request): Boolean =
            request.tag(MediaRequest::class.java) != null ||
                MEDIA_PATH.containsMatchIn(request.url.encodedPath) ||
                request.header("Accept").orEmpty().lowercase().isMediaType()

        private fun String.isMediaType() = startsWith("image/") || startsWith("video/") || startsWith("audio/")
    }
}

/**
 * Fails at once, without even connecting, when the host is in a cooldown.
 *
 * Both interceptors are apart from `CloudflareInterceptor`, which some sources remove.
 */
class HostGuardPrecheckInterceptor(private val guard: HostGuard) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val call = chain.call()
        try {
            HostGuard.keyOf(chain.request().url)?.let { guard.admit(it, call) }
            return chain.proceed(chain.request())
        } finally {
            guard.release(call)
        }
    }
}

/**
 * Sees each request that really goes to the network: redirects and OkHttp's own retries one by one, and
 * nothing that comes from the cache.
 */
class HostGuardNetworkInterceptor(private val guard: HostGuard) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val host = HostGuard.keyOf(request.url) ?: return chain.proceed(request)
        return guard.send(host, chain.call(), request) { chain.proceed(request) }
    }
}
