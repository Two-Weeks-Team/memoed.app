package co.twoweeks.memoed

/** Candidate recall only; every returned card still goes through the Store's original/version fence. */
internal fun selectQuestionCandidates(
    query: String,
    search: (String) -> List<AppServices.Evidence>,
): List<AppServices.Evidence> {
    val literal = search(query)
    val primary = if (literal.isNotEmpty()) literal.take(8) else questionWords(query).take(8)
        .flatMap { search(it).asSequence() }.groupBy(AppServices.Evidence::sourceId).values
        .sortedByDescending { it.size }.take(8).map { it.first() }
    if (primary.isEmpty() || primary.size == 8) return primary

    // ASR may keep a code or a phrase while losing the question's words. Recall one hop from
    // the *current matched excerpt*, using the same authorized local search, never a new model
    // call or old uncorrected body. Shared text is a candidate link, not a resolved personal fact.
    val queryTerms = questionWords(query).toSet()
    val seeds = primary.map { evidence ->
        questionWords(evidence.excerpt).filter { it !in queryTerms &&
            (it.isIdentifier() || it.length >= 5) }.toSet()
    }
    val terms = seeds.flatten().distinct().sortedByDescending { it.isIdentifier() }.take(8)
    val result = primary.associateByTo(linkedMapOf(), AppServices.Evidence::sourceId)
    for (term in terms) {
        for (candidate in search(term)) {
            if (candidate.sourceId in result) continue
            val words = questionWords(candidate.excerpt).toSet()
            if (seeds.any { seed ->
                    val shared = seed.intersect(words)
                    shared.any { it.isIdentifier() } || shared.size >= 2
                }) {
                result[candidate.sourceId] = candidate
                if (result.size == 8) return result.values.toList()
            }
        }
    }
    return result.values.toList()
}

private fun String.isIdentifier() = length >= 3 && any(Char::isDigit)

private val QUESTION_WORD = Regex("""[\p{L}\p{N}][\p{L}\p{M}\p{N}]*""")
private val QUESTION_STOP_WORDS = setOf("a", "an", "and", "are", "actually", "can", "could", "did", "do", "does",
    "for", "how", "in", "is", "it", "me", "my", "of", "on", "or", "say", "should", "tell", "that", "the", "this",
    "to", "was", "were", "what", "when", "where", "which", "who", "with", "would", "you")

private fun questionWords(text: String) = QUESTION_WORD.findAll(text).map { it.value.lowercase() }
    .filter { (it.length > 1 || it.first().isDigit()) && it !in QUESTION_STOP_WORDS }.distinct()
