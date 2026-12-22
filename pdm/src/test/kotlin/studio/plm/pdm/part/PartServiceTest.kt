package studio.plm.pdm.part

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Import
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.revision.RevisionChange
import studio.plm.pdm.PdmJpaTest
import studio.plm.pdm.PdmTestData
import studio.plm.pdm.TestScope
import studio.plm.pdm.api.PartCreate
import studio.plm.pdm.api.PartPut
import studio.plm.pdm.api.PartView
import studio.plm.pdm.api.PdmRefs
import studio.plm.pdm.api.PdmRevisionCreate
import studio.plm.pdm.api.ReleaseItem
import java.util.UUID

/** 품목 서비스·릴리스 대상·참조 해석을 실제 H2와 core 리비전으로 확인한다. 상대 도메인은 없다. */
@PdmJpaTest
@Import(PartService::class, PartReleaseTarget::class, PartReferenceReader::class)
class PartServiceTest(
    @Autowired private val data: PdmTestData,
    @Autowired private val parts: PartService,
    @Autowired private val target: PartReleaseTarget,
    @Autowired private val reader: PartReferenceReader,
) {
    private lateinit var scope: TestScope

    @BeforeEach
    fun setUp() {
        scope = data.scope()
    }

    @Test
    fun `PART-03 최신 IN_WORK에서만 새 반복, 최신 RELEASED에서만 새 개정을 만들고 속성을 복사한다`() {
        val part = create("P-100", "처음 이름")
        assertThat(part.revision.revisionLabel).isEqualTo("A")
        assertThat(part.revision.iteration).isEqualTo(1)

        val iteration = parts.createRevision(scope.id, part.id, scope.editor, scope.version, PdmRevisionCreate(RevisionChange.NEW_ITERATION, "반복"))
        scope.version = iteration.scopeVersion
        assertThat(iteration.result.revision.revisionLabel).isEqualTo("A")
        assertThat(iteration.result.revision.iteration).isEqualTo(2)
        assertThat(iteration.result.name).isEqualTo("처음 이름")
        assertThat(iteration.result.unit).isEqualTo("EA")

        val updated = parts.put(scope.id, part.id, scope.editor, scope.version, PartPut("새 이름", "새 설명", "KG"))
        scope.version = updated.scopeVersion
        val old = parts.get(scope.id, part.id, part.revision.revisionId, scope.viewer).item
        assertThat(old.name).isEqualTo("처음 이름")
        assertThat(old.revision.revisionId).isEqualTo(part.revision.revisionId)

        assertCode(ErrorCode.INVALID_TRANSITION) {
            parts.createRevision(scope.id, part.id, scope.editor, scope.version, PdmRevisionCreate(RevisionChange.NEW_REVISION))
        }
        data.release(scope, updated.result.revision.revisionId)
        assertCode(ErrorCode.INVALID_TRANSITION) {
            parts.put(scope.id, part.id, scope.editor, scope.version, PartPut("막힌 수정", null, "EA"))
        }
        assertCode(ErrorCode.INVALID_TRANSITION) {
            parts.createRevision(scope.id, part.id, scope.editor, scope.version, PdmRevisionCreate(RevisionChange.NEW_ITERATION))
        }
        val revision = parts.createRevision(
            scope.id,
            part.id,
            scope.editor,
            scope.version,
            PdmRevisionCreate(RevisionChange.NEW_REVISION, "정식 개정"),
        )
        scope.version = revision.scopeVersion
        assertThat(revision.result.revision.revisionLabel).isEqualTo("B")
        assertThat(revision.result.revision.iteration).isEqualTo(1)
        assertThat(revision.result.name).isEqualTo("새 이름")
        assertThat(revision.result.unit).isEqualTo("KG")
        assertThat(revision.result.description).isEqualTo("새 설명")
    }

    @Test
    fun `PART-04 없는 고정 개정은 404이며 최신본으로 대체하지 않는다`() {
        val first = create("P-200")
        val second = create("P-201")
        assertCode(ErrorCode.NOT_FOUND) { parts.get(scope.id, first.id, UUID.randomUUID().toString(), scope.viewer) }
        assertCode(ErrorCode.NOT_FOUND) { parts.get(scope.id, first.id, second.revision.revisionId, scope.viewer) }
        assertThat(reader.find(first.id, UUID.randomUUID().toString())).isNull()
        assertThat(reader.find(first.id, second.revision.revisionId)).isNull()
        val latest = reader.find(first.id, null)
        assertThat(latest?.scopeId).isEqualTo(scope.id)
        assertThat(latest?.revisionId).isEqualTo(first.revision.revisionId)
    }

    @Test
    fun `같은 품번은 범위 안에서 정규화해 중복을 막고 다른 범위는 독립이다`() {
        val created = create(" p-300 ", "정규화")
        assertThat(created.number).isEqualTo("P-300")
        assertCode(ErrorCode.DUPLICATE) {
            parts.create(scope.id, scope.editor, scope.version, PartCreate("P-300", "중복", null, "EA"))
        }
        val other = data.scope()
        val otherPart = parts.create(other.id, other.editor, other.version, PartCreate("P-300", "다른 범위", null, "EA"))
        assertThat(otherPart.result.number).isEqualTo("P-300")
    }

    @Test
    fun `릴리스 대상은 자기 범위 마스터만 잠그고 설명과 검증을 제공한다`() {
        val part = create("P-400")
        val other = data.scope()
        val otherPart = parts.create(other.id, other.editor, other.version, PartCreate("P-400", "다른 범위", null, "EA")).result
        data.inTx { target.lockAll(scope.id, listOf(part.id)) }
        assertCode(ErrorCode.NOT_FOUND) { data.inTx { target.lockAll(scope.id, listOf(otherPart.id)) } }
        val described = target.describe(scope.id, setOf(part.revision.revisionId, otherPart.revision.revisionId))
        assertThat(described.keys).containsExactly(part.revision.revisionId)
        val info = described.getValue(part.revision.revisionId)
        assertThat(info.entityId).isEqualTo(part.id)
        assertThat(info.number).isEqualTo("P-400")
        assertThat(info.name).isEqualTo("품목 P-400")
        assertThat(info.state.name).isEqualTo("IN_WORK")
        assertThat(target.validate(scope.id, listOf(ReleaseItem(PdmRefs.PART, part.id, null, part.revision.revisionId)), emptySet())).isEmpty()
    }

    private fun create(number: String, name: String = "품목 $number"): PartView {
        val response = parts.create(scope.id, scope.editor, scope.version, PartCreate(number, name, "설명", "EA"))
        scope.version = response.scopeVersion
        return response.result
    }

    private fun assertCode(code: ErrorCode, block: () -> Unit) {
        assertThatThrownBy { block() }.isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(code) }
    }
}
