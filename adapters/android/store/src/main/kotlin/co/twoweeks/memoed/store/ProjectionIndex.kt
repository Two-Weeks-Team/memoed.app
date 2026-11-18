package co.twoweeks.memoed.store

/** M1-02 builds its memory-only index from current encrypted projections. */
class ProjectionIndex internal constructor(private val store: ProtectedStore) {
    fun current(): List<String> = store.projections()
}
