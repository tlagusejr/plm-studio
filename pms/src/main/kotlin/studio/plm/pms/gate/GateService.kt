package studio.plm.pms.gate

import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.core.JsonParser
import com.fasterxml.jackson.core.JsonToken
import com.fasterxml.jackson.databind.DeserializationContext
import com.fasterxml.jackson.databind.JsonDeserializer
import com.fasterxml.jackson.databind.annotation.JsonDeserialize
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import org.springframework.web.bind.annotation.*
import studio.plm.core.approval.*
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.*
import studio.plm.core.common.ViolationCode.*
import studio.plm.core.gate.*
import studio.plm.core.link.ModuleLinkService
import studio.plm.core.revision.RevisionService
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.pms.api.*
import studio.plm.pms.project.*
import java.time.Instant
import java.time.LocalDate
import java.time.format.DateTimeParseException

@JsonInclude(JsonInclude.Include.NON_NULL)
data class GateViolation(val code: ViolationCode, val message: String, val field: String?, val entityId: String?)

private fun List<Violation>.response() = map { GateViolation(it.code, it.message, it.field, it.entityId) }

data class GateResponse(
    val id: String, val seq: Int, val stage: GateStage, val status: GateStatus, val dueDate: LocalDate,
    val activeRequestId: String?, val passedAt: Instant?, val baselineId: String?, val violations: List<GateViolation>,
)
data class GateCheck(val projectVersion: Long, val eligible: Boolean, val violations: List<GateViolation>)

/** 통과한 게이트의 기준선. 통과할 때 고정한 개정만 담고 최신 개정은 보지 않는다. */
sealed interface GateBaselineResult

/** PMS 산출물만 고정한 기준선. */
data class GateBaselineResponse(
    val projectVersion: Long, val baselineId: String, val gateId: String, val createdBy: String, val createdAt: Instant,
    val items: List<GateBaselineItem>,
) : GateBaselineResult

data class GateBaselineItem(val ref: ExternalArtifactRef, val name: String?, val revisionLabel: String?)

/** PDM 대상도 고정한 기준선. 읽을 수 없는 항목은 몇 개든 [hasRestrictedItems]로만 알린다. */
data class GatePdmBaselineResponse(
    val projectVersion: Long, val baselineId: String, val gateId: String, val createdBy: String, val createdAt: Instant,
    val items: List<GatePdmBaselineItem>, val hasRestrictedItems: Boolean,
) : GateBaselineResult

/** [usage]는 BOM만 값이 있다. */
data class GatePdmBaselineItem(val ref: ExternalArtifactRef, val name: String?, val revisionLabel: String?, val usage: String?)

data class GateSubmit(val approverIds: List<String>)
data class GatePatch(@field:JsonDeserialize(using = GateDueDateDeserializer::class) val dueDate: LocalDate)

internal class GateDueDateDeserializer : JsonDeserializer<LocalDate>() {
    private val format = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}")

    override fun deserialize(parser: JsonParser, context: DeserializationContext): LocalDate? {
        if (parser.hasToken(JsonToken.VALUE_STRING)) {
            val value = parser.text
            if (value.isBlank()) return null // 기존 필수값 오류 유지
            if (format.matches(value)) {
                try {
                    return LocalDate.parse(value)
                } catch (_: DateTimeParseException) {
                    // 존재하지 않는 날짜도 같은 형식 오류로 처리한다.
                }
            }
        }
        return context.reportInputMismatch(LocalDate::class.java, "Expected a calendar date in YYYY-MM-DD format")
    }
}

data class Verification(val refs: List<ExternalArtifactRef>, val violations: List<Violation>) {
    fun requireEligible(): List<ExternalArtifactRef> {
        if (violations.isNotEmpty()) throw PlmException.gateBlocked(violations)
        return refs
    }
}

@Service
class GateRules(
    private val projects: ProjectAccessService,
    private val quality: QualityRead,
    private val evidence: EvidenceRepository,
    private val hooks: GateVerificationService,
    private val links: ModuleLinkService,
) {
    fun verify(gate: Gate, actor: Actor): Verification {
        val id = gate.projectId
        val p = projects.project(id)
        val issues = mutableListOf<Violation>()
        if (!p.status.writable || p.currentSeq != gate.seq || gate.status !in setOf(GateStatus.OPEN, GateStatus.IN_REVIEW)) {
            issues.add(Violation(GATE_NOT_CURRENT, "현재 진행 단계가 아닙니다.", entityId = gate.id))
        }
        val required = quality.evidence(id, gate.id)
        if (required.isEmpty()) issues.add(Violation(REQUIRED_DELIVERABLE_MISSING, "필수 산출물이 없습니다.", entityId = gate.id))
        val refs = required.mapNotNull {
            if (it.status == DeliverableStatus.APPROVED && it.revisionId != null) PmsRefs.deliverable(it.deliverableId, it.revisionId)
            else {
                issues.add(Violation(DELIVERABLE_NOT_APPROVED, "최신 개정이 승인되지 않았습니다.", entityId = it.deliverableId))
                null
            }
        }
        quality.pendingDeliverables(id, gate.id).forEach {
            issues.add(Violation(DELIVERABLE_APPROVAL_PENDING, "산출물 결재가 진행 중입니다.", entityId = it.deliverableId))
        }
        quality.blockers(id, gate.id).forEach {
            issues.add(Violation(BLOCKING_TICKET_OPEN, "미해결 차단 티켓이 있습니다.", entityId = it.ticketId))
        }
        issues += changedEvidence(gate, required)
        val visible = links.listFrom(ModuleCodes.PMS, PmsRefs.PROJECT, listOf(id), actor) +
            links.listFrom(ModuleCodes.PMS, PmsRefs.GATE, listOf(gate.id), actor) +
            links.listFrom(ModuleCodes.PMS, PmsRefs.DELIVERABLE, required.map { it.deliverableId }, actor)
        issues += hooks.verify(GateContext(id, gate.id, gate.stage.name, actor.userId, refs, visible))
        return Verification(refs, issues)
    }

    /** 결재 중인 게이트에서 상신 당시 근거와 달라진 필수 산출물. */
    private fun changedEvidence(gate: Gate, required: List<EvidenceItem>): List<Violation> {
        val request = gate.activeRequestId ?: return emptyList()
        val snapshot = evidence.findAllByRequestId(request).associate { it.deliverableId to it.revisionId }
        val latest = required.associate { it.deliverableId to it.revisionId }
        return (snapshot.keys + latest.keys).filter { it !in snapshot || snapshot[it] != latest[it] }
            .map { Violation(EVIDENCE_CHANGED, "상신 근거가 변경되었습니다.", entityId = it) }
    }
}

@Service
@Transactional(readOnly = true)
class GateService(
    private val projects: ProjectAccessService,
    private val access: GateAccessService,
    private val gates: GateRepository,
    private val members: MemberRepository,
    private val users: UserService,
    private val rules: GateRules,
    private val engine: ApprovalEngine,
    private val evidence: EvidenceRepository,
    private val baselines: BaselineQueryService,
    private val quality: QualityRead,
    private val revisions: RevisionService,
    private val pdmTargets: GatePdmTargetService,
    private val audit: AuditLogService,
) {
    private fun Gate.view(actor: Actor): GateResponse {
        val issues = if (status == GateStatus.OPEN || status == GateStatus.IN_REVIEW)
            (rules.verify(this, actor).violations + pdmTargets.violations(this, actor)).response() else emptyList()
        return GateResponse(id, seq, stage, status, dueDate, activeRequestId, passedAt, baselineId, issues)
    }

    fun list(id: String, actor: Actor): ProjectItemsResponse<GateResponse> {
        val scope = projects.requireRead(id, actor)
        return ProjectItemsResponse(scope.version, gates.findAllByProjectIdOrderBySeq(id).map { it.view(actor) })
    }

    /**
     * 아직 통과하지 않은 게이트의 예정일을 바꾼다.
     *
     * 프로젝트 기간은 통과하지 않은 게이트의 예정일을 모두 품어야 한다. 그래서 결재 중인 게이트도 바꿀 수 있어야
     * PM이 기간을 줄일 수 있다. 예정일은 결재 근거가 아니므로 진행 중인 결재에 영향을 주지 않는다.
     */
    @Transactional
    fun changeDueDate(id: String, gateId: String, actor: Actor, version: Long, dueDate: LocalDate): ProjectWriteResponse<GateResponse> {
        lateinit var gate: Gate
        val scope = projects.lockForWrite(id, actor, version) {
            gate = access.get(id, gateId)
            it.requirePm()
        }
        scope.requireActive()
        if (gate.status == GateStatus.PASSED) throw PlmException.invalidTransition("통과한 게이트의 예정일은 바꿀 수 없습니다.")
        if (dueDate !in scope.startDate..scope.endDate)
            throw PlmException.invalidInput(GATE_DUE_OUT_OF_RANGE, "dueDate", "게이트 예정일은 프로젝트 기간 안이어야 합니다.")
        val before = gate.dueDate
        gate.dueDate = dueDate
        audit.record(actor.userId, PmsRefs.scope(id), PmsRefs.gate(gate.id), "GATE_DUE_DATE_CHANGED", "dueDate=$before", "dueDate=$dueDate")
        return ProjectWriteResponse(id, projects.finishWrite(id), gate.view(actor))
    }

    fun check(id: String, gateId: String, actor: Actor): GateCheck {
        val scope = projects.requireRead(id, actor)
        val gate = access.get(id, gateId)
        val pdm = if (gate.status == GateStatus.PASSED) emptyList() else pdmTargets.violations(gate, actor)
        val issues = (rules.verify(gate, actor).violations + pdm).response()
        return GateCheck(scope.version, issues.isEmpty(), issues)
    }

    fun baseline(id: String, gateId: String, actor: Actor): GateBaselineResult {
        val scope = projects.requireRead(id, actor)
        val gate = access.get(id, gateId)
        val baselineId = gate.baselineId ?: throw PlmException.notFound("아직 통과하지 않은 게이트입니다.")
        val baseline = checkNotNull(baselines.find(baselineId)) { "게이트가 가리키는 기준선이 없습니다: $baselineId" }
        val pinned = baseline.items.filter { it.module == ModuleCodes.PMS && it.entityType == PmsRefs.DELIVERABLE }
        val titles = quality.deliverableTitles(id, pinned.map { it.entityId }.toSet())
        val pinnedRevisions = revisions.findAll(pinned.mapNotNull { it.revisionId })
        val deliverables = pinned.associateWith { GateBaselineItem(it, titles[it.entityId], pinnedRevisions[it.revisionId]?.revisionLabel) }
        if (pinned.size == baseline.items.size)
            return GateBaselineResponse(scope.version, baseline.id, gate.id, baseline.createdBy, baseline.createdAt, deliverables.values.toList())
        // 산출물이 아닌 항목은 읽을 수 있다고 확인된 것만 담는다. 모르는 유형도 접근 제한으로 본다.
        val pdm = pdmTargets.describePinned(baseline.items - pinned.toSet(), actor)
        val items = baseline.items.mapNotNull { ref ->
            deliverables[ref]?.let { GatePdmBaselineItem(ref, it.name, it.revisionLabel, null) }
                ?: pdm[ref]?.let { GatePdmBaselineItem(ref, it.name, it.revisionLabel, it.usage) }
        }
        return GatePdmBaselineResponse(scope.version, baseline.id, gate.id, baseline.createdBy, baseline.createdAt, items,
            hasRestrictedItems = items.size < baseline.items.size)
    }

    @Transactional
    fun submit(id: String, gateId: String, actor: Actor, version: Long, ids: List<String>): ProjectWriteResponse<ApprovalResponse> {
        lateinit var gate: Gate
        val scope = projects.lockForWrite(id, actor, version) {
            gate = access.get(id, gateId)
            it.requirePm()
            pdmTargets.requireSubmitter(gate, actor)
        }
        scope.requireActive()
        validateApprovers(id, actor, ids)
        if (gate.status == GateStatus.IN_REVIEW) throw PlmException(ErrorCode.APPROVAL_PENDING, "결재 중입니다.")
        // 링크 검증 훅이 PDM 객체를 읽기 전에 잠근다. 먼저 읽으면 잠금을 기다리는 사이의 변경이 오래된 값으로 보인다.
        val pdm = pdmTargets.lockForSubmit(gate, actor)
        val verified = rules.verify(gate, actor)
        val refs = verified.copy(violations = verified.violations + pdm.violations).requireEligible()
        val approval = engine.submit(SubmitApprovalCommand(PmsRefs.gate(gate.id), PmsRefs.scope(id),
            projects.project(id).name + " · " + gate.stage.name, ids, actor))
        evidence.saveAll(refs.map { GateEvidence(approval.id, it.entityId, it.revisionId!!) })
        pdmTargets.saveEvidence(approval.id, pdm)
        val next = projects.finishWrite(id)
        return ProjectWriteResponse(id, next, ApprovalResponse.of(approval, next))
    }

    private fun validateApprovers(id: String, actor: Actor, ids: List<String>) {
        if (ids.size !in 1..ApprovalEngine.MAX_STEPS) throw PlmException.invalidInput(OUT_OF_RANGE, "approverIds", "결재자는 1~3명입니다.")
        val active = users.findActiveIds(ids)
        val roles = members.findAllByProjectId(id).associate { it.userId to it.memberRole }
        val issues = buildList {
            ids.distinct().forEach { user ->
                if (user !in active || roles[user] != ProjectRole.APPROVER)
                    add(Violation(APPROVER_NOT_ELIGIBLE, "활성 결재자만 지정할 수 있습니다.", "approverIds", user))
                if (user == actor.userId) add(Violation(SELF_APPROVAL, "자기 결재는 불가합니다.", "approverIds", user))
                if (ids.count { it == user } > 1) add(Violation(DUPLICATE_APPROVER, "중복 결재자입니다.", "approverIds", user))
            }
        }
        if (issues.isNotEmpty()) throw PlmException(ErrorCode.INVALID_INPUT, "결재자를 확인하세요.", issues)
    }
}

@RestController
@RequestMapping("/api/v1/projects/{id}/gates")
class GateController(private val service: GateService) {
    @GetMapping
    fun list(@PathVariable id: String, actor: Actor) = service.list(id, actor)

    @GetMapping("/{gateId}/check")
    fun check(@PathVariable id: String, @PathVariable gateId: String, actor: Actor) = service.check(id, gateId, actor)

    @GetMapping("/{gateId}/baseline")
    fun baseline(@PathVariable id: String, @PathVariable gateId: String, actor: Actor) = service.baseline(id, gateId, actor)

    @PatchMapping("/{gateId}")
    fun patch(@PathVariable id: String, @PathVariable gateId: String, actor: Actor, expected: ExpectedVersion,
              @RequestBody input: GatePatch) = service.changeDueDate(id, gateId, actor, expected.value, input.dueDate)

    @PostMapping("/{gateId}/submit")
    fun submit(@PathVariable id: String, @PathVariable gateId: String, actor: Actor, expected: ExpectedVersion,
               @RequestBody input: GateSubmit) = service.submit(id, gateId, actor, expected.value, input.approverIds)
}
