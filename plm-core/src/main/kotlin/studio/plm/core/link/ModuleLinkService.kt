package studio.plm.core.link

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.user.Actor

data class CreateLinkCommand(
    val source: ExternalArtifactRef,
    val relation: String,
    /** PINNED이면 revisionId 필수, LATEST이면 null이어야 한다. */
    val target: ExternalArtifactRef,
    val pinPolicy: PinPolicy,
    /** 감사 기록이 속할 범위. */
    val scope: ScopeRef,
    val actor: Actor,
)

/** 모듈 사이의 약한 참조. 해석기가 등록되지 않은 모듈은 목록에서 숨기고 새 연결도 막는다. */
@Service
class ModuleLinkService(
    private val links: CoreModuleLinkRepository,
    private val resolvers: ObjectProvider<ObjectRefResolver>,
    private val audit: AuditLogService,
) {
    @Transactional(propagation = Propagation.MANDATORY)
    fun create(command: CreateLinkCommand): ModuleLinkView {
        if (command.relation.isBlank() || command.relation.length > 32) {
            throw PlmException.invalidInput(ViolationCode.OUT_OF_RANGE, "relation", "관계는 1~32자입니다.")
        }
        validatePin(command.pinPolicy, command.target)
        requireResolved(command.source.withoutRevision(), command.actor, "source")
        val resolved = requireResolved(command.target, command.actor, "target")

        val link = links.saveAndFlush(CoreModuleLink(command.source.withoutRevision(), command.relation, command.target, command.pinPolicy))
        audit.record(command.actor.userId, command.scope, link.targetRef, "LINK_CREATED", afterState = "${link.relation}:${link.pinPolicy}")
        return link.toView(resolved)
    }

    /** 같은 유형의 출발 객체들에 달린 링크 중 현재 사용자가 볼 수 있는 것만 돌려준다. */
    @Transactional(readOnly = true)
    fun listFrom(module: String, entityType: String, sourceIds: Collection<String>, actor: Actor): List<ModuleLinkView> {
        if (sourceIds.isEmpty()) return emptyList()
        return links.findBySources(module, entityType, sourceIds.toSet()).mapNotNull { link ->
            resolveTarget(link.targetRef, actor)?.let { link.toView(it) }
        }
    }

    /** 링크 하나를 해석한다. 대상이 없거나 권한이 없으면 최신본으로 대체하지 않고 실패한다. */
    @Transactional(readOnly = true)
    fun resolve(linkId: String, actor: Actor): ModuleLinkView {
        val link = links.findById(linkId).orElseThrow { PlmException.notFound("링크를 찾을 수 없습니다.") }
        val resolver = resolverFor(link.targetModule) ?: throw PlmException.notFound("연결된 모듈을 사용할 수 없습니다.")
        return when (val result = resolver.resolve(link.targetRef, actor)) {
            is ObjectRefResolution.Resolved -> {
                if (!matches(link.targetRef, result.ref)) throw PlmException.notFound("고정한 리비전을 찾을 수 없습니다.")
                link.toView(result.ref)
            }
            ObjectRefResolution.NotFound -> throw PlmException.notFound("연결 대상을 찾을 수 없습니다.")
            ObjectRefResolution.Forbidden -> throw PlmException.forbidden("연결 대상을 볼 권한이 없습니다.")
        }
    }

    private fun validatePin(policy: PinPolicy, target: ExternalArtifactRef) {
        if (policy == PinPolicy.PINNED && target.revisionId == null) {
            throw PlmException.invalidInput(ViolationCode.PIN_REVISION_REQUIRED, "target.revisionId", "고정 연결에는 리비전이 필요합니다.")
        }
        if (policy == PinPolicy.LATEST && target.revisionId != null) {
            throw PlmException.invalidInput(ViolationCode.PIN_REVISION_NOT_ALLOWED, "target.revisionId", "최신본 연결에는 리비전을 지정하지 않습니다.")
        }
    }

    private fun requireResolved(ref: ExternalArtifactRef, actor: Actor, field: String): ExternalArtifactRef {
        val resolver = resolverFor(ref.module)
            ?: throw PlmException.invalidInput(ViolationCode.MODULE_UNAVAILABLE, "$field.module", "아직 연결할 수 없는 모듈입니다: ${ref.module}")
        return when (val result = resolver.resolve(ref, actor)) {
            is ObjectRefResolution.Resolved -> {
                if (!matches(ref, result.ref)) {
                    throw PlmException.invalidInput(ViolationCode.PIN_REVISION_MISMATCH, "$field.revisionId", "지정한 리비전이 대상 객체에 속하지 않습니다.")
                }
                result.ref
            }
            ObjectRefResolution.NotFound ->
                throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, field, "연결할 객체나 리비전을 찾을 수 없습니다.")
            ObjectRefResolution.Forbidden -> throw PlmException.forbidden("연결할 객체를 볼 권한이 없습니다.")
        }
    }

    private fun resolveTarget(ref: ExternalArtifactRef, actor: Actor): ExternalArtifactRef? {
        val result = resolverFor(ref.module)?.resolve(ref, actor) as? ObjectRefResolution.Resolved ?: return null
        return result.ref.takeIf { matches(ref, it) }
    }

    /** 해석기가 다른 객체나 다른 리비전을 돌려주면 신뢰하지 않는다. */
    private fun matches(requested: ExternalArtifactRef, resolved: ExternalArtifactRef): Boolean =
        requested.withoutRevision() == resolved.withoutRevision() &&
            (requested.revisionId == null || requested.revisionId == resolved.revisionId)

    private fun resolverFor(module: String): ObjectRefResolver? {
        val matched = resolvers.orderedStream().filter { it.module == module }.toList()
        check(matched.size <= 1) { "모듈 $module 의 ObjectRefResolver가 중복 등록됐습니다(${matched.size}개)." }
        return matched.singleOrNull()
    }

    private fun CoreModuleLink.toView(resolvedTarget: ExternalArtifactRef) =
        ModuleLinkView(id, sourceRef, resolvedTarget, relation, pinPolicy)
}
