package studio.plm.core.code

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.EntityListeners
import jakarta.persistence.Id
import jakarta.persistence.Table
import jakarta.persistence.Version
import org.springframework.data.annotation.CreatedDate
import org.springframework.data.annotation.LastModifiedDate
import org.springframework.data.jpa.domain.support.AuditingEntityListener
import studio.plm.core.common.PlmException
import java.time.Instant

/** 자연키를 쓰므로 VersionedEntity의 UUID 대신 code를 쓰고, 같은 방식으로 null 버전을 신규로 판정한다. */
@Entity
@Table(name = "core_code_group")
@EntityListeners(AuditingEntityListener::class)
class CoreCodeGroup(
    @Id @Column(length = 64, nullable = false, updatable = false)
    val code: String,
    nameKo: String,
    nameEn: String,
    description: String? = null,
    active: Boolean = true,
) {
    @Column(name = "name_ko", length = 120, nullable = false)
    var nameKo = nameKo
        protected set

    @Column(name = "name_en", length = 120, nullable = false)
    var nameEn = nameEn
        protected set

    @Column(length = 500)
    var description = description
        protected set

    @Column(name = "system_locked", nullable = false, updatable = false)
    val systemLocked: Boolean = false

    @Column(nullable = false)
    var active = active
        protected set

    @Version @Column(nullable = false)
    var version: Long? = null
        protected set

    @CreatedDate @Column(name = "created_at", nullable = false, updatable = false)
    lateinit var createdAt: Instant
        protected set

    @LastModifiedDate @Column(name = "updated_at", nullable = false)
    lateinit var updatedAt: Instant
        protected set

    fun update(nameKo: String, nameEn: String, description: String?, active: Boolean) {
        if (systemLocked && !active) throw PlmException.invalidTransition("시스템 그룹은 비활성화할 수 없습니다.")
        this.nameKo = nameKo
        this.nameEn = nameEn
        this.description = description
        this.active = active
    }
}
