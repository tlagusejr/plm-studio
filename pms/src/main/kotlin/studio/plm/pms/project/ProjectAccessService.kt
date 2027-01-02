package studio.plm.pms.project

import jakarta.persistence.*
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes
import org.springframework.data.domain.Limit
import org.springframework.data.domain.Page
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Propagation
import org.springframework.transaction.annotation.Transactional
import studio.plm.core.common.*
import studio.plm.core.persistence.VersionedEntity
import studio.plm.core.user.Actor
import studio.plm.core.user.UserService
import studio.plm.core.user.UserWorkRow
import studio.plm.pms.api.*
import studio.plm.pms.gate.GateRepository
import java.time.LocalDate

@Entity
@Table(name = "pms_project")
class Project(
    val code: String,
    var name: String,
    var ownerId: String,
    var startDate: LocalDate,
    var endDate: LocalDate,
) : VersionedEntity() {
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    var status = ProjectStatus.ACTIVE
    var currentSeq = 1
    var changeSeq = 0L

    /** 취소 권한을 가진 사람. 소유자와 같으면 null이다. */
    var cancelOwnerId: String? = null

    @Transient
    var lockedVersion: Long? = null

    fun scope(role: ProjectRole?) = ProjectReadScope(id, code, name, ownerId, role, status, version!!)
}

@Entity
@Table(name = "pms_project_member")
class ProjectMember(
    val projectId: String,
    val userId: String,
    @Enumerated(EnumType.STRING)
    @JdbcTypeCode(SqlTypes.VARCHAR)
    var memberRole: ProjectRole,
) : VersionedEntity()

private const val READABLE_PROJECT =
    "(:admin = true or exists (select 1 from ProjectMember m where m.projectId = p.id and m.userId = :userId))"

interface ProjectRepository : JpaRepository<Project, String> {
    fun existsByCode(code: String): Boolean
    fun findAllByOrderByCode(): List<Project>

    /** 읽을 수 있는 프로젝트의 한 쪽. 대상은 [ProjectAccessService.findReadable], 순서는 [findAllByOrderByCode]와 같다. */
    @Query(
        value = "select p from Project p where $READABLE_PROJECT order by p.code, p.id",
        countQuery = "select count(p.id) from Project p where $READABLE_PROJECT",
    )
    fun findReadablePage(userId: String, admin: Boolean, pageable: Pageable): Page<Project>

    /** 읽을 수 있는 진행 중 프로젝트의 ID. 집계와 바로가기가 쪽과 관계없이 전체를 보게 한다. */
    @Query("select p.id from Project p where $READABLE_PROJECT and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE order by p.code, p.id")
    fun findReadableActiveIds(userId: String, admin: Boolean): List<String>

    /** 진행 중인 프로젝트 가운데 [userId] 말고는 활성 PM이 없는 것. */
    @Query(
        """
        select count(p) from Project p, ProjectMember m
        where m.projectId = p.id and m.userId = :userId and m.memberRole = studio.plm.pms.api.ProjectRole.PM
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
          and not exists (
            select 1 from ProjectMember x, CoreUser u
            where x.userId = u.id and x.projectId = p.id and x.userId <> :userId
              and x.memberRole = studio.plm.pms.api.ProjectRole.PM and u.active = true
          )
        """,
    )
    fun countSolelyManaged(userId: String): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(p.id, p.id, p.name, p.code) from Project p, ProjectMember m
        where m.projectId = p.id and m.userId = :userId and m.memberRole = studio.plm.pms.api.ProjectRole.PM
          and p.status = studio.plm.pms.api.ProjectStatus.ACTIVE
          and not exists (
            select 1 from ProjectMember x, CoreUser u
            where x.userId = u.id and x.projectId = p.id and x.userId <> :userId
              and x.memberRole = studio.plm.pms.api.ProjectRole.PM and u.active = true
          )
        order by p.code
        """,
    )
    fun findSolelyManaged(userId: String, limit: Limit): List<UserWorkRow>

    fun countByOwnerIdAndStatus(ownerId: String, status: ProjectStatus): Long

    @Query(
        """
        select new studio.plm.core.user.UserWorkRow(p.id, p.id, p.name, p.code) from Project p
        where p.ownerId = :ownerId and p.status = :status
        order by p.code
        """,
    )
    fun findOwned(ownerId: String, status: ProjectStatus, limit: Limit): List<UserWorkRow>
}

interface MemberRepository : JpaRepository<ProjectMember, String> {
    fun findByProjectIdAndUserId(projectId: String, userId: String): ProjectMember?
    fun findAllByProjectId(projectId: String): List<ProjectMember>
    fun findAllByUserIdAndProjectIdIn(userId: String, projectIds: Set<String>): List<ProjectMember>
}

fun LockedProjectScope.requirePm() {
    if (role != ProjectRole.PM) throw PlmException.forbidden()
}

/**
 * 소유자는 PM만 바꾼다. 현재 소유자도 항상 PM이다.
 *
 * 누가 바꿀 수 있는지는 여기에서만 정한다. 프로젝트별 설정으로 바꾼다면 이 함수만 고친다.
 */
fun LockedProjectScope.requireOwnerChange() = requirePm()

fun LockedProjectScope.requireActive() {
    if (!status.writable) throw PlmException.invalidTransition("종료된 프로젝트입니다.")
}

@Service
@Transactional(readOnly = true)
class ProjectAccessService(
    private val em: EntityManager,
    private val projects: ProjectRepository,
    private val members: MemberRepository,
    private val gates: GateRepository,
    private val users: UserService,
) : ProjectAccess {
    fun project(id: String): Project =
        EntityIds.findCanonical(id) { em.find(Project::class.java, it) } ?: throw PlmException.notFound()

    override fun requireRead(projectId: String, actor: Actor): ProjectReadScope {
        val project = project(projectId)
        val role = members.findByProjectIdAndUserId(projectId, actor.userId)?.memberRole
        if (role == null && !actor.isAdmin) throw PlmException.forbidden()
        return project.scope(role)
    }

    override fun findReadable(projectIds: Set<String>, actor: Actor): Map<String, ProjectReadScope> {
        if (projectIds.isEmpty()) return emptyMap()
        val roles = members.findAllByUserIdAndProjectIdIn(actor.userId, projectIds).associate { it.projectId to it.memberRole }
        return projects.findAllById(if (actor.isAdmin) projectIds else roles.keys).associate { it.id to it.scope(roles[it.id]) }
    }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun lockForWrite(projectId: String, actor: Actor, expectedVersion: Long) =
        lockForWrite(projectId, actor, expectedVersion) {}

    @Transactional(propagation = Propagation.MANDATORY)
    override fun lockForWriteAuthorized(
        projectId: String,
        actor: Actor,
        expectedVersion: Long,
        authorize: (LockedProjectScope) -> Unit,
    ): LockedProjectScope = lockForWrite(projectId, actor, expectedVersion, authorize)

    @Transactional(propagation = Propagation.MANDATORY)
    fun lockForWrite(projectId: String, actor: Actor, expectedVersion: Long, authorize: (LockedProjectScope) -> Unit): LockedProjectScope {
        if (!EntityIds.isCanonical(projectId)) throw PlmException.notFound()
        val p = em.find(Project::class.java, projectId, LockModeType.PESSIMISTIC_WRITE,
            mapOf("jakarta.persistence.lock.timeout" to 5000)) ?: throw PlmException.notFound()
        val role = members.findByProjectIdAndUserId(projectId, actor.userId)?.memberRole ?: throw PlmException.forbidden()
        val gate = if (p.status.writable) gates.findByProjectIdAndSeq(p.id, p.currentSeq) else null
        val scope = LockedProjectScope(p.id, p.ownerId, role, p.status, gate?.id, p.version!!, p.startDate, p.endDate)
        authorize(scope)
        if (scope.version != expectedVersion) throw PlmException.staleVersion()
        p.lockedVersion = scope.version
        return scope
    }

    @Transactional(propagation = Propagation.MANDATORY)
    override fun finishWrite(projectId: String): Long {
        val p = project(projectId)
        val before = checkNotNull(p.lockedVersion)
        // The approval engine can already have flushed a gate-induced root transition.
        em.flush()
        if (p.version == before) {
            p.changeSeq++
            em.flush()
        }
        p.lockedVersion = null
        return checkNotNull(p.version).also { check(it == before + 1) }
    }

    override fun requireMember(projectId: String, userId: String): ProjectMemberView {
        val member = EntityIds.findCanonical(userId) { members.findByProjectIdAndUserId(projectId, it) }
        if (member == null || userId !in users.findActiveIds(listOf(userId))) {
            throw PlmException.invalidInput(ViolationCode.REFERENCE_NOT_FOUND, "userId", "활성 멤버가 아닙니다.")
        }
        return ProjectMemberView(userId, users.findViews(listOf(userId)).getValue(userId).displayName, member.memberRole)
    }
}
