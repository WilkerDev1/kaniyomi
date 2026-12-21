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
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

private const val SECOND = 1_000L
private const val MINUTE = 60 * SECOND
private const val HOUR = 60 * MINUTE

/**
 * The same numbers as in `src-tauri/src/host_guard.rs` and `runtime/hostGuard.ts`, where they are explained.
 * The tests of all of them read `tests/host-guard-vectors.json`.
 */
internal object GuardLimits {
    const val MIN_COOLDOWN = 5 * SECOND
    const val MAX_COOLDOWN = 6 * HOUR

    /** Shorter cooldowns are not worth writing to disk. */
    const val PERSIST_OVER = MINUTE

    /** How long after its cooldown a host that was not tried again keeps its strikes, and its slower pace. */
    const val STRIKE_MEMORY = 6 * HOUR

    /** For a 429 without `Retry-After`, and for repeated plain 403 / 503. */
    val BACKOFF = listOf(1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE)

    /** First pause and longest one: each block in a row doubles it. */
    val CHALLENGE = listOf(10 * MINUTE, 2 * HOUR)
    val BLOCKED = listOf(30 * MINUTE, 6 * HOUR)

    const val SOFT_STRIKES = 3
    const val SOFT_WINDOW = MINUTE

    /** How much of an error page is enough to recognise it. */
    const val BODY_PREFIX = 4096L

    const val DOCUMENTS_AT_ONCE = 3
    const val IMAGES_AT_ONCE = 5
    const val REQUESTS = 4
    const val REQUESTS_SPAN = SECOND

    /** MangaDex allows 40 calls a minute to `/at-home/server`. */
    const val AT_HOME = 30
    const val AT_HOME_SPAN = MINUTE

    /** Time between two requests for pages to a host that warned, by how many times it did. */
    val SLOW_GAPS = listOf(500L, 1_000L, 2_000L, 4_000L)

    /** Images go this many times faster than pages, and count that much less. */
    const val IMAGE_SPEED = 4

    /** Pages in a row a host has to answer well to go one step faster. */
    const val RECOVER_AFTER = 20
}

/** How often a request that waits for its turn checks that it still makes sense. */
private const val POLL_MS = 100L

/** Hosts whose traffic is remembered. Those without requests are forgotten past it. */
private const val MAX_IDLE_HOSTS = 512

private const val MANGADEX = "mangadex.org"

/** Where MangaDex redirects clients it wants to verify. */
private const val EDGE_CHALLENGE = "/edge/challenge"

private val IMAGE_PATH = Regex("""\.(avif|bmp|gif|ico|jfif|jpe?g|jxl|png|svg|webp)$""", RegexOption.IGNORE_CASE)
private val PLAYBACK_PATH = Regex(
    """\.(aac|key|m3u8?|m4a|m4s|m4v|mkv|mp3|mp4|mpd|ogg|ts|webm|ass|srt|vtt)$""",
    RegexOption.IGNORE_CASE,
)

/** Cloudflare's "Access denied" pages for banned addresses and firewall rules, with their tags removed. */
private val BAN_CODE = Regex("""\berror(?:[\s_:"'-]|code)*(1006|1007|1008|1106|1020)\b""", RegexOption.IGNORE_CASE)

private val CHALLENGE_PAGE = Regex(
    """<title>\s*(?:just a moment|attention required)|cf-chl-|_cf_chl_opt|/cdn-cgi/challenge-platform/""",
    RegexOption.IGNORE_CASE,
)
private val HTML_TAG = Regex("<[^>]*>")

/** Tag of the requests that are known to be for an image, whatever their url looks like. */
object MediaRequest

internal enum class Traffic {
    /** Pages and API calls. */
    DOCUMENT,
    IMAGE,

    /** Videos: never limited, they only respect a cooldown already active. */
    PLAYBACK,
}

enum class CooldownReason(val id: String) {
    RATE_LIMITED("rate_limited"),
    CHALLENGE("challenge"),
    BLOCKED("blocked"),
    ;

    /** The [strike]th time in a row, which starts at 1, when the site does not say how long. */
    internal fun duration(strike: Int): Long {
        val before = (strike - 1).coerceIn(0, 16)
        return when (this) {
            RATE_LIMITED -> GuardLimits.BACKOFF[before.coerceAtMost(GuardLimits.BACKOFF.lastIndex)]
            CHALLENGE -> GuardLimits.CHALLENGE.let { (first, cap) -> (first shl before).coerceAtMost(cap) }
            BLOCKED -> GuardLimits.BLOCKED.let { (first, cap) -> (first shl before).coerceAtMost(cap) }
        }
    }

    internal fun describe(host: String): String = when (this) {
        RATE_LIMITED -> "$host ha recibido demasiadas peticiones y pide esperar"
        CHALLENGE -> "$host está protegido por su web con una comprobación anti-bots, que Kaniyomi no intenta saltarse"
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
    IOException(cooldown.message + retryHint(cooldown.reason, cooldown.until - now)) {

    /** `host=… until=… reason=…`, as the rest of Kaniyomi reads it. */
    val details: String get() = "host=${cooldown.host} until=${cooldown.until} reason=${cooldown.reason.id}"
}

/** When to try again. Nobody knows it for a challenge: most sites ask it to every app, every time. */
private fun retryHint(reason: CooldownReason, ms: Long): String {
    if (reason == CooldownReason.CHALLENGE) return ""
    val seconds = ((ms + SECOND - 1) / SECOND).coerceAtLeast(1)
    val minutes = (seconds + 59) / 60
    val time = when {
        seconds < 60 -> "$seconds s"
        minutes < 60 -> "$minutes min"
        minutes % 60 == 0L -> "${minutes / 60} h"
        else -> "${minutes / 60} h ${minutes % 60} min"
    }
    return ". Vuelve a intentarlo en $time"
}

/**
 * Keeps extensions from hammering a site, and leaves a site alone once it says so.
 *
 * Every host has a limit of simultaneous requests and of requests per second. An answer that means
 * "stop" (HTTP 429, an anti-bot challenge, a ban) starts a cooldown during which requests to that host
 * fail at once, without reaching it. Challenges are only recognized, never solved. When the cooldown ends
 * one request goes through as a trial while the others wait for its result, and then the host is asked
 * more slowly until it has answered well for a while.
 *
 * It needs both [HostGuardPrecheckInterceptor] and [HostGuardNetworkInterceptor].
 */
class HostGuard internal constructor(
    private val now: () -> Long = System::currentTimeMillis,
    /** A clock that never goes back, and how to wait in it. In milliseconds. */
    private val ticks: () -> Long = { System.nanoTime() / 1_000_000 },
    private val sleep: (Long) -> Unit = Thread::sleep,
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
        /** The request that is finding out whether the cooldown is over. */
        var trial: Call? = null
    }

    /** At most [max] starts in any [span]. */
    private class Window(private val max: Int, private val span: Long) {
        private val starts = ArrayDeque<Long>()

        /** Books the next free start. */
        fun book(time: Long): Long {
            val at = if (starts.size < max) time else maxOf(time, starts.removeFirst() + span)
            return at.also(starts::addLast)
        }
    }

    /** How much slower than usual a host that warned is asked. Level 0 is the normal pace. */
    private class Slowness {
        var level = 0
            private set
        private var credit = 0
        private var forgetAt = 0L

        /** Last start booked for pages and for images, which do not wait for each other. */
        private val last = arrayOfNulls<Long>(2)

        /** Goes to [target] if it was faster. The memory of it starts to count at [from]. */
        fun raiseTo(target: Int, from: Long) {
            level = target.coerceIn(level, GuardLimits.SLOW_GAPS.size)
            credit = 0
            forgetAt = from + GuardLimits.STRIKE_MEMORY
        }

        fun forgetOld(time: Long) {
            if (time >= forgetAt) level = 0
        }

        fun answered(traffic: Traffic) {
            if (level == 0 || traffic == Traffic.PLAYBACK) return
            credit += if (traffic == Traffic.IMAGE) 1 else GuardLimits.IMAGE_SPEED
            if (credit < GuardLimits.RECOVER_AFTER * GuardLimits.IMAGE_SPEED) return
            level--
            credit = 0
        }

        fun trialSent(time: Long) = last.fill(time)

        /** Books the next start, which is [time] at the normal pace. */
        fun book(traffic: Traffic, time: Long): Long {
            if (level == 0 || traffic == Traffic.PLAYBACK) return time
            val image = traffic == Traffic.IMAGE
            val gap = GuardLimits.SLOW_GAPS[level - 1] / if (image) GuardLimits.IMAGE_SPEED else 1
            val kind = if (image) 1 else 0
            return maxOf(time, last[kind]?.plus(gap) ?: time).also { last[kind] = it }
        }
    }

    private class Host {
        val documents = Semaphore(GuardLimits.DOCUMENTS_AT_ONCE, true)
        val images = Semaphore(GuardLimits.IMAGES_AT_ONCE, true)
        val requests = Window(GuardLimits.REQUESTS, GuardLimits.REQUESTS_SPAN)
        val atHome = Window(GuardLimits.AT_HOME, GuardLimits.AT_HOME_SPAN)

        /** Requests inside [HostGuard.send] or waiting for their turn. */
        var users = 0
        var lastUse = 0L

        /** When the latest plain 403 and 503 came. */
        val suspicious = ArrayDeque<Long>()
        var entry: Entry? = null
        var slow = Slowness()

        /** It has answered well since the app started, so a challenge is about how it was asked. */
        var worked = false

        fun isIdle(time: Long) = users == 0 && entry == null && slow.level == 0 && time - lastUse > GuardLimits.AT_HOME_SPAN
    }

    /** Also guards what is inside each host. */
    private val hosts = HashMap<String, Host>()
    private val sequence = AtomicLong()

    /** Hosts for which this thread is already sending a request. */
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
            synchronized(hosts) { for ((name, entry) in saved) host(name).let { if (it.entry == null) it.learn(entry) } }
        }
    }

    fun cooldowns(): List<HostCooldown> = synchronized(hosts) {
        hosts.keys.toList().mapNotNull { host -> active(host)?.describe(host) }.sortedBy { it.host }
    }

    /** Ends the cooldown of [host], or all of them, and forgets how many there were in a row. */
    fun reset(host: String?) {
        synchronized(hosts) {
            for (it in known(host)) {
                it.entry = null
                it.slow = Slowness()
                it.suspicious.clear()
            }
        }
        save()
    }

    /** Ends the wait of [host], or of all of them, but not its strikes: one request decides for the others. */
    fun grantTrial(host: String?) {
        synchronized(hosts) {
            val time = now()
            for (it in known(host)) it.entry?.let { entry -> entry.until = minOf(entry.until, time) }
        }
        save()
    }

    private fun known(host: String?) = if (host == null) hosts.values.toList() else listOfNotNull(hosts[normalize(host)])

    /** Fails if a request to [url] would. */
    fun requireAvailable(url: String) {
        val host = url.toHttpUrlOrNull()?.let(::keyOf) ?: return
        synchronized(hosts) { requireOpen(host) }
    }

    /** How much slower than usual [host] is asked: 0 is the normal pace. */
    internal fun slowness(host: String): Int = synchronized(hosts) {
        active(host)
        hosts[host]?.slow?.level ?: 0
    }

    // ── For the interceptors ────────────────────────────────────────────────

    /** Before connecting: fails if [host] is in a cooldown, and waits for the budget of MangaDex. */
    internal fun precheck(host: String, url: HttpUrl, call: Call) {
        // The wait can be long, so it is not done with a connection open or holding back the rest of the API.
        val at = synchronized(hosts) {
            requireOpen(host)
            if (host == MANGADEX && url.encodedPath.startsWith("/at-home/server")) host(host).atHome.book(ticks()) else return
        }
        waitUntil(at, host, call)
    }

    /** Runs [send] when it is the turn of [call], and fails if the answer, or a previous one, starts a cooldown. */
    internal fun send(host: String, call: Call, request: Request, send: () -> Response): Response {
        val traffic = trafficOf(request)
        return withPermit(host, traffic, call) { nested ->
            if (traffic == Traffic.DOCUMENT) waitUntil(synchronized(hosts) { host(host).requests.book(ticks()) }, host, call)
            val number = admit(host, traffic, call, nested)
            try {
                // Without an answer (no network, timeout…) there is nothing to learn about the site.
                val response = send()
                val error = try {
                    observe(host, number, traffic, response)
                } catch (e: Throwable) {
                    response.close()
                    throw e
                }
                if (error != null) {
                    response.close()
                    throw error
                }
                response
            } finally {
                synchronized(hosts) { hosts[host]?.entry?.let { if (it.trial === call && !nested) it.trial = null } }
            }
        }
    }

    /**
     * A few requests wait for the headers of their answer at once, like in OkHttp's dispatcher. Bodies do
     * not count, since extensions may never close them.
     */
    private fun withPermit(host: String, traffic: Traffic, call: Call, block: (nested: Boolean) -> Response): Response {
        // An interceptor of the extension may send another request in the middle of this one.
        val outer = held.get().orEmpty()
        if (host in outer) return block(true)
        val state = enter(host)
        val permits = when (traffic) {
            Traffic.DOCUMENT -> state.documents
            Traffic.IMAGE -> state.images
            Traffic.PLAYBACK -> null
        }
        try {
            while (permits != null && !attempt { permits.tryAcquire(POLL_MS, TimeUnit.MILLISECONDS) }) checkWaiting(host, call)
            held.set(outer + host)
            try {
                return block(false)
            } finally {
                if (outer.isEmpty()) held.remove() else held.set(outer)
                permits?.release()
            }
        } finally {
            leave(state)
        }
    }

    private fun enter(name: String): Host = synchronized(hosts) {
        val time = ticks()
        if (hosts.size > MAX_IDLE_HOSTS) hosts.values.removeAll { it.isIdle(time) }
        host(name).also { it.users++ }
    }

    private fun leave(state: Host): Unit = synchronized(hosts) {
        state.users--
        state.lastUse = ticks()
    }

    /**
     * The last step before sending: one trial after a cooldown, and then the pace the host allows.
     * Returns the number of the request.
     */
    private fun admit(host: String, traffic: Traffic, call: Call, nested: Boolean): Long {
        var start: Long? = null
        while (true) {
            val wait = synchronized(hosts) {
                requireOpen(host)
                val state = host(host)
                val entry = state.entry
                val time = ticks()
                if (entry != null && traffic != Traffic.PLAYBACK && !nested) {
                    if (entry.trial == null) {
                        entry.trial = call
                        state.slow.trialSent(time)
                        return sequence.incrementAndGet()
                    }
                    POLL_MS
                } else {
                    val at = start ?: state.slow.book(traffic, time).also { start = it }
                    if (at <= time) return sequence.incrementAndGet()
                    minOf(at - time, POLL_MS)
                }
            }
            pause(wait)
            checkWaiting(host, call)
        }
    }

    private fun waitUntil(at: Long, host: String, call: Call) {
        while (true) {
            val left = at - ticks()
            if (left <= 0) return
            pause(minOf(left, POLL_MS))
            checkWaiting(host, call)
        }
    }

    private fun pause(ms: Long) = attempt { sleep(ms) }

    // Not inline: R8 keeps a standalone copy whose InlineMarker calls inside synchronized are rejected by ART.
    private fun <T> attempt(block: () -> T): T = try {
        block()
    } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("interrupted")
    }

    private fun checkWaiting(host: String, call: Call) {
        if (call.isCanceled()) throw IOException("Canceled")
        synchronized(hosts) { requireOpen(host) }
    }

    // ── Cooldowns ───────────────────────────────────────────────────────────

    internal sealed interface Verdict {
        /** The host is answering us. */
        data object Open : Verdict

        /** Says nothing about limits: a server error, an image without its Referer. */
        data object Neutral : Verdict

        /** Could be about this one page. It takes several to pause the host. */
        data class Suspicious(val reason: CooldownReason) : Verdict

        data class Block(val reason: CooldownReason, val wait: Long? = null) : Verdict
    }

    private fun observe(host: String, number: Long, traffic: Traffic, response: Response): HostCooldownException? {
        // Inside a host, only the last answer of a request counts: the next hop may be a challenge.
        val verdict = classify(traffic, response).takeUnless { it == Verdict.Open && redirectsWithin(host, response) } ?: Verdict.Neutral
        val (error, changed) = synchronized(hosts) {
            val state = host(host)
            state.refresh(now())
            val before = state.entry
            val until = before?.until
            val entry = record(state, number, traffic, verdict, response.code)
            entry?.let { failure(host, it) } to (state.entry !== before || state.entry?.until != until)
        }
        if (changed) save()
        return error
    }

    /** The cooldown that explains the failure: one that this answer started or extended, if any. */
    private fun record(state: Host, number: Long, traffic: Traffic, verdict: Verdict, httpStatus: Int): Entry? {
        val time = now()
        val previous = state.entry
        // Sent before the cooldown started, so its result is old news.
        val late = previous != null && number < previous.sequence
        val inForce = previous?.takeIf { time < it.until }
        return when (verdict) {
            Verdict.Neutral -> null
            Verdict.Open -> {
                if (!late) state.succeeded(traffic, time)
                null
            }
            is Verdict.Suspicious -> when {
                late -> inForce
                previous == null && !state.isRepeated(time) -> null
                else -> start(state, verdict.reason, httpStatus) { CooldownReason.RATE_LIMITED.duration(it) }
            }
            is Verdict.Block -> if (previous != null && late) {
                // One burst is one strike, but the longest wait it asked for counts.
                val until = time + (verdict.wait ?: 0)
                if (until <= previous.until + SECOND) inForce else previous.also { it.until = until }
            } else {
                val entry = start(state, verdict.reason, httpStatus) { strikes ->
                    val own = verdict.reason.duration(strikes)
                    if (verdict.reason == CooldownReason.RATE_LIMITED) verdict.wait ?: own else maxOf(own, verdict.wait ?: 0)
                }
                // A site that refuses everyone from the first request does so at any pace.
                if (verdict.reason == CooldownReason.RATE_LIMITED || state.worked) state.slow.raiseTo(state.slow.level + 1, entry.until)
                entry
            }
        }
    }

    private fun redirectsWithin(host: String, response: Response): Boolean {
        val target = response.header("Location")?.takeIf { response.isRedirect }?.let(response.request.url::resolve)
        return target != null && keyOf(target) == host
    }

    private fun Host.succeeded(traffic: Traffic, time: Long) {
        suspicious.clear()
        worked = true
        if (entry == null) return slow.answered(traffic)
        entry = null
        // Those that waited for this trial do not go out all at once.
        slow.raiseTo(1, time)
    }

    /** Whether there have been enough plain errors, counting this one, to stop asking. */
    private fun Host.isRepeated(time: Long): Boolean {
        suspicious.removeAll { time - it !in 0 until GuardLimits.SOFT_WINDOW }
        suspicious.addLast(time)
        return suspicious.size >= GuardLimits.SOFT_STRIKES
    }

    private fun start(state: Host, reason: CooldownReason, httpStatus: Int, pause: (strikes: Int) -> Long): Entry {
        val time = now()
        val strikes = (state.entry?.strikes ?: 0) + 1
        val length = pause(strikes).coerceIn(GuardLimits.MIN_COOLDOWN, GuardLimits.MAX_COOLDOWN)
        state.suspicious.clear()
        return Entry(reason, time, time + length, strikes, httpStatus, sequence.incrementAndGet()).also { state.entry = it }
    }

    /** A cooldown read from the disk also says that the host has to be asked more slowly. */
    private fun Host.learn(saved: Entry) {
        entry = saved
        if (saved.reason == CooldownReason.RATE_LIMITED) slow.raiseTo(saved.strikes, saved.until)
    }

    internal fun classify(traffic: Traffic, response: Response): Verdict {
        val code = response.code
        fun block(reason: CooldownReason) = Verdict.Block(reason, retryAfter(response))
        if (EDGE_CHALLENGE in response.request.url.encodedPath || (code in 300..399 && EDGE_CHALLENGE in response.header("Location").orEmpty())) {
            return Verdict.Block(CooldownReason.CHALLENGE)
        }
        if (code == 429) return block(CooldownReason.RATE_LIMITED)
        val challenged = response.header("cf-mitigated").orEmpty().contains("challenge", ignoreCase = true)
        if (code != 403 && code != 503) {
            return if (challenged) block(CooldownReason.CHALLENGE) else if (code >= 500) Verdict.Neutral else Verdict.Open
        }
        val text = peekText(response)
        if (code == 403 && BAN_CODE.containsMatchIn(text.replace(HTML_TAG, " "))) return block(CooldownReason.BLOCKED)
        // `Server: cloudflare` is not enough: it also signs the errors of the sites behind it, such as a
        // chapter that needs an account, a maintenance page or an image that expired.
        val type = response.header("Content-Type").orEmpty().lowercase()
        val isPage = listOf("json", "image/", "video/", "audio/").none { it in type }
        if (challenged || (isPage && CHALLENGE_PAGE.containsMatchIn(text))) return block(CooldownReason.CHALLENGE)
        if (code == 503 && response.header("Retry-After") != null) return block(CooldownReason.RATE_LIMITED)
        if (traffic != Traffic.DOCUMENT) return Verdict.Neutral
        return Verdict.Suspicious(if (code == 403) CooldownReason.BLOCKED else CooldownReason.RATE_LIMITED)
    }

    /** The pause a response asks for, between 5 s and 6 h: the longest one if it says two. */
    private fun retryAfter(response: Response): Long? {
        val header = response.header("Retry-After")?.trim().orEmpty()
        val standard = if (header.isNotEmpty() && header.all { it in '0'..'9' }) {
            // Too many digits for a Long are still a very long wait.
            (header.toLongOrNull() ?: Long.MAX_VALUE).coerceAtMost(GuardLimits.MAX_COOLDOWN) * SECOND
        } else {
            response.headers.getDate("Retry-After")?.let { it.time - now() }
        }
        // MangaDex: the UNIX second when the limit resets. It comes in successful answers too.
        val mangadex = response.header("X-RateLimit-Retry-After")?.trim()?.toLongOrNull()
            ?.let { it.coerceIn(0, Long.MAX_VALUE / SECOND) * SECOND - now() }
        return listOfNotNull(standard, mangadex).maxOrNull()?.coerceIn(GuardLimits.MIN_COOLDOWN, GuardLimits.MAX_COOLDOWN)
    }

    /** Start of the body. Extensions and OkHttp decompress it later than this. */
    private fun peekText(response: Response): String = try {
        val bytes = response.peekBody(GuardLimits.BODY_PREFIX).bytes()
        val algorithm: CompressionInterceptor.DecompressionAlgorithm? =
            listOf(Gzip, Brotli, Zstd).firstOrNull { it.encoding.equals(response.header("Content-Encoding"), ignoreCase = true) }
        if (algorithm == null) {
            bytes.decodeToString()
        } else {
            val plain = Buffer()
            try {
                algorithm.decompress(Buffer().write(bytes)).use {
                    do {
                        val count = it.read(plain, GuardLimits.BODY_PREFIX)
                    } while (count != -1L && plain.size < GuardLimits.BODY_PREFIX)
                }
            } catch (_: IOException) {
                // Expected, as the input is cut.
            }
            plain.readUtf8(minOf(plain.size, GuardLimits.BODY_PREFIX))
        }
    } catch (_: IOException) {
        ""
    }

    // ── State. Everything here is called with [hosts] locked ────────────────

    private fun host(name: String): Host = hosts.getOrPut(name) { Host().also { it.lastUse = ticks() } }

    /** Forgets old strikes, and keeps up with changes of the clock. */
    private fun Host.refresh(time: Long) {
        entry?.let {
            it.adjustToClock(time)
            if (time - it.until >= GuardLimits.STRIKE_MEMORY) entry = null
        }
        slow.forgetOld(time)
    }

    /** The cooldown in force, if any. */
    private fun active(name: String): Entry? {
        val host = hosts[name] ?: return null
        val time = now()
        host.refresh(time)
        return host.entry?.takeIf { time < it.until }
    }

    private fun requireOpen(host: String) {
        active(host)?.let { throw failure(host, it) }
    }

    /** After the clock goes back, a cooldown would last until it catches up: it keeps its intended length. */
    private fun Entry.adjustToClock(time: Long) {
        if (since > time) {
            until = time + (until - since).coerceIn(0, GuardLimits.MAX_COOLDOWN)
            since = time
        }
        until = minOf(until, time + GuardLimits.MAX_COOLDOWN)
    }

    private fun Entry.describe(host: String) = HostCooldown(host, until, reason, strikes, httpStatus, reason.describe(host))

    private fun failure(host: String, entry: Entry) = HostCooldownException(entry.describe(host), now())

    // ── Disk ────────────────────────────────────────────────────────────────

    private fun save() {
        synchronized(fileLock) {
            val target = file ?: return
            val time = now()
            val saved = synchronized(hosts) {
                hosts.values.forEach { it.refresh(time) }
                // One ended by hand keeps its strikes.
                val worth = hosts.mapNotNull { (host, state) ->
                    state.entry?.takeIf { it.until - it.since > GuardLimits.PERSIST_OVER || it.strikes > 1 }?.let { host to it }
                }
                worth.map { (host, it) ->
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
            val length = ((number("until") ?: return@mapNotNull null) - since).coerceIn(0, GuardLimits.MAX_COOLDOWN)
            val strikes = json["strikes"]?.jsonPrimitive?.intOrNull?.coerceAtLeast(1) ?: 1
            val entry = Entry(reason, since, since + length, strikes, json["httpStatus"]?.jsonPrimitive?.intOrNull, sequence = 0)
            entry.adjustToClock(time)
            if (time - entry.until < GuardLimits.STRIKE_MEMORY) host to entry else null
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
            return if (name.endsWith(".$MANGADEX")) MANGADEX else full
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

        internal fun trafficOf(request: Request): Traffic {
            val path = request.url.encodedPath
            val accept = request.header("Accept").orEmpty().lowercase()
            return when {
                request.tag(MediaRequest::class.java) != null -> Traffic.IMAGE
                PLAYBACK_PATH.containsMatchIn(path) || accept.startsWith("video/") || accept.startsWith("audio/") -> Traffic.PLAYBACK
                IMAGE_PATH.containsMatchIn(path) || accept.startsWith("image/") -> Traffic.IMAGE
                else -> Traffic.DOCUMENT
            }
        }
    }
}

/**
 * Fails at once, without even connecting, when the host is in a cooldown.
 *
 * Both interceptors are apart from `CloudflareInterceptor`, which some sources remove.
 */
class HostGuardPrecheckInterceptor(private val guard: HostGuard) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        HostGuard.keyOf(request.url)?.let { guard.precheck(it, request.url, chain.call()) }
        return chain.proceed(request)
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
