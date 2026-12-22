package studio.plm.core.persistence

import jakarta.persistence.Column
import jakarta.persistence.EntityListeners
import jakarta.persistence.Id
import jakarta.persistence.MappedSuperclass
import jakarta.persistence.Version
import org.springframework.data.annotation.CreatedDate
import org.springframework.data.annotation.LastModifiedDate
import org.springframework.data.jpa.domain.support.AuditingEntityListener
import java.time.Instant
import java.util.UUID

/**
 * 가변 UUID 엔티티의 기반.
 *
 * `version`은 null로 시작한다. ID를 앱이 발급하므로 Spring Data는 null 버전으로 신규 여부를 판단해
 * 추가 SELECT 없이 persist한다. 0으로 초기화하면 merge 경로로 빠지므로 바꾸지 않는다.
 */
@MappedSuperclass
@EntityListeners(AuditingEntityListener::class)
abstract class VersionedEntity(
    @Id
    @Column(name = "id", length = 36, nullable = false, updatable = false)
    val id: String = UUID.randomUUID().toString(),
) {
    @Version
    @Column(name = "version", nullable = false)
    var version: Long? = null
        protected set

    @CreatedDate
    @Column(name = "created_at", nullable = false, updatable = false)
    lateinit var createdAt: Instant
        protected set

    @LastModifiedDate
    @Column(name = "updated_at", nullable = false)
    lateinit var updatedAt: Instant
        protected set

    override fun equals(other: Any?): Boolean =
        this === other || (other is VersionedEntity && entityClass(this) == entityClass(other) && id == other.id)

    override fun hashCode(): Int = id.hashCode()

    override fun toString(): String = "${entityClass(this).simpleName}(id=$id)"
}
