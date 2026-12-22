package studio.plm.core.persistence

import jakarta.persistence.MappedSuperclass
import jakarta.persistence.PostLoad
import jakarta.persistence.PostPersist
import jakarta.persistence.PreRemove
import jakarta.persistence.PreUpdate
import jakarta.persistence.Transient
import org.hibernate.proxy.HibernateProxy
import org.springframework.data.domain.Persistable
import java.io.Serializable

/**
 * version 열이 없는 불변 엔티티의 기반(core_audit_log, core_baseline, core_baseline_item).
 *
 * 신규 플래그로 `isNew()`를 직접 답해 `save` 때 SELECT 없이 INSERT만 나가게 한다.
 * 복합 PK 엔티티는 [ID]에 키 타입을 지정한다. 저장된 뒤의 수정·삭제는 거부한다.
 */
@MappedSuperclass
abstract class ImmutableEntity<ID : Serializable> : Persistable<ID> {
    @Transient
    private var newEntity: Boolean = true

    @Transient
    override fun isNew(): Boolean = newEntity

    @PostPersist
    @PostLoad
    protected fun markPersisted() {
        newEntity = false
    }

    @PreUpdate
    @PreRemove
    protected fun rejectMutation() {
        throw IllegalStateException("불변 엔티티는 변경하거나 삭제할 수 없습니다: ${entityClass(this).simpleName}")
    }

    override fun equals(other: Any?): Boolean =
        this === other || (other is ImmutableEntity<*> && entityClass(this) == entityClass(other) && id == other.id)

    override fun hashCode(): Int = id.hashCode()

    override fun toString(): String = "${entityClass(this).simpleName}(id=$id)"
}

/** 지연 프록시를 초기화하지 않고 얻는 실제 엔티티 클래스. */
internal fun entityClass(entity: Any): Class<*> =
    if (entity is HibernateProxy) entity.hibernateLazyInitializer.persistentClass else entity.javaClass
