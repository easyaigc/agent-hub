package com.agenthub.core

class ParsedAccessGrantShare(
    val name: String?,
    val endpoints: List<String>,
    val fingerprintPrefix: String?,
    val code: String?,
)

/**
 * Single source of truth for parsing pasted/shared Codex access-grant bundles
 * (`aht_` / `ahp_`) and multi-line labels across iOS and Android.
 */
object AccessGrantRules {
    private val GRANT_CODE_REGEX = Regex("\\b(aht|ahp)_[A-Za-z0-9_-]{16,}\\b")
    private val URL_REGEX = Regex("https?://[^\\s\\uFF0C,;；）)]+")
    private val NAME_PREFIXES = listOf("电脑", "设备", "主机", "名称", "host", "computer", "name")
    private val ENDPOINT_PREFIXES = listOf("地址", "主地址", "连接地址", "备用地址", "备用", "address", "endpoint", "backup")
    private val FINGERPRINT_PREFIXES = listOf("指纹前 8 位", "指纹前8位", "证书指纹", "指纹", "fingerprint")
    private val CODE_PREFIXES = listOf("授权码", "临时授权码", "永久授权码", "访问口令", "code", "grant", "host key", "key")

    fun isAccessGrantCode(raw: String): Boolean {
        val trimmed = raw.trim()
        return trimmed.length in 20..512 &&
            trimmed.none(Char::isWhitespace) &&
            (trimmed.startsWith("aht_") || trimmed.startsWith("ahp_"))
    }

    fun extractCode(raw: String): String? {
        val trimmed = raw.trim()
        if (isAccessGrantCode(trimmed)) return trimmed
        for (line in trimmed.lines()) {
            val clean = line.trim()
            val value = labeledValue(clean, CODE_PREFIXES)
            if (value != null) {
                val token = value.trim()
                if (token.isNotEmpty() && token.none(Char::isWhitespace)) return token
            }
        }
        return GRANT_CODE_REGEX.find(trimmed)?.value
    }

    fun parse(raw: String): ParsedAccessGrantShare? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        var name: String? = null
        val endpoints = mutableListOf<String>()
        var fingerprintPrefix: String? = null
        var code: String? = null
        var sawBundleLabel = false

        for (line in trimmed.lines()) {
            val clean = line.trim()
            if (clean.isEmpty()) continue
            labeledValue(clean, NAME_PREFIXES)?.let { value ->
                sawBundleLabel = true
                if (value.isNotEmpty()) name = value
                continue
            }
            labeledValue(clean, ENDPOINT_PREFIXES)?.let { value ->
                sawBundleLabel = true
                for (part in value.split(' ', ',', '，', ';', '；')) {
                    val candidate = part.trim()
                    if (candidate.startsWith("https://", ignoreCase = true) ||
                        candidate.startsWith("http://", ignoreCase = true)
                    ) {
                        if (candidate !in endpoints) endpoints.add(candidate)
                    }
                }
                continue
            }
            labeledValue(clean, FINGERPRINT_PREFIXES)?.let { value ->
                sawBundleLabel = true
                val hex = value.lowercase().filter { it in '0'..'9' || it in 'a'..'f' }
                if (hex.length >= 6) fingerprintPrefix = hex
                continue
            }
            labeledValue(clean, CODE_PREFIXES)?.let { value ->
                sawBundleLabel = true
                val token = value.trim()
                if (token.isNotEmpty() && token.none(Char::isWhitespace)) code = token
                continue
            }
        }

        if (code == null) code = extractCode(trimmed)
        if (endpoints.isEmpty()) {
            URL_REGEX.findAll(trimmed).forEach { match ->
                if (match.value !in endpoints) endpoints.add(match.value)
            }
        }
        if (!sawBundleLabel && !(code != null && (endpoints.isNotEmpty() || isAccessGrantCode(trimmed)))) {
            return null
        }
        return ParsedAccessGrantShare(
            name = name,
            endpoints = endpoints,
            fingerprintPrefix = fingerprintPrefix,
            code = code,
        )
    }

    private fun labeledValue(line: String, prefixes: List<String>): String? {
        val lower = line.lowercase()
        for (prefix in prefixes) {
            val p = prefix.lowercase()
            for (sep in listOf("：", ":")) {
                val full = p + sep
                if (lower.startsWith(full)) {
                    return line.substring(full.length).trim()
                }
            }
        }
        return null
    }
}
