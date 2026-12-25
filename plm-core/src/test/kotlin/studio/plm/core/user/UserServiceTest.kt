package studio.plm.core.user

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import studio.plm.core.CoreJpaTest
import studio.plm.core.CoreTestData
import studio.plm.core.common.ErrorCode
import studio.plm.core.common.PlmException
import studio.plm.core.testkit.UserDeactivator
import java.util.Locale

@CoreJpaTest
class UserServiceTest(
    @Autowired private val users: UserService,
    @Autowired private val data: CoreTestData,
    @Autowired private val deactivator: UserDeactivator,
) {

    @Test
    fun `login은 소문자로 저장되고 대소문자가 달라도 같은 사용자다`() {
        val created = users.create("  Case.User ", "이름")

        assertThat(created.login).isEqualTo("case.user")
        assertThat(users.findActiveActor("CASE.user")?.userId).isEqualTo(created.id)
        assertThatThrownBy { users.create("CASE.USER", "다른 이름") }
            .isInstanceOfSatisfying(PlmException::class.java) { assertThat(it.code).isEqualTo(ErrorCode.DUPLICATE) }
        assertThat(data.count("core_user", "login = ?", "case.user")).isEqualTo(1)
    }

    @Test
    fun `터키어 기본 로케일에서도 ROOT 규칙으로 정규화한다`() {
        val previous = Locale.getDefault()
        try {
            Locale.setDefault(Locale.forLanguageTag("tr-TR"))
            assertThat(users.create("TITLE.ID", "이름").login).isEqualTo("title.id")
        } finally {
            Locale.setDefault(previous)
        }
    }

    @Test
    fun `비활성 사용자는 행위자로 해석하지 않는다`() {
        val actor = data.newActor()
        deactivator.deactivate(actor.userId)

        assertThat(users.findActiveActor(actor.login)).isNull()
        assertThat(users.findActiveIds(listOf(actor.userId))).isEmpty()
        assertThat(users.findByLogin(actor.login)).isNotNull()
    }
}
