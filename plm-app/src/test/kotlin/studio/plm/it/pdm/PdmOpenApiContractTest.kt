package studio.plm.it.pdm

import com.fasterxml.jackson.databind.node.ObjectNode
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import studio.plm.core.audit.AuditView
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.revision.LifecycleState
import studio.plm.core.revision.RevisionChange
import studio.plm.it.common.ApiAccessContract
import studio.plm.pdm.api.*
import java.io.File
import kotlin.reflect.KClass
import kotlin.reflect.full.primaryConstructor

/** docs/pdm/openapi.yaml과 pdm.api DTO·enum이 어긋나면 실패한다. */
@Suppress("UNCHECKED_CAST")
class PdmOpenApiContractTest {
    private val mapper = jacksonObjectMapper()
    private val spec: Map<String, Any?> = File(System.getProperty("plm.repo.root"), "docs/pdm/openapi.yaml").reader(Charsets.UTF_8).use {
        Yaml(LoaderOptions().apply { isAllowDuplicateKeys = false }).load(it)
    }
    private val schemas = (spec["components"] as Map<String, Any?>)["schemas"] as Map<String, Map<String, Any?>>
    private val operations = (spec["paths"] as Map<String, Map<String, Any?>>).flatMap { (path, item) ->
        item.filterKeys { it in setOf("get", "post", "put", "patch", "delete") }.map { (method, body) -> Triple(method, path, body as Map<String, Any?>) }
    }

    @Test
    fun `설계의 모든 경로와 메서드를 담는다`() {
        val s = "/pdm/scopes/{scopeId}"
        assertThat(operations.map { "${it.first} ${it.second.replace(s, "S")}" }).containsExactlyInAnyOrder(
            "get /pdm/scopes", "post /pdm/scopes", "get S", "get S/members", "put S/members/{userId}", "delete S/members/{userId}", "get S/audit",
            "put S/owners/{entityType}/{entityId}", "put S/owner-change-rule",
            "get S/parts", "post S/parts", "get S/parts/{partId}", "put S/parts/{partId}", "get S/parts/{partId}/revisions",
            "post S/parts/{partId}/revisions", "get S/parts/{partId}/where-used",
            "get S/boms", "post S/boms", "post S/boms/mbom", "get S/boms/{bomId}", "put S/boms/{bomId}", "get S/boms/{bomId}/revisions",
            "put S/boms/{bomId}/mbom",
            "post S/boms/{bomId}/revisions", "get S/boms/{bomId}/tree", "get S/boms/{bomId}/diff", "get S/boms/{bomId}/export",
            "get S/boms/{bomId}/source-diff", "post S/boms/{bomId}/source-revisions", "post S/boms/{bomId}/draft-source-corrections",
            "post S/boms/{bomId}/cad-comparison",
            "get S/documents", "post S/documents", "get S/documents/{documentId}", "put S/documents/{documentId}",
            "post S/documents/{documentId}/checkout", "post S/documents/{documentId}/checkin", "post S/documents/{documentId}/cancel-checkout",
            "post S/documents/{documentId}/recover-checkout",
            "get S/documents/{documentId}/revisions", "post S/documents/{documentId}/revisions",
            "get S/documents/{documentId}/revisions/{revisionId}/content",
            "get S/ecos", "post S/ecos", "get S/ecos/{ecoId}", "put S/ecos/{ecoId}", "post S/ecos/{ecoId}/submit", "post S/ecos/{ecoId}/cancel", "get S/ecos/{ecoId}/impact",
            "get S/ecos/{ecoId}/approvals/{approvalId}/impact",
            "get S/ecns", "get S/ecns/{ecnId}", "get S/ecns/{ecnId}/source-history",
            "get S/ecrs", "post S/ecrs", "get S/ecrs/{ecrId}", "put S/ecrs/{ecrId}", "post S/ecrs/{ecrId}/submit", "post S/ecrs/{ecrId}/eco",
            "get S/parts/{partId}/revisions/{revisionId}/attachments", "post S/parts/{partId}/revisions/{revisionId}/attachments",
            "delete S/parts/{partId}/revisions/{revisionId}/attachments/{attachmentId}",
            "get S/parts/{partId}/revisions/{revisionId}/attachments/{attachmentId}/content",
        )
    }

    @Test
    fun `기존 범위의 모든 쓰기는 If-Match와 공통 오류를 갖는다`() {
        operations.forEach { (method, path, body) ->
            val refs = (body["parameters"] as? List<Map<String, Any?>>).orEmpty().mapNotNull { it["\$ref"] }
            val write = method != "get" && path != "/pdm/scopes"
            assertThat("#/components/parameters/IfMatch" in refs).describedAs("$method $path").isEqualTo(write)
            val statuses = (body["responses"] as Map<String, Any?>).keys
            assertThat(statuses).describedAs("$method $path").contains("401")
            if (write) assertThat(statuses).describedAs("$method $path").contains("400", "403", "404", "409")
        }
    }

    @Test
    fun `인증 방식과 조회의 잠금 충돌은 실제 접근 규칙을 따른다`() {
        val doc = mapper.valueToTree<ObjectNode>(spec)
        ApiAccessContract.verifyProtected(doc)
        doc["paths"].properties().filter { (_, item) -> item.has("get") }.forEach { (path, _) ->
            val copy = doc.deepCopy()
            (copy["paths"][path]["get"]["responses"] as ObjectNode).remove("409")
            assertThat(assertThrows<AssertionError> { ApiAccessContract.verifyProtected(copy) }).hasMessageContaining("get $path")
        }
        val write = doc.deepCopy()
        (write["paths"]["/pdm/scopes"]["post"] as ObjectNode).remove("security")
        assertThat(assertThrows<AssertionError> { ApiAccessContract.verifyProtected(write) }).hasMessageContaining("post /pdm/scopes")
    }

    @Test
    fun `모든 참조가 존재한다`() {
        val refs = mutableSetOf<String>()
        fun walk(node: Any?) {
            when (node) {
                is Map<*, *> -> node.forEach { (k, v) -> if (k == "\$ref") refs += v as String else walk(v) }
                is List<*> -> node.forEach(::walk)
            }
        }
        walk(spec)
        assertThat(refs).isNotEmpty()
        refs.forEach { ref ->
            assertThat(ref.removePrefix("#/").split("/").fold(spec as Any?) { n, k -> (n as? Map<String, Any?>)?.get(k) }).describedAs(ref).isNotNull()
        }
    }

    @Test
    fun `enum이 코드와 정확히 같다`() {
        mapOf(
            "ErrorCode" to ErrorCode.entries, "ViolationCode" to ViolationCode.entries, "PdmRole" to PdmRole.entries, "BomUsage" to BomUsage.entries,
            "EcoStatus" to EcoStatus.entries, "BomDiffKind" to BomDiffKind.entries, "LifecycleState" to LifecycleState.entries,
            "RevisionChange" to RevisionChange.entries, "EcrStatus" to EcrStatus.entries,
            "PdmOwnerChangeRule" to PdmOwnerChangeRule.entries, "EcoImpactStatus" to EcoImpactStatus.entries,
            "MbomQuantityState" to MbomQuantityState.entries,
            "MbomSourceDiffStatus" to MbomSourceDiffStatus.entries,
            "CadComparisonStatus" to CadComparisonStatus.entries,
        ).forEach { (name, entries) -> assertThat(schemas.getValue(name)["enum"]).describedAs(name).isEqualTo(entries.map { it.name }) }
    }

    @Test
    fun `DTO 필드와 필수 여부, null 허용이 스키마와 같다`() {
        val dtos: List<KClass<*>> = listOf(
            PdmScopeList::class, PdmScopeView::class, PdmScopeCreate::class, PdmMemberView::class, PdmMemberPut::class, PdmDeletedResult::class,
            PdmOwnerChangeRulePut::class, PdmScopePolicies::class, DocumentCheckoutRecovery::class,
            EcoCancellationView::class, EcoCancel::class, EcrCancelledEco::class,
            PdmRevisionView::class, PdmRevisionCreate::class, PartView::class, PartCreate::class, PartPut::class,
            BomSummary::class, BomLineView::class, BomDetail::class, BomCreate::class, BomLineInput::class, BomPut::class, BomRevisionCreate::class,
            MbomCreate::class, MbomSourceView::class, MbomLineMapping::class, MbomQuantityComparison::class,
            MbomPut::class, MbomLineInput::class, MbomMappingInput::class, MbomCreatedLine::class, MbomSaveResult::class,
            MbomSourceDiff::class, MbomSourceDiffEntry::class, MbomSourceRevisionCreate::class, MbomDraftSourceCorrection::class,
            CadComparisonRowInput::class, CadComparisonRequest::class, CadComparisonCadRow::class, CadComparisonEbomLine::class,
            CadComparisonGroup::class, CadComparison::class,
            BomTreeNode::class, BomTree::class, WhereUsedStep::class, WhereUsedPath::class, BomDiffEntry::class, BomDiff::class,
            DocumentFileView::class, DocumentCheckoutView::class, DocumentView::class, DocumentCreate::class, DocumentPut::class, DocumentVersionView::class,
            EcoItemInput::class, EcoRevisionRef::class, EcoItemView::class, EcoView::class, EcoCreate::class, EcoPut::class, EcoSubmit::class, EcnView::class,
            EcnSourceHistory::class, EcnSourceSide::class,
            EcoImpact::class, EcoImpactItem::class, EcoImpactEvidence::class,
            PartAttachmentLink::class, PartAttachmentView::class,
            EcrItemInput::class, EcrItemView::class, EcrView::class, EcrCreate::class, EcrPut::class, EcrSubmit::class, EcrEcoCreate::class,
        )
        (dtos.map { it.simpleName!! to it } + listOf("Audit" to AuditView::class, "ArtifactRef" to ExternalArtifactRef::class)).forEach { (name, type) ->
            val parameters = type.primaryConstructor!!.parameters
            val schema = schemas.getValue(name)
            val properties = schema["properties"] as Map<String, Map<String, Any?>>
            assertThat(properties.keys).describedAs(name).containsExactlyInAnyOrderElementsOf(parameters.map { it.name })
            if (name != "ArtifactRef") {
                assertThat((schema["required"] as? List<String>).orEmpty()).describedAs("$name required")
                    .containsExactlyInAnyOrderElementsOf(parameters.filterNot { it.isOptional }.map { it.name })
            }
            parameters.forEach { assertThat(properties.getValue(it.name!!)["nullable"] == true).describedAs("$name.${it.name}").isEqualTo(it.type.isMarkedNullable) }
        }
        assertThat(schemas.getValue("DocumentFileView")["properties"] as Map<String, Any?>).doesNotContainKey("storageKey")
    }
}
