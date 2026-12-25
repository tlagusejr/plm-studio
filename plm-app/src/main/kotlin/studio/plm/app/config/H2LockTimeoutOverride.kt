package studio.plm.app.config

import com.zaxxer.hikari.SQLExceptionOverride
import java.sql.SQLException

/**
 * H2의 잠금 대기 초과 때 커넥션을 버리지 않게 한다. local/test 프로파일만 쓴다.
 *
 * H2는 이 오류를 SQLTimeoutException으로 던지고 HikariCP는 그 커넥션을 바로 닫는다. 그러면 롤백이 "Connection is closed"로
 * 실패해 원래 예외를 가리고 409 대신 500이 된다. 커넥션은 멀쩡하므로 그대로 롤백하게 둔다. MySQL 드라이버는 다른 예외를 던져 해당하지 않는다.
 */
class H2LockTimeoutOverride : SQLExceptionOverride {
    override fun adjudicate(sqlException: SQLException): SQLExceptionOverride.Override =
        if (sqlException.errorCode == LOCK_TIMEOUT) SQLExceptionOverride.Override.DO_NOT_EVICT else SQLExceptionOverride.Override.CONTINUE_EVICT

    private companion object {
        const val LOCK_TIMEOUT = 50200
    }
}
