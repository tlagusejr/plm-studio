package studio.plm.pms.gate

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import jakarta.persistence.Id
import jakarta.persistence.Table
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.beans.factory.ObjectProvider
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExpectedVersion
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.gate.GateTarget
import studio.plm.core.gate.GateTargetCandidate
import studio.plm.core.gate.GateTargetInfo
import studio.plm.core.gate.GateTargetSource
import studio.plm.core.persistence.ImmutableEntity
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.Actor
import studio.plm.pms.api.DeletedResult
import studio.plm.pms.api.GateStatus
import studio.plm.pms.api.LockedProjectScope
import studio.plm.pms.api.PmsRefs
import studio.plm.pms.api.ProjectWriteResponse
import studio.plm.pms.project.ProjectAccessService
import studio.plm.pms.project.requireActive
import studio.plm.pms.project.requirePm
import java.time.Instant
import java.util.UUID

/** 게이트에 지정할 수 있는 PDM 유형. 문서·ECO·ECR은 지정하지 않는다. */
enum class GatePdmTargetType { PART, BOM }

/** 게이트에 지정한 PDM 개정. 바꾸지 않고 지우고 다시 넣는다. */
@Entity
@Table(name = "pms_gate_pdm_target")
class GatePdmTarget(val gateId: String, target: GateTarget, val createdBy: String) : VersionedEntity() {
    val targetModule: String = target.ref.module

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    val targetType: GatePdmTargetType = GatePdmTargetType.valueOf(target.ref.entityType)
    val targetId: String = target.ref.entityId
    val revisionId: String = requireNotNull(target.ref.revisionId)

    /** PDM이 판정한 소속 범위. 요청 값이 아니다. */
    val pdmScopeId: String = target.scopeId

    val target: GateTarget get() = GateTarget(ExternalArtifactRef(targetModule, targetType.name, targetId, revisionId), pdmScopeId)
}

/** 상신 때 고정한 지정 목록. 반려·회수돼도 지우지 않는다. */
@Entity
@Table(name = "pms_gate_pdm_evidence")
class GatePdmEvidence(val requestId: String, target: GateTarget) : ImmutableEntity<String>() {
    @Id
    @Column(name = "id")
    private val key = UUID.randomUUID().toString()
    val targetModule: String = target.ref.module

    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    val targetType: GatePdmTargetType = GatePdmTargetType.valueOf(target.ref.entityType)
    val targetId: String = target.ref.entityId
    val revisionId: String = requireNotNull(target.ref.revisionId)
    val pdmScopeId: String = target.scopeId
    val target: GateTarget get() = GateTarget(ExternalArtifactRef(targetModule, targetType.name, targetId, revisionId), pdmScopeId)
    override fun getId() = key
}

interface GatePdmTargetRepository : JpaRepository<GatePdmTarget, String> {
    fun findAllByGateIdOrderByCreatedAtAscIdAsc(gateId: String): List<GatePdmTarget>
    fun existsByGateIdAndTargetTypeAndTargetId(gateId: String, targetType: GatePdmTargetType, targetId: String): Boolean
}

interface GatePdmEvidenceRepository : JpaRepository<GatePdmEvidence, String> {
    fun findAllByRequestIdOrderByTargetTypeAscTargetIdAsc(requestId: String): List<GatePdmEvidence>
}

data class GatePdmTargetCreate(val entityType: GatePdmTargetType, val entityId: String, val revisionId: String?)

data class GatePdmTargetView(
    val id: String, val ref: ExternalArtifactRef, val scopeId: String, val number: String, val name: String,
    val revisionLabel: String, val usage: String?, val createdBy: String, val createdAt: Instant,
)

/** 읽을 수 있는 대상만 [items]에 담는다. 나머지는 몇 개든 [hasRestrictedItems]로만 알린다. */
data class GatePdmTargetsResponse(val projectVersion: Long, val items: List<GatePdmTargetView>, val hasRestrictedItems: Boolean)

/**
 * 게이트의 PDM 대상 지정·해제·조회와 상신·최종 승인 때의 확인.
 *
 * PDM은 core의 [GateTargetSource]로만 만난다. 등록된 구현이 없으면 볼 수도 지정할 수도 없는 것으로 본다.
 */
@Service
@Transactional(readOnly = true)
class GatePdmTargetService(
    private val projects: ProjectAccessService,
    private val access: GateAccessService,
    private val targets: GatePdmTargetRepository,
    private val evidence: GatePdmEvidenceRepository,
    private val sources: ObjectProvider<GateTargetSource>,
    private val audit: AuditLogService,
) {
    fun list(id: String, gateId: String, actor: Actor): GatePdmTargetsResponse {
        val scope = projects.requireRead(id, actor)
        val rows = targets.findAllByGateIdOrderByCreatedAtAscIdAsc(access.get(id, gateId).id)
        val views = views(rows, actor)
        return GatePdmTargetsResponse(scope.version, views, hasRestrictedItems = views.size < rows.size)
    }

    @Transactional
    fun add(id: String, gateId: String, actor: Actor, version: Long, input: GatePdmTargetCreate): ProjectWriteResponse<GatePdmTargetView> {
        lateinit var gate: Gate
        lateinit var candidate: GateTargetCandidate
        val scope = projects.lockForWrite(id, actor, version) {
            gate = access.get(id, gateId)
            it.requirePm()
            val revisionId = input.revisionId?.takeIf(String::isNotBlank)
                ?: throw PlmException.invalidInput(ViolationCode.PIN_REVISION_REQUIRED, "revisionId", "지정할 개정이 필요합니다.")
            // 없는 대상과 볼 수 없는 대상은 같은 404다. 이미 지정했는지도 이 확인을 지난 사람에게만 알린다.
            candidate = input.entityId.takeIf(EntityIds::isCanonical)
                ?.let { entityId -> source()?.find(ExternalArtifactRef(ModuleCodes.PDM, input.entityType.name, entityId, revisionId), actor) }
                ?: throw targetNotFound()
        }
        requireOpen(scope, gate)
        when (candidate.problem) {
            null -> Unit
            ViolationCode.COMPONENT_NOT_RELEASED ->
                throw PlmException.invalidInput(ViolationCode.COMPONENT_NOT_RELEASED, "revisionId", "발행된 개정만 지정할 수 있습니다.")
            else -> throw PlmException.invalidInput(ViolationCode.REVISION_NOT_LATEST, "revisionId", "가장 최근에 발행된 개정만 지정할 수 있습니다.")
        }
        val ref = candidate.target.ref
        if (targets.existsByGateIdAndTargetTypeAndTargetId(gate.id, input.entityType, ref.entityId))
            throw PlmException.duplicate("이미 이 게이트에 지정한 대상입니다.")
        val row = targets.saveAndFlush(GatePdmTarget(gate.id, candidate.target, actor.userId))
        audit.record(actor.userId, PmsRefs.scope(id), ref, "GATE_PDM_TARGET_ADDED", afterState = "gateId=${gate.id}")
        val view = views(listOf(row), actor).single()
        return ProjectWriteResponse(id, projects.finishWrite(id), view)
    }

    @Transactional
    fun remove(id: String, gateId: String, targetId: String, actor: Actor, version: Long): ProjectWriteResponse<DeletedResult> {
        lateinit var gate: Gate
        lateinit var row: GatePdmTarget
        val scope = projects.lockForWrite(id, actor, version) {
            gate = access.get(id, gateId)
            it.requirePm()
            row = EntityIds.findCanonical(targetId) { key -> targets.findById(key).orElse(null) }
                ?.takeIf { found -> found.gateId == gate.id && isMember(listOf(found.target), actor) } ?: throw targetNotFound()
        }
        requireOpen(scope, gate)
        targets.delete(row)
        audit.record(actor.userId, PmsRefs.scope(id), row.target.ref, "GATE_PDM_TARGET_REMOVED", beforeState = "gateId=${gate.id}")
        return ProjectWriteResponse(id, projects.finishWrite(id), DeletedResult(row.id))
    }

    /** 상신 권한. 지정한 대상의 PDM 범위 모두의 멤버여야 한다. 대상이 없으면 확인할 것도 없다. */
    fun requireSubmitter(gate: Gate, actor: Actor) {
        if (!isMember(targetsOf(gate), actor)) throw notSubmitter()
    }

    /**
     * 상신할 대상을 잠그고 그때 커밋된 최신 발행본인지 확인한다. 돌려주는 위반에는 상신자가 볼 수 있는 상세가 들어 있다.
     *
     * 프로젝트를 잠근 뒤, 이 트랜잭션에서 PDM 객체를 읽기 전에, 그리고 결재 요청을 만들기 전에 부른다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun lockForSubmit(gate: Gate, actor: Actor): GatePdmSubmission {
        val current = targetsOf(gate)
        if (current.isEmpty()) return GatePdmSubmission(emptyList(), emptyList())
        val problems = source()?.lock(current, actor) ?: throw notSubmitter()
        return GatePdmSubmission(current, problems.map { (ref, code) -> violation(ref, code) })
    }

    @Transactional(propagation = Propagation.MANDATORY)
    fun saveEvidence(requestId: String, submission: GatePdmSubmission) {
        evidence.saveAll(submission.targets.map { GatePdmEvidence(requestId, it) })
    }

    /**
     * 게이트 보드와 조건 확인에 보여 줄 위반. 잠그지 않은 참고 값이다.
     *
     * 읽을 수 있는 대상만 상세를 주고, 나머지는 몇 개든 일반 위반 하나로 알린다. 통과한 게이트는 부르지 않는다.
     */
    fun violations(gate: Gate, actor: Actor): List<Violation> {
        val current = if (gate.status == GateStatus.IN_REVIEW) sealed(gate) ?: return listOf(restricted()) else targetsOf(gate)
        if (current.isEmpty()) return emptyList()
        val source = source()
        val problems = source?.problems(current) ?: current.associate { it.ref to ViolationCode.EVIDENCE_CHANGED }
        val readable = source?.describe(current, actor)?.keys.orEmpty()
        return violations(problems, readable)
    }

    /**
     * 최종 승인 전에 상신 때 고정한 대상 전체를 잠그고 여전히 최신 발행본인지 확인한다. 아니면 409 GATE_BLOCKED다.
     *
     * 프로젝트를 잠근 뒤, 이 트랜잭션에서 PDM 객체를 읽거나 결재 요청을 잠그기 전에 부른다. 결재자가 PDM을 볼 수 없어도
     * 전체를 확인하고, 볼 수 없는 대상의 문제는 일반 위반 하나로만 알린다.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    fun lockForFinalApproval(gate: Gate, actor: Actor) {
        val targets = requireSealed(gate)
        if (targets.isEmpty()) return
        val source = source() ?: throw PlmException.gateBlocked(listOf(restricted()))
        val (problems, readable) = try {
            source.lockSealed(targets, actor)
        } catch (e: PlmException) {
            // 대상이 사라졌거나 다른 범위로 옮겨졌다. 유형이 드러나는 원래 메시지는 알리지 않는다.
            throw PlmException(ErrorCode.GATE_BLOCKED, PlmException.gateBlocked(emptyList()).message, listOf(restricted()), e)
        }
        if (problems.isNotEmpty()) throw PlmException.gateBlocked(violations(problems, readable))
    }

    /** 결재 중인 게이트가 상신 때 고정한 대상. 게이트의 지정 목록과 다르면 통과시키지 않는다. */
    fun requireSealed(gate: Gate): List<GateTarget> = sealed(gate) ?: throw PlmException.gateBlocked(listOf(restricted()))

    /** 기준선을 저장하다 난 위반에서 [targets]의 ID를 빼고 일반 위반 하나로 바꾼다. */
    fun hideTargets(error: PlmException, targets: List<GateTarget>): PlmException {
        val ids = targets.map { it.ref.entityId }.toSet()
        val (hidden, shown) = error.violations.partition { it.entityId in ids }
        return if (hidden.isEmpty()) error else PlmException(error.code, error.message, shown + restricted(), error)
    }

    /** 고정된 PDM 개정의 표시 정보. [actor]가 읽을 수 없는 것은 빠진다. */
    fun describePinned(refs: List<ExternalArtifactRef>, actor: Actor): Map<ExternalArtifactRef, GateTargetInfo> =
        source()?.describePinned(refs, actor).orEmpty()

    /** 읽을 수 있는 대상은 상세를, 나머지는 몇 개든 일반 위반 하나를 준다. */
    private fun violations(problems: Map<ExternalArtifactRef, ViolationCode>, readable: Set<ExternalArtifactRef>): List<Violation> {
        val shown = problems.filterKeys { it in readable }.map { (ref, code) -> violation(ref, code) }
        return if (shown.size < problems.size) shown + restricted() else shown
    }

    private fun restricted() = Violation(ViolationCode.HOOK_VIOLATION, "접근이 제한된 PDM 대상의 조건이 맞지 않습니다.")

    private fun sealed(gate: Gate): List<GateTarget>? {
        val sealed = gate.activeRequestId?.let(evidence::findAllByRequestIdOrderByTargetTypeAscTargetIdAsc).orEmpty().map { it.target }
        return sealed.takeIf { it.toSet() == targetsOf(gate).toSet() }
    }

    private fun targetNotFound() = PlmException.notFound("지정할 PDM 대상을 찾을 수 없습니다.")

    private fun notSubmitter() = PlmException.forbidden("지정한 PDM 대상의 범위 멤버만 상신할 수 있습니다.")

    private fun violation(ref: ExternalArtifactRef, code: ViolationCode) = when (code) {
        ViolationCode.COMPONENT_NOT_RELEASED -> Violation(code, "지정한 PDM 개정이 발행된 상태가 아닙니다.", FIELD, ref.entityId)
        else -> Violation(ViolationCode.EVIDENCE_CHANGED, "지정한 뒤 PDM에 새 발행본이 나왔습니다. 대상을 다시 지정하세요.", FIELD, ref.entityId)
    }

    private fun requireOpen(scope: LockedProjectScope, gate: Gate) {
        scope.requireActive()
        if (gate.id != scope.currentGateId || gate.status != GateStatus.OPEN)
            throw PlmException.invalidTransition("현재 열린 게이트의 대상만 바꿀 수 있습니다.")
    }

    private fun targetsOf(gate: Gate) = targets.findAllByGateIdOrderByCreatedAtAscIdAsc(gate.id).map { it.target }

    private fun isMember(targets: List<GateTarget>, actor: Actor): Boolean {
        val scopeIds = targets.map { it.scopeId }.toSet()
        return scopeIds.isEmpty() || source()?.memberScopes(scopeIds, actor).orEmpty().containsAll(scopeIds)
    }

    private fun views(rows: List<GatePdmTarget>, actor: Actor): List<GatePdmTargetView> {
        val infos = source()?.describe(rows.map { it.target }, actor).orEmpty()
        return rows.mapNotNull { row ->
            infos[row.target.ref]?.let {
                GatePdmTargetView(row.id, row.target.ref, row.pdmScopeId, it.number, it.name, it.revisionLabel, it.usage, row.createdBy, row.createdAt)
            }
        }
    }

    private fun source(): GateTargetSource? {
        val matched = sources.orderedStream().filter { it.module == ModuleCodes.PDM }.toList()
        check(matched.size <= 1) { "PDM 모듈의 GateTargetSource가 중복 등록됐습니다(${matched.size}개)." }
        return matched.singleOrNull()
    }

    private companion object {
        /** 산출물 위반과 구분하는 표시. */
        const val FIELD = "pdmTargets"
    }
}

/** 상신할 때 잠근 대상과 그때 찾은 위반. */
data class GatePdmSubmission(val targets: List<GateTarget>, val violations: List<Violation>)

@RestController
@RequestMapping("/api/v1/projects/{id}/gates/{gateId}/pdm-targets")
class GatePdmTargetController(private val service: GatePdmTargetService) {
    @GetMapping
    fun list(@PathVariable id: String, @PathVariable gateId: String, actor: Actor) = service.list(id, gateId, actor)

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun add(@PathVariable id: String, @PathVariable gateId: String, actor: Actor, expected: ExpectedVersion,
            @RequestBody input: GatePdmTargetCreate) = service.add(id, gateId, actor, expected.value, input)

    @DeleteMapping("/{targetId}")
    fun remove(@PathVariable id: String, @PathVariable gateId: String, @PathVariable targetId: String, actor: Actor, expected: ExpectedVersion) =
        service.remove(id, gateId, targetId, actor, expected.value)
}
