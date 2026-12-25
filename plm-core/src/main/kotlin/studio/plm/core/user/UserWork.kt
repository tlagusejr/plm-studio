package studio.plm.core.user

import org.springframework.beans.factory.ObjectProvider
import org.springframework.data.domain.Limit
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef

/** 사용자를 비활성화하기 전에 보여 줄 남은 일의 종류. 응답은 이 순서다. */
enum class UserWorkKind { SOLE_MANAGER, DECISION, SUBMISSION, CHECKOUT, OWNERSHIP, ASSIGNMENT }

data class UserWorkItem(
    val subjectRef: ExternalArtifactRef,
    val scopeRef: ScopeRef,
    val title: String,
    /** 프로젝트 코드나 PDM 범위 코드. 결재는 null이다. */
    val context: String?,
)

data class UserWorkGroup(
    val kind: UserWorkKind,
    val module: String,
    val entityType: String,
    /** DB에서 센 전체 건수. */
    val total: Long,
    /** 앞에서부터 최대 [UserWorkSource.SAMPLE_SIZE]건. */
    val samples: List<UserWorkItem>,
)

data class UserWork(val userId: String, val groups: List<UserWorkGroup>)

/**
 * 모듈마다 남은 일을 세는 포트. 각 모듈이 빈으로 등록하고 [UserWorkService]가 모은다.
 *
 * 읽기 전용 트랜잭션 안에서 부른다. 권한은 호출자가 확인했다. 목록을 메모리에 올려 세지 않는다.
 */
interface UserWorkSource {
    /** 0건인 묶음은 넣지 않아도 된다. */
    fun find(userId: String): List<UserWorkGroup>

    companion object {
        const val SAMPLE_SIZE = 5
        val SAMPLES: Limit = Limit.of(SAMPLE_SIZE)
    }
}

/** 예시 조회 한 줄. */
data class UserWorkRow(val id: String, val scopeId: String, val title: String, val context: String)

/** [module] 안의 객체로 묶음을 만든다. 건수가 0이면 예시를 조회하지 않는다. */
fun userWorkGroup(
    kind: UserWorkKind,
    module: String,
    entityType: String,
    total: Long,
    samples: (Limit) -> List<UserWorkRow>,
) = UserWorkGroup(
    kind,
    module,
    entityType,
    total,
    if (total == 0L) {
        emptyList()
    } else {
        samples(UserWorkSource.SAMPLES).map {
            UserWorkItem(ExternalArtifactRef(module, entityType, it.id), ScopeRef(module, it.scopeId), it.title, it.context)
        }
    },
)

/** 모든 모듈의 남은 일을 한 시점의 값으로 모은다. 하나라도 실패하면 빠뜨리지 않고 전체를 실패시킨다. */
@Service
class UserWorkService(private val users: CoreUserRepository, private val sources: ObjectProvider<UserWorkSource>) {

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    fun find(actor: Actor, userId: String): UserWork {
        actor.requireAdmin()
        if (!EntityIds.isCanonical(userId) || !users.existsById(userId)) throw PlmException.notFound(USER_NOT_FOUND)
        val groups = sources.orderedStream().toList().flatMap { it.find(userId) }.filter { it.total > 0 }
        return UserWork(userId, groups.sortedWith(compareBy({ it.kind }, { it.module }, { it.entityType })))
    }
}
