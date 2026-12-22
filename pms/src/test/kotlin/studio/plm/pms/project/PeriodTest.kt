package studio.plm.pms.project

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import studio.plm.core.common.*
import studio.plm.pms.api.*
import studio.plm.pms.gate.Gate
import studio.plm.pms.wbs.Task
import java.time.LocalDate

class PeriodTest {
    @Test fun shrinkRejectsTasksAndUnpassedGates() {
        val start = LocalDate.parse("2027-01-01")
        val past = Gate("p", 1, GateStage.PLAN, start).apply { status = GateStatus.PASSED }
        val gate = Gate("p", 2, GateStage.DESIGN, start.plusDays(4))
        val task = Task("p", null, "task", 0, null, start, start, 1.toBigDecimal(), 0)
        val error = assertThrows<PlmException> {
            validatePeriod(start.plusDays(1), start.plusDays(3), listOf(task), listOf(past, gate))
        }
        assertThat(error.code).isEqualTo(ErrorCode.PERIOD_CONFLICT)
        assertThat(error.violations.associate { it.code to it.entityId }).isEqualTo(
            mapOf(ViolationCode.TASK_OUT_OF_RANGE to task.id, ViolationCode.GATE_DUE_OUT_OF_RANGE to gate.id))
    }
}
