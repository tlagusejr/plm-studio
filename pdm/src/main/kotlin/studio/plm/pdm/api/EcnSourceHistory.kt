package studio.plm.pdm.api

/** The issued target label belongs to the after revision only. */
data class EcnSourceHistory(
    val mbomId: String,
    val number: String?,
    val name: String?,
    val firstRelease: Boolean,
    val before: EcnSourceSide?,
    val after: EcnSourceSide?,
)

data class EcnSourceSide(val revision: EcoRevisionRef, val source: MbomSourceView?)

/** Raw issued IDs preserve the distinction between a first release and a broken reference. */
data class IssuedBomTarget(
    val bomId: String,
    val fromRevisionId: String?,
    val toRevisionId: String,
    val releasedNumber: String?,
    val releasedName: String?,
)

interface EcnSourceReader {
    fun history(scopeId: String, targets: List<IssuedBomTarget>): List<EcnSourceHistory>
}
