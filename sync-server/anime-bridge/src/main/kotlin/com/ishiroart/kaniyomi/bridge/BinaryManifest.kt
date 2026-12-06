package com.ishiroart.kaniyomi.bridge

import java.nio.BufferUnderflowException
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** What the bridge needs from a compiled `AndroidManifest.xml`. */
internal class BinaryManifest private constructor(
    val pkg: String,
    val versionCode: Int,
    val versionName: String,
    val features: Set<String>,
    /** Values of the `<meta-data>` elements: [String], [Int] or [Boolean]. */
    val metaData: Map<String, Any>,
) {
    companion object {
        private const val STRING_POOL = 0x0001
        private const val XML = 0x0003
        private const val RESOURCE_MAP = 0x0180
        private const val START_ELEMENT = 0x0102

        private const val UTF8_FLAG = 1 shl 8
        private const val TYPE_STRING = 0x03
        private const val TYPE_BOOLEAN = 0x12
        private val TYPE_INTEGERS = 0x10..0x1f

        /** Attributes are identified by resource id, since shrinkers may drop their names. */
        private val ATTRIBUTES = mapOf(
            0x01010003 to "name",
            0x01010024 to "value",
            0x0101021b to "versionCode",
            0x0101021c to "versionName",
        )

        /** @throws IllegalArgumentException if [bytes] is not a valid manifest. */
        fun parse(bytes: ByteArray): BinaryManifest = try {
            read(ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN))
        } catch (e: BufferUnderflowException) {
            throw IllegalArgumentException("Truncated manifest", e)
        } catch (e: IndexOutOfBoundsException) {
            throw IllegalArgumentException("Corrupt manifest", e)
        }

        private fun read(data: ByteBuffer): BinaryManifest {
            require(data.u16(0) == XML) { "Not a binary XML file" }
            var strings = emptyList<String>()
            var resources = IntArray(0)
            var manifest = emptyMap<String, Any>()
            val features = HashSet<String>()
            val metaData = HashMap<String, Any>()

            var at = data.u16(2)
            while (at + 8 <= data.limit()) {
                val headerSize = data.u16(at + 2)
                val size = data.getInt(at + 4)
                require(size >= 8 && headerSize <= size && size <= data.limit() - at) { "Invalid chunk size" }
                when (data.u16(at)) {
                    STRING_POOL -> strings = readStrings(data, at)
                    RESOURCE_MAP -> resources = IntArray((size - headerSize) / 4) { data.getInt(at + headerSize + it * 4) }
                    START_ELEMENT -> {
                        val element = at + headerSize
                        val attributes = readAttributes(data, element, strings, resources)
                        val name = attributes["name"] as? String
                        when (strings[data.getInt(element + 4)]) {
                            "manifest" -> manifest = attributes
                            "uses-feature" -> name?.let(features::add)
                            "meta-data" -> if (name != null) attributes["value"]?.let { metaData[name] = it }
                        }
                    }
                }
                at += size
            }
            return BinaryManifest(
                pkg = requireNotNull(manifest["package"] as? String) { "The manifest has no package" },
                versionCode = manifest["versionCode"] as? Int ?: 0,
                versionName = manifest["versionName"] as? String ?: "",
                features = features,
                metaData = metaData,
            )
        }

        private fun readAttributes(data: ByteBuffer, element: Int, strings: List<String>, resources: IntArray): Map<String, Any> {
            val start = element + data.u16(element + 8)
            val size = data.u16(element + 10)
            val result = HashMap<String, Any>()
            repeat(data.u16(element + 12)) { i ->
                val attribute = start + i * size
                val nameIndex = data.getInt(attribute + 4)
                val name = resources.getOrNull(nameIndex)?.let(ATTRIBUTES::get) ?: strings[nameIndex]
                val value = data.getInt(attribute + 16)
                when (data.get(attribute + 15).toInt()) {
                    TYPE_STRING -> result[name] = strings[value]
                    TYPE_BOOLEAN -> result[name] = value != 0
                    in TYPE_INTEGERS -> result[name] = value
                }
            }
            return result
        }

        private fun readStrings(data: ByteBuffer, pool: Int): List<String> {
            val headerSize = data.u16(pool + 2)
            val count = data.getInt(pool + 8)
            val utf8 = data.getInt(pool + 16) and UTF8_FLAG != 0
            val start = pool + data.getInt(pool + 20)
            require(count in 0..data.limit() / 4) { "Invalid string count" }
            return List(count) { i ->
                val at = start + data.getInt(pool + headerSize + i * 4)
                if (utf8) readUtf8(data, at) else readUtf16(data, at)
            }
        }

        /** Length in characters, then in bytes, each in one or two bytes. */
        private fun readUtf8(data: ByteBuffer, start: Int): String {
            var at = start + if (data.u8(start) and 0x80 != 0) 2 else 1
            var length = data.u8(at++)
            if (length and 0x80 != 0) length = (length and 0x7f shl 8) or data.u8(at++)
            return String(data.bytes(at, length), Charsets.UTF_8)
        }

        private fun readUtf16(data: ByteBuffer, start: Int): String {
            var at = start + 2
            var length = data.u16(start)
            if (length and 0x8000 != 0) {
                length = (length and 0x7fff shl 16) or data.u16(at)
                at += 2
            }
            require(length <= data.limit() / 2) { "Invalid string length" }
            return String(data.bytes(at, length * 2), Charsets.UTF_16LE)
        }

        private fun ByteBuffer.u8(at: Int) = get(at).toInt() and 0xff
        private fun ByteBuffer.u16(at: Int) = getShort(at).toInt() and 0xffff
        private fun ByteBuffer.bytes(at: Int, length: Int) = ByteArray(length).also { get(at, it) }
    }
}
