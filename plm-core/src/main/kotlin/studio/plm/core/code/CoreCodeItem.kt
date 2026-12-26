package studio.plm.core.code

import jakarta.persistence.Column
import jakarta.persistence.Entity
import jakarta.persistence.Table
import studio.plm.core.persistence.VersionedEntity

@Entity
@Table(name = "core_code_item")
class CoreCodeItem(
    @Column(name = "group_code", length = 64, nullable = false, updatable = false)
    val groupCode: String,
    code: String,
    nameKo: String,
    nameEn: String,
    sortOrder: Int,
    extraJson: String? = null,
    active: Boolean = true,
) : VersionedEntity() {
    @Column(length = 64, nullable = false)
    var code = code
        protected set

    @Column(name = "name_ko", length = 120, nullable = false)
    var nameKo = nameKo
        protected set

    @Column(name = "name_en", length = 120, nullable = false)
    var nameEn = nameEn
        protected set

    @Column(name = "sort_order", nullable = false)
    var sortOrder = sortOrder
        protected set

    @Column(name = "extra_json", length = 2000)
    var extraJson = extraJson
        protected set

    @Column(nullable = false)
    var active = active
        protected set

    fun update(code: String, nameKo: String, nameEn: String, sortOrder: Int, extraJson: String?, active: Boolean) {
        this.code = code
        this.nameKo = nameKo
        this.nameEn = nameEn
        this.sortOrder = sortOrder
        this.extraJson = extraJson
        this.active = active
    }
}
