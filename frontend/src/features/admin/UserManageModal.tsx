import React, { useLayoutEffect, useRef, useState } from 'react';
import { adminApi } from '../../api/admin';
import { SYSTEM_ROLE_LABELS } from '../../api/labels';
import type { AdminUser, SystemRole, UserWork } from '../../api/types';
import { Button, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../components/CarbonUI';
import { useScopedQuery } from '../../hooks';
import { isStaleVersion, toDisplayError } from '../pdm/common/pdmHelpers';
import { AdminGrantConfirm } from './AdminGrantConfirm';
import { UserWorkSummary } from './UserWorkSummary';
import { useForbidden } from './useForbidden';

export type UserChange = { kind: 'role'; systemRole: SystemRole } | { kind: 'active'; active: boolean };

const SELF_REASON = '자신의 관리자 권한은 내리거나 비활성화할 수 없습니다. 다른 관리자가 바꿔야 합니다.';

/**
 * 한 사용자의 역할과 활성 상태를 바꾸는 창. `user`는 창을 열 때(또는 최신 상태를 불러왔을 때) 본 값이고, 저장은 그 버전으로 보낸다.
 */
export const UserManageModal: React.FC<{
  user: AdminUser;
  isSelf: boolean;
  pending: boolean;
  error: unknown;
  /** 충돌 뒤 최신 상태를 읽는 중이다. */
  loadingLatest: boolean;
  /** 최신 상태를 읽지 못한 오류. */
  latestError: unknown;
  onSave: (change: UserChange) => void;
  onLoadLatest: () => void;
  onDismissError: () => void;
  onClose: () => void;
  onForbidden: () => void;
}> = ({ user, isSelf, pending, error, loadingLatest, latestError, onSave, onLoadLatest, onDismissError, onClose, onForbidden }) => {
  /** 직접 고른 역할. 고르지 않았으면 null이며, 최신 상태를 불러오면 그 역할을 따라간다. */
  const [pickedRole, setPickedRole] = useState<SystemRole | null>(null);
  const role = pickedRole ?? user.systemRole;
  const [grantConfirmed, setGrantConfirmed] = useState(false);
  const [latestAsked, setLatestAsked] = useState(false);
  const canDeactivate = user.active && !isSelf;
  const workQuery = useScopedQuery<UserWork>({
    scopeId: null,
    targetId: `admin-user-work:${user.id}`,
    enabled: canDeactivate,
    load: (ctx) => adminApi.getUserWork(user.id, ctx),
  });
  useForbidden(onForbidden, workQuery.error);

  const stale = isStaleVersion(error);
  // 낡은 버전으로는 다시 보내지 않는다. 최신 상태를 본 뒤 사용자가 직접 다시 저장한다.
  const blocked = pending || loadingLatest || stale;
  const grantsAdmin = role === 'ADMIN' && user.systemRole !== 'ADMIN';
  // 다시 읽는 중이거나 실패하면 앞서 읽은 결과로 판단하지 않는다.
  const work = workQuery.status === 'ready' ? workQuery.data : null;

  // 안내는 창 맨 위에 있다. 남은 일이 길면 아래에서 누른 사람에게 보이지 않으므로 초점과 함께 스크롤을 옮긴다.
  const messageRef = useRef<HTMLDivElement | null>(null);
  const latestLoaded = latestAsked && !stale && !loadingLatest;
  useLayoutEffect(() => {
    const messages = messageRef.current;
    if (!messages || loadingLatest || !(error || latestError || latestLoaded)) return;
    // 다시 읽기 버튼이 사라지는 즉시 초점을 복구하되, 조회 중 다른 곳으로 옮긴 초점은 지킨다.
    const active = document.activeElement;
    const refreshResult = latestError || (latestLoaded && !error);
    if (refreshResult && active !== document.body && !messages.contains(active)) return;
    messages.focus();
  }, [error, latestError, latestLoaded, loadingLatest]);

  const chooseRole = (next: SystemRole) => {
    setPickedRole(next === user.systemRole ? null : next);
    setGrantConfirmed(false);
  };
  const loadLatest = () => {
    setLatestAsked(true);
    onLoadLatest();
    void workQuery.reload();
  };

  return (
    <Modal open title={`${user.displayName} 관리`} subtitle={user.login} onClose={onClose} testId="user-manage-modal">
      <div ref={messageRef} tabIndex={-1} className="space-y-4 empty:hidden focus:outline-none" data-testid="user-manage-messages">
        <ErrorBanner error={toDisplayError(error)} onReload={loadLatest} onDismiss={stale ? undefined : onDismissError} />
        {latestError !== null && <ErrorBanner error={toDisplayError(latestError)} />}
        {loadingLatest && <LoadingState label="최신 상태를 불러오는 중입니다..." />}
        {latestLoaded && (
          <p role="status" className="border border-carbon-hairline bg-carbon-surface-1 p-3 text-xs text-carbon-ink" data-testid="user-manage-latest">
            최신 상태를 불러왔습니다. 고른 값은 그대로 두었습니다. 확인한 뒤 다시 저장하세요.
          </p>
        )}
      </div>
      {isSelf && (
        <p className="border border-carbon-hairline bg-carbon-surface-1 p-3 text-xs text-carbon-ink" data-testid="user-manage-self">
          {SELF_REASON}
        </p>
      )}

      <section aria-label="역할" className="space-y-3">
        <div>
          <label htmlFor="admin-user-role" className="block text-xs font-semibold text-carbon-ink mb-1">
            시스템 역할
          </label>
          <select
            id="admin-user-role"
            data-testid="admin-user-role"
            value={role}
            disabled={isSelf}
            onChange={(e) => chooseRole(e.target.value as SystemRole)}
            className="carbon-input"
          >
            {(['USER', 'ADMIN'] as const).map((value) => (
              <option key={value} value={value}>
                {SYSTEM_ROLE_LABELS[value]}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-carbon-ink-muted" data-testid="admin-user-current-role">
            지금 역할: {SYSTEM_ROLE_LABELS[user.systemRole]}
          </p>
        </div>
        {grantsAdmin && <AdminGrantConfirm checked={grantConfirmed} onChange={setGrantConfirmed} />}
        <div className="flex flex-col sm:flex-row sm:justify-end">
          <Button
            data-testid="admin-user-role-save"
            disabled={isSelf || blocked || role === user.systemRole || (grantsAdmin && !grantConfirmed)}
            disabledReason={isSelf ? SELF_REASON : undefined}
            onClick={() => onSave({ kind: 'role', systemRole: role })}
          >
            {pending ? '저장 중...' : '역할 저장'}
          </Button>
        </div>
      </section>

      <section aria-label="활성 상태" className="space-y-3 border-t border-carbon-hairline pt-4">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-carbon-ink">상태</h3>
          <ActiveBadge active={user.active} />
        </div>
        {user.active ? (
          <>
            {canDeactivate && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-carbon-ink">비활성화하기 전에 볼 남은 일</h4>
                {work ? (
                  <UserWorkSummary work={work} />
                ) : workQuery.status === 'error' ? (
                  <div className="space-y-2" data-testid="user-work-error">
                    <ErrorBanner error={toDisplayError(workQuery.error)} />
                    <p className="text-xs text-carbon-ink-muted">남은 일을 확인하지 못해 비활성화할 수 없습니다.</p>
                    <Button variant="tertiary" size="sm" onClick={() => void workQuery.reload()} data-testid="user-work-retry">
                      남은 일 다시 읽기
                    </Button>
                  </div>
                ) : (
                  <LoadingState label="남은 일을 읽는 중입니다..." />
                )}
              </div>
            )}
            <div className="flex flex-col sm:flex-row sm:justify-end">
              <Button
                variant="danger"
                data-testid="admin-user-deactivate"
                disabled={!canDeactivate || blocked || !work}
                disabledReason={isSelf ? SELF_REASON : !work ? '남은 일을 다 읽은 뒤에 할 수 있습니다.' : undefined}
                onClick={() => onSave({ kind: 'active', active: false })}
              >
                {pending ? '저장 중...' : '비활성화'}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-xs text-carbon-ink-muted">
              재활성화하면 같은 login과 역할, 멤버 자격으로 돌아옵니다. 역할을 낮추려면 먼저 위에서 저장하세요.
            </p>
            <div className="flex flex-col sm:flex-row sm:justify-end">
              <Button data-testid="admin-user-reactivate" disabled={blocked} onClick={() => onSave({ kind: 'active', active: true })}>
                {pending ? '저장 중...' : '재활성화'}
              </Button>
            </div>
          </>
        )}
      </section>
    </Modal>
  );
};

export const ActiveBadge: React.FC<{ active: boolean }> = ({ active }) => (
  <StatusBadge tone={active ? 'success' : 'neutral'} label={active ? '활성' : '비활성'} />
);
