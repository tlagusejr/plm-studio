package studio.plm.core.code

import org.springframework.data.jpa.repository.JpaRepository

interface CoreCodeGroupRepository : JpaRepository<CoreCodeGroup, String> {
    fun findAllByOrderByCode(): List<CoreCodeGroup>
    fun findAllByActiveTrue(): List<CoreCodeGroup>
}
