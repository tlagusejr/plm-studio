package studio.plm.core.auth

import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate
import studio.plm.core.audit.AuditLogService
import studio.plm.core.common.EntityIds
import studio.plm.core.common.ExternalArtifactRef
import studio.plm.core.common.ModuleCodes
import studio.plm.core.common.Normalizers
import studio.plm.core.common.PlmException
import studio.plm.core.common.ScopeRef
import studio.plm.core.common.ViolationCode
import studio.plm.core.event.TransactionGuard
import studio.plm.core.time.nowUtc
import studio.plm.core.user.Actor
import studio.plm.core.user.CoreUserRepository
import studio.plm.core.user.SystemRole
import java.time.Clock
import java.time.temporal.ChronoUnit

data class LoginResult(
    val actor: Actor,
    val sessionToken: String,
    val csrfToken: String,
    val mustChangePassword: Boolean,
)

data class AuthenticatedSession(
    val actor: Actor,
    val sessionId: String,
    val csrfToken: String,
    val mustChangePassword: Boolean,
)

data class PasswordChangeResult(
    val actor: Actor,
    val newSessionToken: String?,
    val newCsrfToken: String?,
)

/**
 * 실제 로그인·세션 검증·로그아웃·비밀번호 변경/초기화 서비스.
 *
 * 잠금 순서는 항상 `core_user` -> `core_user_credential` -> `core_auth_session`으로 고정해
 * `UserAdminService`와 교차 실행 시에도 데드락 없이 원자성을 유지한다.
 */
@Service
class AuthService(
    private val users: CoreUserRepository,
    private val credentials: CoreUserCredentialRepository,
    private val sessions: CoreAuthSessionRepository,
    private val passwordHasher: PasswordHasher,
    private val audit: AuditLogService,
    private val props: AuthProperties,
    private val clock: Clock,
    transactionManager: PlatformTransactionManager,
) {
    private val tx = TransactionTemplate(transactionManager)
    private val readOnlyTx = TransactionTemplate(transactionManager).apply { isReadOnly = true }

    private sealed interface LoginOutcome {
        class Success(val result: LoginResult) : LoginOutcome
        class Failure(val error: PlmException) : LoginOutcome
    }

    private data class LoginSnapshot(
        val userId: String,
        val active: Boolean,
        val passwordHash: String?,
        val locked: Boolean,
    )

    fun login(login: String, rawPassword: String): LoginResult {
        if (login.isBlank()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "login", "아이디를 입력하세요.")
        }
        if (rawPassword.isBlank()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "password", "비밀번호를 입력하세요.")
        }
        TransactionGuard.requireInactive("로그인")

        val normalizedLogin = Normalizers.login(login)
        val snapshotNow = clock.nowUtc()
        val snapshot = readOnlyTx.execute {
            val user = users.findByLogin(normalizedLogin) ?: return@execute null
            val cred = credentials.findById(user.id).orElse(null)
            LoginSnapshot(
                userId = user.id,
                active = user.active,
                passwordHash = cred?.passwordHash,
                locked = cred?.isLocked(snapshotNow) == true,
            )
        }

        if (snapshot == null || !snapshot.active || snapshot.passwordHash == null) {
            passwordHasher.dummyVerify(rawPassword)
            val reason = when {
                snapshot == null -> "USER_NOT_FOUND"
                !snapshot.active -> "USER_INACTIVE"
                else -> "NO_CREDENTIAL"
            }
            recordFailureStandalone(snapshot?.userId, reason)
            throw PlmException.unauthenticated(INVALID_CREDENTIALS_MESSAGE)
        }

        if (snapshot.locked) {
            passwordHasher.dummyVerify(rawPassword)
            recordFailureStandalone(snapshot.userId, "ACCOUNT_LOCKED")
            throw PlmException.unauthenticated(INVALID_CREDENTIALS_MESSAGE)
        }

        // 비용이 큰 BCrypt 검증은 행 잠금 밖에서 수행한다.
        val initialMatch = passwordHasher.matches(rawPassword, snapshot.passwordHash)

        val outcome = checkNotNull(
            tx.execute {
                val now = clock.nowUtc()
                val lockedUser = users.findByIdForUpdate(snapshot.userId)
                val lockedCred = credentials.findByUserIdForUpdate(snapshot.userId)
                if (lockedUser == null || !lockedUser.active || lockedCred == null) {
                    recordAuthAudit(
                        actorId = snapshot.userId,
                        subject = userSubject(snapshot.userId),
                        action = ACTION_LOGIN_FAILED,
                        afterState = "reason=USER_INACTIVE",
                    )
                    return@execute LoginOutcome.Failure(PlmException.unauthenticated(INVALID_CREDENTIALS_MESSAGE))
                }
                if (lockedCred.isLocked(now)) {
                    recordAuthAudit(
                        actorId = lockedUser.id,
                        subject = userSubject(lockedUser.id),
                        action = ACTION_LOGIN_FAILED,
                        afterState = "reason=ACCOUNT_LOCKED",
                    )
                    return@execute LoginOutcome.Failure(PlmException.unauthenticated(INVALID_CREDENTIALS_MESSAGE))
                }

                val matched = if (lockedCred.passwordHash == snapshot.passwordHash) {
                    initialMatch
                } else {
                    passwordHasher.matches(rawPassword, lockedCred.passwordHash)
                }

                if (!matched) {
                    lockedCred.recordFailure(now, props.maxFailedAttempts, props.lockMinutes)
                    credentials.flush()
                    recordAuthAudit(
                        actorId = lockedUser.id,
                        subject = userSubject(lockedUser.id),
                        action = ACTION_LOGIN_FAILED,
                        afterState = "reason=INVALID_CREDENTIALS, failedAttempts=${lockedCred.failedAttempts}, locked=${lockedCred.isLocked(now)}",
                    )
                    return@execute LoginOutcome.Failure(PlmException.unauthenticated(INVALID_CREDENTIALS_MESSAGE))
                }

                lockedCred.recordSuccess()
                credentials.flush()

                val sessionToken = PasswordHasher.generateOpaqueToken()
                val tokenHash = PasswordHasher.sha256Hex(sessionToken)
                val csrfToken = PasswordHasher.generateOpaqueToken()
                val expiresAt = now.plus(props.sessionTtlHours, ChronoUnit.HOURS)
                sessions.saveAndFlush(
                    CoreAuthSession(
                        userId = lockedUser.id,
                        tokenHash = tokenHash,
                        csrfToken = csrfToken,
                        expiresAt = expiresAt,
                        createdAt = now,
                    ),
                )
                recordAuthAudit(
                    actorId = lockedUser.id,
                    subject = userSubject(lockedUser.id),
                    action = ACTION_LOGIN_SUCCESS,
                    afterState = "mode=SESSION",
                )
                LoginOutcome.Success(
                    LoginResult(
                        actor = lockedUser.toActor(),
                        sessionToken = sessionToken,
                        csrfToken = csrfToken,
                        mustChangePassword = lockedCred.mustChangePassword,
                    ),
                )
            },
        )

        return when (outcome) {
            is LoginOutcome.Success -> outcome.result
            is LoginOutcome.Failure -> throw outcome.error
        }
    }

    /**
     * 쿠키의 세션 토큰을 검증한다. 유효하면 활성 사용자·CSRF 토큰·비밀번호 변경 필요 여부를 돌려준다.
     * last_seen_at 갱신은 5분 간격으로만 실행해 동시 읽기 요청의 행 잠금 경합을 줄인다.
     */
    fun authenticateSession(rawSessionToken: String): AuthenticatedSession? {
        if (rawSessionToken.isBlank()) return null
        val tokenHash = PasswordHasher.sha256Hex(rawSessionToken)
        val now = clock.nowUtc()
        val found = readOnlyTx.execute {
            val session = sessions.findByTokenHash(tokenHash) ?: return@execute null
            if (!session.isActive(now)) return@execute null
            val user = users.findById(session.userId).orElse(null) ?: return@execute null
            if (!user.active) return@execute null
            val mustChange = credentials.findById(user.id).map { it.mustChangePassword }.orElse(false)
            val needsTouch = session.lastSeenAt.isBefore(now.minusSeconds(LAST_SEEN_TOUCH_INTERVAL_SECONDS))
            AuthenticatedSession(
                actor = user.toActor(),
                sessionId = session.id,
                csrfToken = session.csrfToken,
                mustChangePassword = mustChange,
            ) to needsTouch
        } ?: return null

        val (authenticated, needsTouch) = found
        if (needsTouch) {
            tx.executeWithoutResult {
                sessions.updateLastSeen(authenticated.sessionId, now)
            }
        }
        return authenticated
    }

    /**
     * 로그아웃. 활성 세션이 있으면 core_user를 먼저 잠근 뒤(UserAdminService·전체 폐기와 동일 잠금 순서)
     * CSRF 토큰을 상수 시간 비교로 확인하고 세션을 폐기한다.
     * 세션이 없거나 이미 만료·폐기된 경우에는 멱등하게 종료한다.
     */
    fun logout(rawSessionToken: String?, csrfHeader: String?) {
        if (rawSessionToken.isNullOrBlank()) return
        TransactionGuard.requireInactive("로그아웃")
        val tokenHash = PasswordHasher.sha256Hex(rawSessionToken)
        val sessionOwnerId = readOnlyTx.execute {
            val session = sessions.findByTokenHash(tokenHash) ?: return@execute null
            if (!session.isActive(clock.nowUtc())) return@execute null
            session.userId
        } ?: return

        tx.executeWithoutResult {
            val now = clock.nowUtc()
            users.findByIdForUpdate(sessionOwnerId)
            val session = sessions.findByTokenHash(tokenHash) ?: return@executeWithoutResult
            if (!session.isActive(now)) return@executeWithoutResult
            if (!PasswordHasher.constantTimeEquals(csrfHeader, session.csrfToken)) {
                throw PlmException.forbidden("CSRF 토큰이 유효하지 않습니다.")
            }
            sessions.revokeByTokenHash(tokenHash, now)
            recordAuthAudit(
                actorId = session.userId,
                subject = userSubject(session.userId),
                action = ACTION_LOGOUT,
                afterState = "sessionRevoked=true",
            )
        }
    }

    /**
     * 로그인 사용자의 비밀번호 변경.
     * 동일 트랜잭션에서 비밀번호 해시를 갱신하고 기존 활성 세션을 모두 폐기한다.
     * 세션 쿠키 기반 요청이면 폐기 후 새 세션을 1건 발급해 현재 브라우저 세션을 안전하게 회전한다.
     */
    fun changePassword(
        actor: Actor,
        currentPassword: String,
        newPassword: String,
        rotateSession: Boolean,
    ): PasswordChangeResult {
        if (currentPassword.isBlank()) {
            throw PlmException.invalidInput(ViolationCode.REQUIRED, "currentPassword", "현재 비밀번호를 입력하세요.")
        }
        passwordHasher.validatePolicy(newPassword, "newPassword")
        if (currentPassword == newPassword) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "newPassword", "새 비밀번호는 현재 비밀번호와 달라야 합니다.")
        }
        TransactionGuard.requireInactive("비밀번호 변경")

        val snapshotHash = readOnlyTx.execute { credentials.findById(actor.userId).orElse(null)?.passwordHash }
        if (snapshotHash == null || !passwordHasher.matches(currentPassword, snapshotHash)) {
            throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "currentPassword", "현재 비밀번호가 일치하지 않습니다.")
        }
        val newHash = passwordHasher.encode(newPassword)

        return checkNotNull(
            tx.execute {
                val now = clock.nowUtc()
                val lockedUser = users.findByIdForUpdate(actor.userId)
                if (lockedUser == null || !lockedUser.active) {
                    throw PlmException.unauthenticated()
                }
                val lockedCred = credentials.findByUserIdForUpdate(actor.userId)
                    ?: throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "currentPassword", "현재 비밀번호가 일치하지 않습니다.")
                if (lockedCred.passwordHash != snapshotHash && !passwordHasher.matches(currentPassword, lockedCred.passwordHash)) {
                    throw PlmException.invalidInput(ViolationCode.INVALID_FORMAT, "currentPassword", "현재 비밀번호가 일치하지 않습니다.")
                }

                lockedCred.changePassword(newHash, now, mustChange = false)
                credentials.flush()

                val revoked = sessions.revokeAllActiveByUserId(lockedUser.id, now)
                val (nextToken, nextCsrf) = if (rotateSession) {
                    val token = PasswordHasher.generateOpaqueToken()
                    val csrf = PasswordHasher.generateOpaqueToken()
                    sessions.saveAndFlush(
                        CoreAuthSession(
                            userId = lockedUser.id,
                            tokenHash = PasswordHasher.sha256Hex(token),
                            csrfToken = csrf,
                            expiresAt = now.plus(props.sessionTtlHours, ChronoUnit.HOURS),
                            createdAt = now,
                        ),
                    )
                    token to csrf
                } else {
                    null to null
                }

                recordAuthAudit(
                    actorId = lockedUser.id,
                    subject = userSubject(lockedUser.id),
                    action = ACTION_PASSWORD_CHANGED,
                    afterState = "revokedSessions=$revoked, rotated=$rotateSession",
                )
                PasswordChangeResult(lockedUser.toActor(), nextToken, nextCsrf)
            },
        )
    }

    /**
     * ADMIN 전용 비밀번호 초기화.
     * 대상 사용자의 자격 증명을 갱신(없으면 신규 생성)하고 must_change_password=true 설정 및 기존 활성 세션을 동일 트랜잭션에서 즉시 폐기한다.
     */
    fun resetPassword(actor: Actor, targetUserId: String, newPassword: String) {
        if (!actor.isAdmin) throw PlmException.forbidden()
        passwordHasher.validatePolicy(newPassword, "newPassword")
        TransactionGuard.requireInactive("관리자 비밀번호 초기화")

        val newHash = passwordHasher.encode(newPassword)
        tx.executeWithoutResult {
            val now = clock.nowUtc()
            val locked = setOfNotNull(actor.userId, targetUserId.takeIf(EntityIds::isCanonical)).sorted()
                .mapNotNull(users::findByIdForUpdate).associateBy { it.id }
            val requester = locked[actor.userId]
            if (requester == null || !requester.active || requester.systemRole != SystemRole.ADMIN) {
                throw PlmException.forbidden()
            }
            val target = locked[targetUserId] ?: throw PlmException.notFound("사용자를 찾을 수 없습니다.")

            val existing = credentials.findByUserIdForUpdate(target.id)
            if (existing != null) {
                existing.changePassword(newHash, now, mustChange = true)
                credentials.flush()
            } else {
                credentials.saveAndFlush(
                    CoreUserCredential(
                        userId = target.id,
                        passwordHash = newHash,
                        mustChangePassword = true,
                        passwordUpdatedAt = now,
                    ),
                )
            }
            val revoked = sessions.revokeAllActiveByUserId(target.id, now)
            recordAuthAudit(
                actorId = requester.id,
                subject = userSubject(target.id),
                action = ACTION_PASSWORD_RESET,
                afterState = "mustChangePassword=true, revokedSessions=$revoked",
            )
        }
    }

    @Transactional(readOnly = true)
    fun mustChangePassword(userId: String): Boolean =
        credentials.findById(userId).map { it.mustChangePassword }.orElse(false)

    /** 데모 시드·테스트에서 자격 증명이 없을 때만 1회 생성한다. 기존 비밀번호가 있으면 덮어쓰지 않는다. */
    @Transactional
    fun ensureCredentialIfAbsent(userId: String, rawPassword: String, mustChangePassword: Boolean = false) {
        if (credentials.existsById(userId)) return
        passwordHasher.validatePolicy(rawPassword, "password")
        credentials.saveAndFlush(
            CoreUserCredential(
                userId = userId,
                passwordHash = passwordHasher.encode(rawPassword),
                mustChangePassword = mustChangePassword,
                passwordUpdatedAt = clock.nowUtc(),
            ),
        )
    }

    private fun recordFailureStandalone(userId: String?, reason: String) {
        tx.executeWithoutResult {
            if (userId != null) {
                recordAuthAudit(userId, userSubject(userId), ACTION_LOGIN_FAILED, "reason=$reason")
            } else {
                recordAuthAudit(ANONYMOUS_ACTOR, ExternalArtifactRef(ModuleCodes.CORE, "AUTH", "UNKNOWN"), ACTION_LOGIN_FAILED, "reason=$reason")
            }
        }
    }

    private fun recordAuthAudit(actorId: String, subject: ExternalArtifactRef, action: String, afterState: String) {
        audit.record(actorId, AUTH_SCOPE, subject, action, beforeState = null, afterState = afterState)
    }

    private fun userSubject(userId: String) = ExternalArtifactRef(ModuleCodes.CORE, "USER", userId)

    companion object {
        const val INVALID_CREDENTIALS_MESSAGE = "아이디 또는 비밀번호가 올바르지 않습니다. 여러 번 실패하면 계정이 일시 잠길 수 있습니다."
        const val ACTION_LOGIN_SUCCESS = "AUTH_LOGIN_SUCCESS"
        const val ACTION_LOGIN_FAILED = "AUTH_LOGIN_FAILED"
        const val ACTION_LOGOUT = "AUTH_LOGOUT"
        const val ACTION_PASSWORD_CHANGED = "AUTH_PASSWORD_CHANGED"
        const val ACTION_INITIAL_PASSWORD_SET = "AUTH_INITIAL_PASSWORD_SET"
        const val ACTION_PASSWORD_RESET = "AUTH_PASSWORD_RESET"
        private const val ANONYMOUS_ACTOR = "ANONYMOUS"
        private const val LAST_SEEN_TOUCH_INTERVAL_SECONDS = 300L
        val AUTH_SCOPE = ScopeRef(ModuleCodes.CORE, "AUTH")
    }
}
