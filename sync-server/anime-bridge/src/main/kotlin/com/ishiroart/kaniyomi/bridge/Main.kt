package com.ishiroart.kaniyomi.bridge

import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteRecursively

private val SHA256 = Regex("[0-9a-f]{64}")

/** "AB:CD…, 12ef…" to lowercase digests without separators. */
internal fun parseSigners(setting: String?): Set<String> = setting.orEmpty().split(',', ' ')
    .map { it.replace(":", "").lowercase() }
    .filter { it.isNotEmpty() }
    .onEach { require(SHA256.matches(it)) { "ANIME_BRIDGE_TRUSTED_SIGNERS must be a list of SHA-256 digests, not '$it'" } }
    .toSet()

@OptIn(ExperimentalPathApi::class)
fun main() {
    val dataDir = Path.of(System.getenv("ANIME_BRIDGE_DATA") ?: "/data")
    val port = System.getenv("ANIME_BRIDGE_PORT")?.toIntOrNull() ?: 4568
    val signers = parseSigners(System.getenv("ANIME_BRIDGE_TRUSTED_SIGNERS"))

    // In the volume: the container's /tmp cannot run the native library of QuickJS.
    val temp = dataDir.resolve("tmp")
    temp.deleteRecursively()
    Files.createDirectories(temp)
    System.setProperty("java.io.tmpdir", temp.toString())
    System.setProperty("sun.net.httpserver.nodelay", "true")

    val bridge = AnimeBridge(dataDir, signers)
    val api = HttpApi(bridge, InetSocketAddress(port))
    Runtime.getRuntime().addShutdownHook(Thread(api::stop))
    api.start()
    log.info("kaniyomi-anime-bridge $VERSION listening on port ${api.port} with ${bridge.sources().size} source(s)")
}
