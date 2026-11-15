package dev.memoed.coreproof

/** Strict RFC 8259 subset used at the proof boundary. Unlike org.json it rejects
 * duplicate keys, comments, single quotes, unquoted names, trailing data, fractions
 * and exponents (the Core protocol only carries integers), and bounds depth. Error
 * values never contain input text, so secrets cannot leak through messages. */
object JsonNull { override fun toString() = "null" }

class JsonSyntaxError(val code: String) : Exception(code) {
    override fun fillInStackTrace(): Throwable = this
}

object StrictJson {
    private const val MAX_DEPTH = 48

    fun parse(text: String): Any {
        val p = Parser(text)
        p.ws()
        val value = p.value(0)
        p.ws()
        if (p.i != text.length) throw JsonSyntaxError("trailing_data")
        return value
    }

    fun write(value: Any?): String = StringBuilder().also { emit(value, it) }.toString()

    private fun emit(v: Any?, out: StringBuilder) {
        when (v) {
            null, JsonNull -> out.append("null")
            is Boolean -> out.append(v)
            is Long, is Int -> out.append(v)
            is String -> quote(v, out)
            is Map<*, *> -> {
                out.append('{')
                var first = true
                for ((k, value) in v) {
                    if (!first) out.append(',')
                    first = false
                    quote(k as String, out); out.append(':'); emit(value, out)
                }
                out.append('}')
            }
            is List<*> -> {
                out.append('[')
                v.forEachIndexed { n, item -> if (n > 0) out.append(','); emit(item, out) }
                out.append(']')
            }
            else -> throw JsonSyntaxError("unsupported_value")
        }
    }

    private fun quote(s: String, out: StringBuilder) {
        out.append('"')
        for (c in s) {
            when (c) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                '\b' -> out.append("\\b")
                '\u000c' -> out.append("\\f")
                else -> if (c < ' ') out.append(String.format("\\u%04x", c.code)) else out.append(c)
            }
        }
        out.append('"')
    }

    private class Parser(val s: String) {
        var i = 0
        fun ws() { while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++ }
        fun value(depth: Int): Any {
            if (depth > MAX_DEPTH) throw JsonSyntaxError("depth")
            if (i >= s.length) throw JsonSyntaxError("eof")
            return when (s[i]) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", JsonNull)
                else -> num()
            }
        }
        fun lit(word: String, v: Any): Any {
            if (!s.startsWith(word, i)) throw JsonSyntaxError("literal")
            i += word.length
            return v
        }
        fun num(): Long {
            val start = i
            if (i < s.length && s[i] == '-') i++
            if (i >= s.length || !s[i].isAsciiDigit()) throw JsonSyntaxError("number")
            if (s[i] == '0' && i + 1 < s.length && s[i + 1].isAsciiDigit()) throw JsonSyntaxError("number")
            while (i < s.length && s[i].isAsciiDigit()) i++
            if (i < s.length && (s[i] == '.' || s[i] == 'e' || s[i] == 'E')) throw JsonSyntaxError("non_integer")
            return s.substring(start, i).toLongOrNull() ?: throw JsonSyntaxError("number_range")
        }
        fun str(): String {
            i++ // opening quote
            val b = StringBuilder()
            while (true) {
                if (i >= s.length) throw JsonSyntaxError("eof")
                val c = s[i++]
                when {
                    c == '"' -> return b.toString()
                    c == '\\' -> {
                        if (i >= s.length) throw JsonSyntaxError("eof")
                        when (s[i++]) {
                            '"' -> b.append('"'); '\\' -> b.append('\\'); '/' -> b.append('/')
                            'b' -> b.append('\b'); 'f' -> b.append('\u000c'); 'n' -> b.append('\n')
                            'r' -> b.append('\r'); 't' -> b.append('\t')
                            'u' -> {
                                // Exactly four hex digits; toIntOrNull(16) alone would accept a sign.
                                if (i + 4 > s.length || !(i until i + 4).all { s[it] in '0'..'9' || s[it] in 'a'..'f' || s[it] in 'A'..'F' }) throw JsonSyntaxError("escape")
                                val code = s.substring(i, i + 4).toInt(16)
                                b.append(code.toChar()); i += 4
                            }
                            else -> throw JsonSyntaxError("escape")
                        }
                    }
                    c < ' ' -> throw JsonSyntaxError("control_character")
                    else -> b.append(c)
                }
            }
        }
        fun arr(depth: Int): List<Any> {
            i++
            val out = ArrayList<Any>()
            ws()
            if (i < s.length && s[i] == ']') { i++; return out }
            while (true) {
                ws(); out.add(value(depth + 1)); ws()
                if (i >= s.length) throw JsonSyntaxError("eof")
                when (s[i++]) { ',' -> continue; ']' -> return out; else -> throw JsonSyntaxError("array") }
            }
        }
        fun obj(depth: Int): Map<String, Any> {
            i++
            val out = LinkedHashMap<String, Any>()
            ws()
            if (i < s.length && s[i] == '}') { i++; return out }
            while (true) {
                ws()
                if (i >= s.length || s[i] != '"') throw JsonSyntaxError("object_key")
                val key = str()
                if (out.containsKey(key)) throw JsonSyntaxError("duplicate_key")
                ws()
                if (i >= s.length || s[i++] != ':') throw JsonSyntaxError("object_colon")
                ws(); out[key] = value(depth + 1); ws()
                if (i >= s.length) throw JsonSyntaxError("eof")
                when (s[i++]) { ',' -> continue; '}' -> return out; else -> throw JsonSyntaxError("object") }
            }
        }
        private fun Char.isAsciiDigit() = this in '0'..'9'
    }
}
