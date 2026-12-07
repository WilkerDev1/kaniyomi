// The Android plugin and sync-server/anime-bridge have the same copy of this file. Change both.
package com.ishiroart.kaniyomi.installer.extensions

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Avoids repeated and overlapping calls for the same thing. Keys are forgotten once unused. */
internal class KeyedCalls {
    private class Lock(var users: Int = 0, val mutex: Mutex = Mutex())
    private class Running(val result: Deferred<Result<Any>>, var waiting: Int = 0)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val locks = HashMap<String, Lock>()
    private val running = HashMap<String, Running>()

    /** One [block] at a time for each [key]. Not reentrant. */
    suspend fun <T> oneAtATime(key: String, block: suspend () -> T): T {
        val lock = synchronized(locks) { locks.getOrPut(key, ::Lock).also { it.users++ } }
        try {
            return lock.mutex.withLock { block() }
        } finally {
            synchronized(locks) { if (--lock.users == 0) locks.remove(key) }
        }
    }

    /**
     * Runs [block], or waits for the result of the one that is already running for [key]. It goes on if
     * the caller that started it leaves, and is cancelled when nobody waits for it.
     */
    suspend fun <T : Any> shared(key: String, block: suspend () -> T): T {
        val call = synchronized(running) {
            running.getOrPut(key) { Running(scope.async(start = CoroutineStart.LAZY) { runCatching { block() } }) }.also { it.waiting++ }
        }
        try {
            @Suppress("UNCHECKED_CAST") // Each key is only used for one type.
            return call.result.await().getOrThrow() as T
        } finally {
            synchronized(running) {
                val unused = --call.waiting == 0
                if ((unused || call.result.isCompleted) && running[key] === call) running.remove(key)
                if (unused) call.result.cancel()
            }
        }
    }
}
