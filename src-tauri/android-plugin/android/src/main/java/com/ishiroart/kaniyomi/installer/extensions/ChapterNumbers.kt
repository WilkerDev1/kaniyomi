// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.installer.extensions

private const val NUMBER_PATTERN = """([0-9]+)(\.[0-9]+)?(\.?[a-z]+)?"""

/** "Vol.1 Ch. 4: Title" -> 4 */
private val basic = Regex("""(?<=ch\.) *$NUMBER_PATTERN""")
private val number = Regex(NUMBER_PATTERN)

/** Tags whose number is not the chapter's: "12 v.1 vol004 season 2" -> "12" */
private val unwanted = Regex("""\b(?:v|ver|vol|version|volume|volumen|season|temporada|s)[^a-z]?[0-9]+""")
private val unwantedWhiteSpace = Regex("""\s(?=extra|special|omake)""")

/**
 * Number of a chapter or episode whose source did not set one ([known] is -1), read from its name.
 * Returns -1 when there is none. Adapted from Aniyomi's `ChapterRecognition`.
 */
internal fun recognizeNumber(mediaTitle: String, name: String, known: Float): Double {
    // Through the string, so that 10.1f does not become 10.100000381.
    if (known == -2f || known > -1f) return known.toString().toDoubleOrNull()?.takeIf(Double::isFinite) ?: -1.0

    val clean = name.lowercase()
        .replace(mediaTitle.lowercase(), "").trim()
        .replace(',', '.')
        .replace('-', '.')
        .replace(unwantedWhiteSpace, "")
    val matches = number.findAll(clean).take(2).toList()
    if (matches.size > 1) {
        val untagged = unwanted.replace(clean, "")
        (basic.find(untagged) ?: number.find(untagged))?.let { return it.toNumber() }
    }
    return matches.firstOrNull()?.toNumber() ?: -1.0
}

private fun MatchResult.toNumber(): Double {
    val (whole, decimal, alpha) = destructured
    val suffix = alpha.trimStart('.')
    val fraction = when {
        decimal.isNotEmpty() -> decimal.toDouble()
        "extra" in alpha -> 0.99
        "omake" in alpha -> 0.98
        "special" in alpha -> 0.97
        // 4a -> 4.1, 4b -> 4.2
        suffix.length == 1 && suffix[0] in 'a'..'i' -> (suffix[0] - 'a' + 1) / 10.0
        else -> 0.0
    }
    return whole.toDouble() + fraction
}
