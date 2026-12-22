package studio.plm.pdm.shared

import org.springframework.beans.factory.ObjectProvider
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.link.ObjectRefResolution
import studio.plm.core.link.ObjectRefResolver
import studio.plm.core.user.Actor
import studio.plm.pdm.api.PdmAccess
import studio.plm.pdm.api.PdmReferenceReader

/** 모듈당 하나인 core SPI의 PDM 라우터. 유형별 [PdmReferenceReader]를 고르고 범위 접근 권한을 확인한다. */
@Component
class PdmObjectRefResolver(
    private val access: PdmAccess,
    private val readers: ObjectProvider<PdmReferenceReader>,
) : ObjectRefResolver {
    override val module: String = ModuleCodes.PDM

    @Transactional(readOnly = true)
    override fun resolve(ref: ExternalArtifactRef, actor: Actor): ObjectRefResolution {
        val reader = readers.singleFor(ref.entityType, "PdmReferenceReader") { it.entityType } ?: return ObjectRefResolution.NotFound
        val found = reader.find(ref.entityId, ref.revisionId) ?: return ObjectRefResolution.NotFound
        if (access.findReadable(setOf(found.scopeId), actor).isEmpty()) return ObjectRefResolution.Forbidden
        // 고정 개정과 다른 값을 돌려준 구현은 신뢰하지 않는다. 최신본으로 대체하지 않는다.
        if (ref.revisionId != null && found.revisionId != ref.revisionId) return ObjectRefResolution.NotFound
        return ObjectRefResolution.Resolved(ref.copy(revisionId = found.revisionId), found.displayName)
    }
}
