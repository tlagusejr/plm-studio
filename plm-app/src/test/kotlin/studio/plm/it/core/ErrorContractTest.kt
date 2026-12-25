package studio.plm.it.core

import org.assertj.core.api.Assertions.assertThat
import org.hamcrest.Matchers.containsString
import org.hamcrest.Matchers.not
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.extension.ExtendWith
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.TestComponent
import org.springframework.boot.test.system.CapturedOutput
import org.springframework.boot.test.system.OutputCaptureExtension
import org.springframework.context.annotation.Import
import org.springframework.dao.CannotAcquireLockException
import org.springframework.dao.DataAccessResourceFailureException
import org.springframework.http.MediaType
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.orm.ObjectOptimisticLockingFailureException
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionSystemException
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RestController
import studio.plm.core.common.PlmException
import studio.plm.core.common.Violation
import studio.plm.core.common.ViolationCode
import studio.plm.core.testkit.UserDeactivator
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.UserService
import java.time.LocalDate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

@CoreIntegrationTest
@ExtendWith(OutputCaptureExtension::class)
@TestPropertySource(properties = ["plm.demo-mode.enabled=true", "plm.demo-mode.seed=true"])
@Import(ErrorContractTest.ProbeController::class)
class ErrorContractTest(
    @Autowired private val mvc: MockMvc,
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val users: UserService,
    @Autowired transactionManager: PlatformTransactionManager,
) {
    data class Input(val name: String, val date: LocalDate)

    @TestComponent
    @RestController
    class ProbeController(
        private val deactivator: UserDeactivator,
        private val repository: CoreUserRepository,
        private val jdbc: JdbcClient,
        transactionManager: PlatformTransactionManager,
    ) {
        private val tx = TransactionTemplate(transactionManager)

        @GetMapping("/api/v1/it/raise/{kind}")
        fun raise(@PathVariable kind: String): Nothing = throw when (kind) {
            "stale-wrapped" -> TransactionSystemException("commit", ObjectOptimisticLockingFailureException("X", "1"))
            "optimistic" -> ObjectOptimisticLockingFailureException("X", "1")
            "pessimistic" -> jakarta.persistence.PessimisticLockException("lock")
            "acquire" -> CannotAcquireLockException("lock")
            "mysql-timeout" -> RuntimeException(java.sql.SQLException("Lock wait timeout exceeded", "HY000", 1205))
            "mysql-deadlock" -> RuntimeException(java.sql.SQLException("Deadlock found", "40001", 1213))
            "db-down" -> DataAccessResourceFailureException("select secret_column from hidden_table")
            "blocked" -> PlmException.gateBlocked(listOf(Violation(ViolationCode.BLOCKING_TICKET_OPEN, "차단", entityId = "t-1")))
            else -> IllegalStateException("내부 비밀 메시지")
        }

        @PostMapping("/api/v1/it/input")
        fun input(@RequestBody input: Input) = input

        /** 조회와 커밋 사이에 다른 커넥션이 같은 행을 바꿔 커밋 시점 낙관 락 실패를 만든다. */
        @PostMapping("/api/v1/it/stale-commit/{id}")
        fun staleCommit(@PathVariable id: String) = tx.executeWithoutResult {
            val user = repository.findById(id).get()
            thread { jdbc.sql("update core_user set version = version + 1 where id = ?").param(id).update() }.join()
            user.deactivate()
        }

        @PostMapping("/api/v1/it/deactivate/{id}")
        fun deactivate(@PathVariable id: String) = deactivator.deactivate(id)

        @PostMapping("/api/v1/it/duplicate-login")
        fun duplicateLogin(): Unit = tx.executeWithoutResult {
            jdbc.sql(
                "insert into core_user (id, login, display_name, system_role, active, version, created_at, updated_at) " +
                    "values ('dup-1', 'pm', 'x', 'USER', true, 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00')",
            ).update()
        }
    }

    private val tx = TransactionTemplate(transactionManager)

    @Test
    fun `낙관 락 예외는 래핑돼도 409 STALE_VERSION이다`() {
        listOf("optimistic", "stale-wrapped").forEach { assertRaised(it, 409, "STALE_VERSION") }
        val id = users.create("stale-target", "낙관").id
        mvc.post("/api/v1/it/stale-commit/$id") { header("X-Demo-User", "pm") }.andExpect {
            status { isConflict() }
            jsonPath("$.code") { value("STALE_VERSION") }
        }
        assertThat(users.findActiveActor("stale-target")).isNotNull()
    }

    @Test
    fun `비관 락·대기 초과·데드락은 409 LOCK_CONFLICT다`() {
        listOf("pessimistic", "acquire", "mysql-timeout", "mysql-deadlock").forEach { assertRaised(it, 409, "LOCK_CONFLICT") }
    }

    @Test
    fun `실제 행 잠금 대기 초과도 409 LOCK_CONFLICT이고 변경은 롤백된다`() {
        val id = users.create("lock-target", "비관").id
        val locked = CountDownLatch(1)
        val release = CountDownLatch(1)
        val holder = thread {
            tx.executeWithoutResult {
                jdbc.sql("select id from core_user where id = ? for update").param(id).query(String::class.java).single()
                locked.countDown()
                release.await(20, TimeUnit.SECONDS)
            }
        }
        try {
            assertThat(locked.await(5, TimeUnit.SECONDS)).isTrue()
            mvc.post("/api/v1/it/deactivate/$id") { header("X-Demo-User", "pm") }.andExpect {
                status { isConflict() }
                jsonPath("$.code") { value("LOCK_CONFLICT") }
            }
        } finally {
            release.countDown()
            holder.join(5_000)
        }
        assertThat(users.findActiveActor("lock-target")).isNotNull()
    }

    @Test
    fun `유일성 충돌은 409 DUPLICATE다`() {
        mvc.post("/api/v1/it/duplicate-login") { header("X-Demo-User", "pm") }.andExpect {
            status { isConflict() }
            jsonPath("$.code") { value("DUPLICATE") }
        }
    }

    @Test
    fun `일반 장애는 500이며 원인을 숨기고 traceId를 로그와 연결한다`(output: CapturedOutput) {
        listOf("db-down", "unknown").forEach { kind ->
            val response = mvc.get("/api/v1/it/raise/$kind") { header("X-Demo-User", "pm") }.andExpect {
                status { isInternalServerError() }
                jsonPath("$.code") { value("INTERNAL_ERROR") }
                content { string(not(containsString("secret_column"))) }
                content { string(not(containsString("비밀"))) }
            }.andReturn().response
            assertThat(response.contentAsString).contains(response.getHeader("X-Trace-Id"))
            assertThat(output.out).contains(response.getHeader("X-Trace-Id"))
        }
    }

    @Test
    fun `업무 위반은 code와 violations를 그대로 전달한다`() {
        mvc.get("/api/v1/it/raise/blocked") { header("X-Demo-User", "pm") }.andExpect {
            status { isConflict() }
            jsonPath("$.code") { value("GATE_BLOCKED") }
            jsonPath("$.violations[0].code") { value("BLOCKING_TICKET_OPEN") }
            jsonPath("$.violations[0].entityId") { value("t-1") }
            jsonPath("$.violations[0].field") { doesNotExist() }
        }
    }

    @Test
    fun `본문 누락·형식 오류는 400과 필드를 알려준다`() {
        assertInvalid("""{"date":"2026-12-22"}""", "REQUIRED", "name")
        assertInvalid("""{"name":"a","date":"22/12/2026"}""", "INVALID_FORMAT", "date")
        mvc.post("/api/v1/it/input") {
            header("X-Demo-User", "pm")
            contentType = MediaType.APPLICATION_JSON
            content = "{"
        }.andExpect { status { isBadRequest() }; jsonPath("$.code") { value("INVALID_INPUT") } }
        mvc.post("/api/v1/it/input") {
            header("X-Demo-User", "pm")
            contentType = MediaType.TEXT_PLAIN
            content = "x"
        }.andExpect { status { isBadRequest() } }
    }

    @Test
    fun `없는 경로는 404, 지원하지 않는 메서드는 Allow와 함께 405다`() {
        mvc.get("/api/v1/nope") { header("X-Demo-User", "pm") }.andExpect { status { isNotFound() }; jsonPath("$.code") { value("NOT_FOUND") } }
        mvc.post("/api/v1/me") { header("X-Demo-User", "pm") }.andExpect {
            status { isMethodNotAllowed() }
            header { string("Allow", "GET") }
            jsonPath("$.code") { value("METHOD_NOT_ALLOWED") }
        }
    }

    private fun assertRaised(kind: String, status: Int, code: String) {
        mvc.get("/api/v1/it/raise/$kind") { header("X-Demo-User", "pm") }.andExpect {
            status { isEqualTo(status) }
            jsonPath("$.code") { value(code) }
            jsonPath("$.traceId") { isNotEmpty() }
        }
    }

    private fun assertInvalid(body: String, code: String, field: String) {
        mvc.post("/api/v1/it/input") {
            header("X-Demo-User", "pm")
            contentType = MediaType.APPLICATION_JSON
            content = body
        }.andExpect {
            status { isBadRequest() }
            jsonPath("$.code") { value("INVALID_INPUT") }
            jsonPath("$.violations[0].code") { value(code) }
            jsonPath("$.violations[0].field") { value(field) }
        }
    }
}
