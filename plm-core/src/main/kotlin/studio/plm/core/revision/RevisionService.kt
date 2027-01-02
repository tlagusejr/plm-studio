package studio.plm.core.revision

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.FileNames
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.DomainEventPublisher
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import java.time.Clock
import java.util.UUID

data class CreateRevisionCommand(
    /** 소유 객체. revisionId는 비운다. */
    val owner: ExternalArtifactRef,
    val scope: ScopeRef,
    val note: String?,
    val file: FileMetaInput?,
    val actor: Actor,
    val change: RevisionChange = RevisionChange.NEW_REVISION,
)

/**
 * 리비전·파일 메타의 유일한 쓰기 경로.
 *
 * 쓰기 메서드는 호출한 업무 트랜잭션에 참여한다(MANDATORY). scope 잠금과 권한은 호출자가 확인한다.
 * RELEASED 행과 그 파일 메타는 상태를 포함해 불변이며, 변경이 필요하면 새 리비전을 추가한다.
 */
@Service
class RevisionService(
    private val revisions: CoreRevisionRepository,
    private val files: CoreFileMetaRepository,
    private val schemes: ObjectProvider<RevisionScheme>,
    private val audit: AuditLogService,
    private val events: DomainEventPublisher,
    private val clock: Clock,
) {
    /**
     * 새 행을 IN_WORK로 추가한다. 이전 리비전과 파일 메타는 건드리지 않는다.
     *
     * 최신본이 IN_REVIEW이면 거부한다. 그 밖의 허용 조건(게이트 통과 여부 등)은 업무 모듈이 확인한다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun create(command: CreateRevisionCommand): RevisionView {
        val owner = command.owner.withoutRevision()
        validateNote(command.note)
        command.file?.let(::validateFile)
        val latest = findLatestEntity(owner)
        if (latest?.lifecycleState == LifecycleState.IN_REVIEW) {
            throw PlmException.invalidTransition("결재 중인 리비전이 있어 새 개정을 만들 수 없습니다.")
        }
        val number = schemeFor(owner.module).next(latest?.number, command.change)
        val revision = revisions.saveAndFlush(
            CoreRevision(
                owner = owner,
                number = number,
                sequenceNo = (latest?.sequenceNo ?: 0) + 1,
                createdBy = command.actor.userId,
                note = command.note?.trim()?.takeIf { it.isNotEmpty() },
            ),
        )
        val file = command.file?.let { files.saveAndFlush(it.toEntity(revision.id)) }
        audit.record(
            command.actor.userId,
            command.scope,
            revision.ownerRef,
            "REVISION_CREATED",
            beforeState = latest?.let { describe(it) },
            afterState = describe(revision),
        )
        return revision.toView(file)
    }

    /**
     * 아직 파일 메타가 없는 IN_WORK 리비전에 한 건을 붙인다. 교체는 허용하지 않는다.
     *
     * @param note 리비전의 메모를 이 값으로 바꾼다. null이면 그대로 둔다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun attachFile(revisionId: String, scope: ScopeRef, input: FileMetaInput, actor: Actor, note: String? = null): RevisionView {
        validateFile(input)
        validateNote(note)
        val revision = findEntity(revisionId)
        if (revision.lifecycleState != LifecycleState.IN_WORK) {
            throw PlmException.invalidTransition("작성 중인 리비전에만 파일 정보를 등록할 수 있습니다.")
        }
        if (files.existsByRevisionId(revisionId)) throw PlmException.duplicate("이미 파일 정보가 등록된 리비전입니다.")
        note?.let(revision::writeNote)
        val file = files.saveAndFlush(input.toEntity(revisionId))
        audit.record(actor.userId, scope, revision.ownerRef, "REVISION_FILE_ATTACHED", afterState = file.fileName)
        return revision.toView(file)
    }

    /**
     * 수명주기를 바꾼다. RELEASED·OBSOLETE가 되면 같은 트랜잭션에서 [RevisionStateChangedEvent]를 발행한다.
     *
     * RELEASED와 OBSOLETE에서 나가는 전이는 없다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun transition(revisionId: String, target: LifecycleState, scope: ScopeRef, actor: Actor): RevisionView {
        val revision = findEntity(revisionId)
        val before = revision.lifecycleState
        if (!before.canMoveTo(target)) {
            throw PlmException.invalidTransition("$before 상태의 리비전은 $target 상태로 바꿀 수 없습니다.")
        }
        revision.moveTo(target)
        revisions.flush()
        val file = files.findAllByRevisionIdIn(listOf(revisionId)).firstOrNull()
        audit.record(actor.userId, scope, revision.ownerRef, "REVISION_STATE_CHANGED", before.name, target.name)
        if (target.isFrozen) {
            events.publish(
                RevisionStateChangedEvent(
                    eventId = UUID.randomUUID().toString(),
                    ownerRef = revision.ownerRef,
                    scopeRef = scope,
                    revisionId = revision.id,
                    revisionLabel = revision.revisionLabel,
                    iteration = revision.iteration,
                    lifecycleState = target,
                    sha256 = file?.sha256,
                    actorId = actor.userId,
                    occurredAt = clock.nowUtc(),
                ),
            )
        }
        return revision.toView(file)
    }

    /**
     * 리비전 행을 ID 오름차순으로 FOR UPDATE로 잠근다. 없는 ID는 무시하며 존재·상태 검사는 호출자가 한다.
     *
     * scope와 소유 마스터를 잠근 뒤, 결재 요청·단계나 종속 행을 잠그기 전에 호출한다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun lockAll(revisionIds: Collection<String>) {
        if (revisionIds.isNotEmpty()) revisions.findAllByIdForUpdate(revisionIds.toSortedSet())
    }

    @Transactional(readOnly = true)
    fun find(revisionId: String): RevisionView? = revisions.findById(revisionId).map { withFiles(listOf(it)).single() }.orElse(null)

    @Transactional(readOnly = true)
    fun findAll(revisionIds: Collection<String>): Map<String, RevisionView> =
        if (revisionIds.isEmpty()) emptyMap() else withFiles(revisions.findAllById(revisionIds.toSet())).associateBy { it.id }

    /** 생성 순번 기준 최신 리비전. */
    @Transactional(readOnly = true)
    fun findLatest(owner: ExternalArtifactRef): RevisionView? = findLatestEntity(owner)?.let { withFiles(listOf(it)).single() }

    /** 소유 객체 ID → 최신 리비전. 목록 화면의 N+1을 피하기 위한 일괄 조회다. */
    @Transactional(readOnly = true)
    fun findLatest(module: String, entityType: String, ownerIds: Collection<String>): Map<String, RevisionView> =
        if (ownerIds.isEmpty()) {
            emptyMap()
        } else {
            withFiles(revisions.findLatest(module, entityType, ownerIds.toSet())).associateBy { it.ownerRef.entityId }
        }

    /** 소유 객체 ID → 가장 나중에 릴리스된 리비전. 릴리스된 적이 없는 객체는 결과에서 빠진다. */
    @Transactional(readOnly = true)
    fun findLatestReleased(module: String, entityType: String, ownerIds: Collection<String>): Map<String, RevisionView> =
        if (ownerIds.isEmpty()) {
            emptyMap()
        } else {
            withFiles(revisions.findLatestReleased(module, entityType, ownerIds.toSet())).associateBy { it.ownerRef.entityId }
        }

    /**
     * [findLatestReleased]와 같지만 지금 커밋된 값을 잠가 읽는다. 앞선 조회가 정한 스냅샷(REPEATABLE READ)에 매이지 않는다.
     *
     * scope와 소유 마스터를 잠근 뒤, 결재 요청·단계를 잠그기 전에 호출한다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun findLatestReleasedForUpdate(module: String, entityType: String, ownerIds: Collection<String>): Map<String, RevisionView> =
        if (ownerIds.isEmpty()) {
            emptyMap()
        } else {
            // 순번 오름차순이라 객체마다 마지막 값이 남는다.
            withFiles(revisions.findReleasedForUpdate(module, entityType, ownerIds.toSortedSet()).associateBy { it.ownerId }.values.toList())
                .associateBy { it.ownerRef.entityId }
        }

    /** 최신이거나 릴리스된 리비전의 ID. 새 반복으로 대체된 미릴리스 리비전만 빠진다. */
    @Transactional(readOnly = true)
    fun findLatestOrReleasedIds(module: String, entityType: String, ownerIds: Collection<String>): Set<String> =
        if (ownerIds.isEmpty()) emptySet() else revisions.findLatestOrReleasedIds(module, entityType, ownerIds.toSet()).toSet()

    /** 최신순 전체 이력. */
    @Transactional(readOnly = true)
    fun history(owner: ExternalArtifactRef): List<RevisionView> = withFiles(
        revisions.findAllByOwnerModuleAndOwnerTypeAndOwnerIdOrderBySequenceNoDesc(owner.module, owner.entityType, owner.entityId),
    )

    private fun withFiles(found: List<CoreRevision>): List<RevisionView> {
        if (found.isEmpty()) return emptyList()
        val byRevision = files.findAllByRevisionIdIn(found.map { it.id }).associateBy { it.revisionId }
        return found.map { it.toView(byRevision[it.id]) }
    }

    private fun findEntity(revisionId: String): CoreRevision =
        revisions.findById(revisionId).orElseThrow { PlmException.notFound("리비전을 찾을 수 없습니다.") }

    private fun findLatestEntity(owner: ExternalArtifactRef): CoreRevision? =
        revisions.findFirstByOwnerModuleAndOwnerTypeAndOwnerIdOrderBySequenceNoDesc(owner.module, owner.entityType, owner.entityId)

    private fun schemeFor(module: String): RevisionScheme {
        val matched = schemes.orderedStream().filter { it.module == module }.toList()
        check(matched.size == 1) { "모듈 $module 의 RevisionScheme은 정확히 1개여야 합니다(현재 ${matched.size}개)." }
        return matched.single()
    }

    private fun describe(revision: CoreRevision) = "${revision.revisionLabel}.${revision.iteration}:${revision.lifecycleState}"

    private fun FileMetaInput.toEntity(revisionId: String) =
        CoreFileMeta(revisionId, fileName.trim(), sizeBytes, sha256, mimeType, storageKey)

    private fun validateNote(note: String?) {
        if ((note?.length ?: 0) > MAX_NOTE_LENGTH) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "note", "개정 사유는 ${MAX_NOTE_LENGTH}자 이하입니다.")
        }
    }

    private fun validateFile(file: FileMetaInput) {
        val violations = buildList {
            if (!FileNames.isValid(file.fileName.trim())) {
                add(Violation(ViolationCode.INVALID_FORMAT, "파일명은 경로 없는 1~255자 이름이어야 합니다.", "fileName"))
            }
            if (file.sizeBytes < 0) add(Violation(ViolationCode.OUT_OF_RANGE, "파일 크기는 0 이상이어야 합니다.", "sizeBytes"))
            if (!SHA256.matches(file.sha256)) {
                add(Violation(ViolationCode.INVALID_FORMAT, "sha256은 소문자 16진수 64자리여야 합니다.", "sha256"))
            }
            if ((file.mimeType?.length ?: 0) > 128) add(Violation(ViolationCode.OUT_OF_RANGE, "mimeType은 128자 이하입니다.", "mimeType"))
            if ((file.storageKey?.length ?: 0) > 512) {
                add(Violation(ViolationCode.OUT_OF_RANGE, "storageKey는 512자 이하입니다.", "storageKey"))
            }
        }
        if (violations.isNotEmpty()) throw PlmException.invalidInput("파일 정보를 확인하세요.", *violations.toTypedArray())
    }

    private companion object {
        const val MAX_NOTE_LENGTH = 1000
        val SHA256 = Regex("^[0-9a-f]{64}$")
    }
}
