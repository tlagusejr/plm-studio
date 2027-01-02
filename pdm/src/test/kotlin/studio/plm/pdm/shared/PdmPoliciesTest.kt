package studio.plm.pdm.shared

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.verifyNoInteractions
import org.mockito.Mockito.`when`
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.mock.env.MockEnvironment
import studio.plm.pdm.api.PdmScopePolicies
import java.util.Optional

class PdmPoliciesTest {
    private val scopes = mock(PdmScopeRepository::class.java)

    @Test
    fun `비어 있으면 모두 꺼짐이고 범위를 조회하지 않는다`() {
        val env = MockEnvironment()
            .withProperty("plm.pdm.policy.required-file-scopes", "")
            .withProperty("plm.pdm.policy.checkout-recovery-scopes", "")
            .withProperty("plm.pdm.policy.eco-cancel-scopes", "")
        val bound = Binder.get(env).bindOrCreate("plm.pdm.policy", PdmPolicyProperties::class.java)
        val policies = PdmPolicies(bound, scopes)
        assertThat(policies.forCode("S-1")).isEqualTo(PdmScopePolicies())
        assertThat(policies.documentFileRequired("id")).isFalse()
        assertThat(policies.checkoutRecovery("id")).isFalse()
        assertThat(policies.ecoCancellation("id")).isFalse()
        assertThat(policies.anyEcoCancel).isFalse()
        verifyNoInteractions(scopes)
    }

    @Test
    fun `적은 범위와 적은 정책만 켠다`() {
        `when`(scopes.findById("one")).thenReturn(Optional.of(PdmScope("S-1", "범위", "owner")))
        `when`(scopes.findById("two")).thenReturn(Optional.of(PdmScope("S-2", "범위", "owner")))
        val policies = PdmPolicies(PdmPolicyProperties(requiredFileScopes = listOf(" s-1 ")), scopes)
        assertThat(policies.documentFileRequired("one")).isTrue()
        assertThat(policies.documentFileRequired("two")).isFalse()
        assertThat(policies.documentFileRequired("missing")).isFalse()
        assertThat(policies.forCode("S-1")).isEqualTo(PdmScopePolicies(documentFileRequired = true))
        assertThat(policies.checkoutRecovery("one")).isFalse()
    }

    @Test
    fun `형식이 틀린 코드는 조용히 무시하지 않는다`() {
        assertThatThrownBy { PdmPolicies(PdmPolicyProperties(ecoCancelScopes = listOf("S 1")), scopes) }
            .isInstanceOf(IllegalStateException::class.java).hasMessageContaining("eco-cancel-scopes")
    }
}
