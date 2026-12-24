package studio.plm.it.pdm.change

import com.fasterxml.jackson.databind.JsonNode
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.app.demo.DemoSeedService
import studio.plm.core.link.ObjectRefResolution
import studio.plm.it.pdm.PdmFixture
import studio.plm.it.pdm.PdmIntegrationTest
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRole
import studio.plm.pdm.shared.PdmObjectRefResolver
import java.util.UUID

/** 발행된 BOM을 대상으로 한 ECR과 ECR 참조 조회의 회귀 테스트. 역할은 데모 계정 engineer, qa, director를 쓴다. */
@PdmIntegrationTest
class EcrTargetRegressionTest : PdmFixture() {
    @Autowired lateinit var seeds: DemoSeedService
    @Autowired lateinit var resolver: PdmObjectRefResolver

    private lateinit var scope: Scope

    @BeforeEach
    fun setUp() {
        seeds.seedAll()
        scope = demoScope()
    }

    @Test
    fun `ECR-TARGET-01 발행된 BOM 개정을 대상으로 작성부터 최종 승인까지 간다`() {
        val bom = createBom("BOM-TARGET")
        val bomId = bom["id"].asText()
        val revisionId = bom["revision"]["revisionId"].asText()
        val ecrId = createEcr(scope, "ECR-BOM")

        // 발행 전 BOM 개정은 ECR 대상이 될 수 없다.
        call("PUT", "${scope.path}/ecrs/$ecrId", scope.editor, scope.version, ecrBody(bomId, revisionId)).expect(400, "INVALID_INPUT")
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
        release(bom)

        val saved = write(scope, "PUT", "/ecrs/$ecrId", ecrBody(bomId, revisionId), scope.editor)
        val item = saved["items"].single()
        assertThat(item["entityType"].asText()).isEqualTo("BOM")
        assertThat(item["entityId"].asText()).isEqualTo(bomId)
        assertThat(item["number"].asText()).isEqualTo("BOM-TARGET-ROOT")
        assertThat(item["revision"]["revisionId"].asText()).isEqualTo(revisionId)
        assertThat(item["revision"]["state"].asText()).isEqualTo("RELEASED")

        val bomBefore = get(scope, "/boms/$bomId")["item"]
        val ecnsBefore = get(scope, "/ecns")["items"]
        val submitted = write(scope, "POST", "/ecrs/$ecrId/submit", approvers(), scope.editor)
        assertThat(submitted["status"].asText()).isEqualTo("IN_REVIEW")
        val approvalId = submitted["lastApprovalId"].asText()

        approve(approvalId, QA)
        assertThat(ecr(ecrId)["status"].asText()).isEqualTo("IN_REVIEW")
        approve(approvalId, DIRECTOR)

        val approved = ecr(ecrId)
        assertThat(approved["status"].asText()).isEqualTo("APPROVED")
        assertThat(approved["items"].single()).isEqualTo(item)
        assertThat(approved["ecoId"].isNull).isTrue()
        assertThat(get(scope, "/boms/$bomId")["item"]).describedAs("ECR 승인은 BOM을 바꾸지 않는다").isEqualTo(bomBefore)
        assertThat(get(scope, "/ecns")["items"]).isEqualTo(ecnsBefore)

        val logins = listOf(ENGINEER, QA, DIRECTOR).associateBy { uid(it) }
        val audits = get(scope, "/audit")["items"].filter { it["subjectRef"]["entityId"].asText() == ecrId }
        assertThat(audits.map { "${it["action"].asText()}:${logins[it["actorId"].asText()]}" }).containsExactlyInAnyOrder(
            "PDM_ECR_CREATED:$ENGINEER",
            "PDM_ECR_PUT:$ENGINEER",
            "PDM_ECR_SUBMITTED:$ENGINEER",
            "PDM_ECR_APPROVED:$DIRECTOR",
            "APPROVAL_SUBMITTED:$ENGINEER",
            "APPROVAL_STEP_APPROVED:$QA",
            "APPROVAL_APPROVED:$DIRECTOR",
        )
    }

    @Test
    fun `ECR-TARGET-02 ECR 참조는 읽을 수 있는 범위에서만 개정 없이 풀린다`() {
        val ecrId = createEcr(scope, "ECR-REF")
        val other = demoScope()
        val otherEcrId = createEcr(other, "ECR-REF")
        val viewer = users.findActiveActor(scope.viewer)!!
        val ref = PdmRefs.ref(PdmRefs.ECR, ecrId)

        assertThat(resolver.resolve(ref, viewer)).isEqualTo(ObjectRefResolution.Resolved(ref, "ECR-REF 변경 요청"))
        assertThat(resolver.resolve(PdmRefs.ref(PdmRefs.ECR, otherEcrId), viewer))
            .describedAs("번호가 같아도 다른 범위의 ECR은 멤버에게만 보인다").isEqualTo(ObjectRefResolution.Forbidden)
        assertThat(resolver.resolve(PdmRefs.ref(PdmRefs.ECR, otherEcrId), users.findActiveActor(other.viewer)!!))
            .isInstanceOf(ObjectRefResolution.Resolved::class.java)
        assertThat(resolver.resolve(ref.copy(revisionId = UUID.randomUUID().toString()), viewer))
            .describedAs("ECR에는 개정이 없으므로 개정을 지정한 요청은 찾지 못한다").isEqualTo(ObjectRefResolution.NotFound)
        assertThat(resolver.resolve(PdmRefs.ref(PdmRefs.ECR, UUID.randomUUID().toString()), viewer)).isEqualTo(ObjectRefResolution.NotFound)
    }

    /** 새 범위에 데모 계정을 작성자와 결재자로 넣는다. */
    private fun demoScope(): Scope {
        val base = newScope()
        val scope = Scope(base.id, base.manager, ENGINEER, base.editor2, QA, DIRECTOR, base.viewer, base.outsider)
        scope.version = base.version
        mapOf(ENGINEER to PdmRole.EDITOR, QA to PdmRole.APPROVER, DIRECTOR to PdmRole.APPROVER).forEach { (login, role) ->
            write(scope, "PUT", "/members/${uid(login)}", mapOf("role" to role), scope.manager)
        }
        return scope
    }

    private fun createBom(tag: String): JsonNode {
        val root = createPart("$tag-ROOT")
        val child = createPart("$tag-CHILD")
        val rootRevision = root["revision"]["revisionId"].asText()
        val bom = write(
            scope, "POST", "/boms",
            mapOf("rootPartId" to root["id"].asText(), "rootPartRevisionId" to rootRevision, "usage" to "EBOM"),
            scope.editor, 201,
        )
        val line = mapOf(
            "sortNo" to 1,
            "childPartId" to child["id"].asText(),
            "childPartRevisionId" to child["revision"]["revisionId"].asText(),
            "quantity" to "2",
            "unit" to "EA",
        )
        val path = "/boms/${bom["id"].asText()}"
        write(scope, "PUT", path, mapOf("rootPartRevisionId" to rootRevision, "lines" to listOf(line)), scope.editor)
        release(root, child)
        return get(scope, path)["item"]
    }

    private fun createPart(number: String): JsonNode =
        write(scope, "POST", "/parts", mapOf("number" to number, "name" to "품목", "unit" to "EA"), scope.editor, 201)

    /** ECR 없이 직접 만든 ECO로 발행한다. 결재는 qa 한 명이면 된다. */
    private fun release(vararg targets: JsonNode) {
        val number = "REL-${UUID.randomUUID().toString().take(8)}"
        val ecoId = write(scope, "POST", "/ecos", mapOf("number" to number, "title" to "발행"), scope.editor, 201)["id"].asText()
        val items = targets.map { target ->
            mapOf(
                "entityType" to if (target.has("rootPartId")) "BOM" else "PART",
                "entityId" to target["id"].asText(),
                "toRevisionId" to target["revision"]["revisionId"].asText(),
            )
        }
        write(scope, "PUT", "/ecos/$ecoId", mapOf("title" to "발행", "items" to items), scope.editor)
        val body = mapOf("approverIds" to listOf(uid(QA)))
        approve(write(scope, "POST", "/ecos/$ecoId/submit", body, scope.editor)["lastApprovalId"].asText(), QA)
    }

    private fun createEcr(target: Scope, number: String): String {
        val body = mapOf("number" to number, "title" to "변경 요청", "reason" to "구성 변경 필요")
        return write(target, "POST", "/ecrs", body, target.editor, 201)["id"].asText()
    }

    private fun ecr(id: String): JsonNode = get(scope, "/ecrs/$id")["item"]

    private fun ecrBody(bomId: String, revisionId: String) = mapOf(
        "title" to "변경 요청",
        "reason" to "구성 변경 필요",
        "items" to listOf(mapOf("entityType" to "BOM", "entityId" to bomId, "revisionId" to revisionId)),
    )

    private fun approvers() = mapOf("approverIds" to listOf(uid(QA), uid(DIRECTOR)))

    /** 성공한 결정은 scopeVersion을 정확히 1 올린다. */
    private fun approve(approvalId: String, login: String) {
        val decided = call("POST", "/approvals/$approvalId/approve", login, scope.version, emptyMap<String, Any>()).expect(200)
        assertThat(decided["projectVersion"].asLong()).isEqualTo(scope.version + 1)
        scope.version++
        assertThat(get(scope)["scopeVersion"].asLong()).isEqualTo(scope.version)
    }

    private companion object {
        const val ENGINEER = "engineer"
        const val QA = "qa"
        const val DIRECTOR = "director"
    }
}
