package studio.plm.core.code

import org.springframework.data.jpa.repository.JpaRepository

interface CoreCodeItemRepository : JpaRepository<CoreCodeItem, String> {
    fun findAllByGroupCodeOrderBySortOrderAscCodeAsc(groupCode: String): List<CoreCodeItem>
    fun findAllByGroupCodeAndActiveTrueOrderBySortOrderAscCodeAsc(groupCode: String): List<CoreCodeItem>
    fun findAllByActiveTrueOrderBySortOrderAscCodeAsc(): List<CoreCodeItem>
}
