import React, { useEffect, useMemo, useRef, useState } from 'react';
import { KeyRound, Search, UserPlus } from 'lucide-react';
import { adminApi } from '../../api/admin';
import { authApi, PASSWORD_POLICY_HELP, validatePasswordPolicy } from '../../api/auth';
import { ApiError, isAbortError } from '../../api/client';
import { SYSTEM_ROLE_LABELS } from '../../api/labels';
import type { AdminUser, AdminUserCreate, AdminUserList, User } from '../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, TableScroll } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';
import { useScopedMutation, useScopedQuery } from '../../hooks';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { UserCreateModal } from './UserCreateModal';
import { ActiveBadge, UserManageModal, type UserChange } from './UserManageModal';
import { useForbidden } from './useForbidden';

type StatusFilter = 'ALL' | 'ACTIVE' | 'INACTIVE';
const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'ALL', label: '전체' },
  { value: 'ACTIVE', label: '활성' },
  { value: 'INACTIVE', label: '비활성' },
];

/** 받은 목록에 이 화면에서 저장한 결과를 겹친다. 저장 뒤 목록을 못 읽어도 저장한 값과 버전이 남는다. */
function mergeSaved(listed: AdminUser[], saved: Record<string, AdminUser>): AdminUser[] {
  const known = new Set(listed.map((u) => u.id));
  const merged = listed.map((u) => (saved[u.id]?.version > u.version ? saved[u.id] : u));
  const added = Object.values(saved).filter((u) => !known.has(u.id));
  return added.length === 0 ? merged : [...merged, ...added].sort((a, b) => (a.login < b.login ? -1 : 1));
}

function changeNotice(user: AdminUser, change: UserChange): string {
  const name = `${user.displayName} (${user.login})`;
  if (change.kind === 'role') return `${name}의 역할을 ${SYSTEM_ROLE_LABELS[user.systemRole]}로 바꿨습니다.`;
  return `${name}을(를) ${user.active ? '재활성화' : '비활성화'}했습니다.`;
}

export const UsersPage: React.FC<{ me: User; onForbidden: () => void }> = ({ me, onForbidden }) => {
  const { sessionEpoch, refreshDemoUsers, demoAvailable } = useSession();
  const demoHint = demoAvailable ? ' 데모 모드에서는 비밀번호 없이 사용자를 전환할 수 있습니다.' : '';
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [saved, setSaved] = useState<Record<string, AdminUser>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [createSeq, setCreateSeq] = useState(0);
  /** 관리 창이 보여 주는 값. 목록을 다시 읽어도 사용자가 최신 상태를 부르기 전에는 바꾸지 않는다. */
  const [managed, setManaged] = useState<AdminUser | null>(null);
  const [manageSeq, setManageSeq] = useState(0);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirm, setResetConfirm] = useState('');
  /** 열린 초기화 창의 순번. 창이 닫혀 있으면 null이다. 같은 사용자의 창을 다시 열어도 앞선 창과 구별한다. */
  const resetShownRef = useRef<number | null>(null);
  const resetSeqRef = useRef(0);
  const [resetError, setResetError] = useState<ApiError | string | null>(null);
  const [latestWanted, setLatestWanted] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lateSaveError, setLateSaveError] = useState<ApiError | string | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const epochRef = useRef(sessionEpoch);
  const createOpenRef = useRef(createOpen);
  const createSeqRef = useRef(createSeq);
  const managedIdRef = useRef<string | null>(managed?.id ?? null);
  const manageSeqRef = useRef(manageSeq);

  epochRef.current = sessionEpoch;
  createOpenRef.current = createOpen;
  createSeqRef.current = createSeq;
  managedIdRef.current = managed?.id ?? null;
  manageSeqRef.current = manageSeq;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setNotice(null);
    setLateSaveError(null);
    setCreateOpen(false);
    setResetTarget(null);
    setResetPassword('');
    setResetConfirm('');
  }, [sessionEpoch]);

  const sendWithLateError = async <T,>(
    isModalStillShowing: () => boolean,
    request: () => Promise<T>,
  ): Promise<T> => {
    const reqEpoch = epochRef.current;
    try {
      return await request();
    } catch (err) {
      if (
        mountedRef.current &&
        epochRef.current === reqEpoch &&
        !isAbortError(err) &&
        !isModalStillShowing()
      ) {
        if (err instanceof ApiError && err.status === 403) {
          onForbidden();
        } else {
          setLateSaveError(toDisplayError(err));
        }
      }
      throw err;
    }
  };

  const usersQuery = useScopedQuery<AdminUserList>({ scopeId: null, targetId: 'admin-users', load: adminApi.listUsers });
  const reloadUsers = () => void usersQuery.reload();
  const create = useScopedMutation<AdminUserCreate, AdminUser>({
    scopeId: null,
    targetId: createOpen ? `admin-user-create:${createSeq}` : 'admin-user-create:closed',
    send: (payload, _version, ctx) => {
      const seq = createSeqRef.current;
      return sendWithLateError(
        () => createOpenRef.current && createSeqRef.current === seq,
        () => adminApi.createUser(payload, ctx),
      );
    },
    onLateScopeChange: reloadUsers,
  });
  // 역할과 활성은 같은 버전을 쓰므로 한 번에 하나만 보낸다.
  const change = useScopedMutation<{ userId: string; change: UserChange }, AdminUser>({
    scopeId: null,
    targetId: managed ? `admin-user:${managed.id}:${manageSeq}` : 'admin-user:closed',
    send: ({ userId, change: next }, version, ctx) => {
      const seq = manageSeqRef.current;
      return sendWithLateError(
        () => managedIdRef.current === userId && manageSeqRef.current === seq,
        () =>
          next.kind === 'role'
            ? adminApi.putRole(userId, next.systemRole, version, ctx)
            : adminApi.putActive(userId, next.active, version, ctx),
      );
    },
    onLateScopeChange: reloadUsers,
  });
  const reset = useScopedMutation<{ target: AdminUser; newPassword: string }, void>({
    scopeId: null,
    targetId: resetTarget ? `admin-user-reset:${resetTarget.id}` : 'admin-user-reset:closed',
    send: async ({ target, newPassword }, _version, ctx) => {
      const seq = resetShownRef.current;
      const epoch = epochRef.current;
      const isShowing = () => resetShownRef.current === seq;
      await sendWithLateError(isShowing, () => authApi.resetUserPassword(target.id, { newPassword }, ctx));
      // 창을 먼저 닫았으면 공통 쓰기가 결과를 버린다. 관리자가 새 비밀번호를 전달할 수 있게 여기서 알린다.
      if (mountedRef.current && epochRef.current === epoch && !isShowing()) setNotice(resetNotice(target));
    },
  });
  useForbidden(onForbidden, usersQuery.error, create.error, change.error);

  const users = useMemo(() => mergeSaved(usersQuery.data?.items ?? [], saved), [usersQuery.data, saved]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return users.filter(
      (u) =>
        (statusFilter === 'ALL' || u.active === (statusFilter === 'ACTIVE')) &&
        (!q || u.login.includes(q) || u.displayName.toLowerCase().includes(q)),
    );
  }, [users, query, statusFilter]);

  // 최신 상태를 부른 조회가 끝나면 창의 값과 버전만 바꾼다. 고른 역할은 창이 들고 있다.
  const { clearError: clearChangeError } = change;
  useEffect(() => {
    if (!latestWanted || usersQuery.status !== 'ready') return;
    setLatestWanted(false);
    setManaged((prev) => prev && (users.find((u) => u.id === prev.id) ?? prev));
    clearChangeError();
  }, [latestWanted, usersQuery.status, users, clearChangeError]);

  // 저장한 사용자가 상태 선택에서 빠지면 관리 버튼과 함께 초점도 사라진다. 결과 안내로 옮긴다.
  useEffect(() => {
    if (notice && document.activeElement === document.body) noticeRef.current?.focus();
  }, [notice, visible]);

  const openManage = (user: AdminUser) => {
    setNotice(null);
    setLateSaveError(null);
    setLatestWanted(false);
    setManageSeq((n) => n + 1);
    setManaged(user);
  };
  const closeManage = () => {
    setManaged(null);
    setLatestWanted(false);
    clearChangeError();
  };

  const resetNotice = (target: AdminUser) =>
    `${target.displayName} (${target.login})의 비밀번호를 초기화했습니다. 기존 세션은 즉시 종료되었습니다. 다음 로그인 때 본인이 비밀번호를 변경하도록 안내해 주세요.${demoHint}`;

  const openResetPassword = (user: AdminUser) => {
    setNotice(null);
    setLateSaveError(null);
    resetSeqRef.current += 1;
    resetShownRef.current = resetSeqRef.current;
    setResetTarget(user);
    setResetPassword('');
    setResetConfirm('');
    setResetError(null);
  };

  const closeResetPassword = () => {
    resetShownRef.current = null;
    setResetTarget(null);
    setResetPassword('');
    setResetConfirm('');
    setResetError(null);
  };

  const submitResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    const policyError = validatePasswordPolicy(resetPassword);
    if (policyError) {
      setResetError(policyError);
      return;
    }
    if (resetPassword !== resetConfirm) {
      setResetError('새 비밀번호 확인이 일치하지 않습니다.');
      return;
    }
    setResetError(null);
    const target = resetTarget;
    const outcome = await reset.run({ target, newPassword: resetPassword }, 0);
    if (outcome.kind === 'applied') {
      closeResetPassword();
      setNotice(resetNotice(target));
    } else if (outcome.kind === 'failed') {
      if (outcome.error instanceof ApiError && outcome.error.status === 403) {
        closeResetPassword();
        onForbidden();
      } else {
        setResetError(toDisplayError(outcome.error));
      }
    }
  };

  /** 저장은 이미 끝났다. 전환 목록을 못 읽어도 성공으로 알리고 그 사실만 덧붙인다. */
  const finish = async (user: AdminUser, message: string) => {
    setSaved((prev) => ({ ...prev, [user.id]: user }));
    setLateSaveError(null);
    setNotice(message);
    reloadUsers();
    if (!(await refreshDemoUsers())) {
      setNotice((prev) => (prev === message ? `${message} 전환 목록은 갱신하지 못했습니다. 새로고침하면 반영됩니다.` : prev));
    }
  };

  const saveChange = async (next: UserChange) => {
    if (!managed) return;
    const outcome = await change.run({ userId: managed.id, change: next }, managed.version);
    if (outcome.kind === 'applied') {
      setManaged(null);
      await finish(outcome.result, changeNotice(outcome.result, next));
    } else if (outcome.kind === 'discarded') {
      // 창을 닫거나 사용자를 바꾼 뒤에 저장됐을 수 있다. 전환 목록은 누가 보든 같다.
      await refreshDemoUsers();
    }
  };

  const createUser = async (payload: AdminUserCreate) => {
    const hasPassword = Boolean(payload.initialPassword);
    const outcome = await create.run(payload, 0);
    if (outcome.kind === 'applied') {
      setCreateOpen(false);
      const user = outcome.result;
      const next = hasPassword
        ? '초기 비밀번호로 로그인할 수 있습니다. 첫 로그인 때 본인이 비밀번호를 변경하도록 안내해 주세요.'
        : '아직 비밀번호로 로그인할 수 없습니다. 사용자 목록에서 이 계정의 ‘비밀번호 초기화’를 선택해 설정하세요.';
      await finish(user, `${user.displayName} (${user.login})을(를) 추가했습니다. ${next}${demoHint}`);
    } else if (outcome.kind === 'discarded') {
      await refreshDemoUsers();
    } else if (outcome.kind === 'failed' && outcome.error instanceof ApiError && outcome.error.code === 'DUPLICATE') {
      // 비활성 login과 겹쳤는지 최신 목록으로 알려 준다.
      reloadUsers();
    }
  };

  const listError = toDisplayError(usersQuery.error);

  return (
    <div className="space-y-4" data-testid="admin-users-page">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-carbon-surface-1 border border-carbon-hairline p-3">
        <div className="relative sm:flex-1">
          <Search className="w-4 h-4 text-carbon-ink-muted absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <label htmlFor="admin-user-search" className="sr-only">
            이름이나 login 검색
          </label>
          <input
            id="admin-user-search"
            data-testid="admin-user-search"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="이름이나 login 검색..."
            className="w-full bg-carbon-canvas border border-carbon-hairline pl-9 pr-3 py-2 text-sm text-carbon-ink"
          />
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="상태 필터">
          {STATUS_FILTERS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={statusFilter === value}
              onClick={() => setStatusFilter(value)}
              className={`flex-1 sm:flex-none px-3 py-2 text-xs border ${
                statusFilter === value
                  ? 'bg-carbon-secondary text-carbon-on-fill border-carbon-secondary'
                  : 'bg-carbon-canvas text-carbon-ink border-carbon-hairline hover:bg-carbon-hover-strong'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <Button
          data-testid="admin-user-create-btn"
          onClick={() => {
            setNotice(null);
            setLateSaveError(null);
            setCreateSeq((n) => n + 1);
            setCreateOpen(true);
          }}
        >
          <UserPlus className="w-4 h-4" aria-hidden="true" />
          사용자 추가
        </Button>
      </div>

      <div ref={noticeRef} tabIndex={-1} role="status" data-testid="admin-user-notice">
        {/* 늦게 온 초기화 결과는 다시 연 초기화 창의 결과로 읽히지 않게 그 창을 닫은 뒤에 보인다. */}
        {notice && !resetTarget && (
          <p className="border border-carbon-success border-l-4 bg-carbon-canvas p-3 text-sm leading-6 text-carbon-ink [overflow-wrap:anywhere]">{notice}</p>
        )}
      </div>

      {lateSaveError && (
        <ErrorBanner
          error={lateSaveError}
          onDismiss={() => setLateSaveError(null)}
          onReload={() => {
            setLateSaveError(null);
            reloadUsers();
          }}
        />
      )}

      {listError && (
        <div className="space-y-2">
          <ErrorBanner error={listError} />
          <Button variant="tertiary" size="sm" onClick={reloadUsers} data-testid="admin-users-retry">
            사용자 목록 다시 읽기
          </Button>
        </div>
      )}

      {usersQuery.data ? (
        visible.length === 0 ? (
          <EmptyState title="조건에 맞는 사용자가 없습니다." description="검색어나 상태 선택을 바꿔 보세요." />
        ) : (
          <TableScroll label="사용자 표" className="border border-carbon-hairline bg-carbon-canvas">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                  <th className="py-2.5 px-4 font-semibold">이름</th>
                  <th className="py-2.5 px-4 font-semibold">역할</th>
                  <th className="py-2.5 px-4 font-semibold">상태</th>
                  <th className="py-2.5 px-4 font-semibold text-right">관리</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((u) => (
                  <tr key={u.id} className="border-b border-carbon-hairline hover:bg-carbon-hover" data-testid={`admin-user-row-${u.login}`}>
                    <td className="cell-name py-3 px-4">
                      <div className="font-medium text-carbon-ink">
                        {u.displayName}
                        {u.id === me.id && <span className="ml-2 text-[11px] text-carbon-accent border border-carbon-accent px-1">나</span>}
                      </div>
                      <div className="font-mono-num text-xs text-carbon-ink-muted">{u.login}</div>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">{SYSTEM_ROLE_LABELS[u.systemRole]}</td>
                    <td className="py-3 px-4">
                      <ActiveBadge active={u.active} />
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5 flex-nowrap">
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={`${u.displayName} (${u.login}) 비밀번호 초기화`}
                          data-testid={`admin-user-reset-password-${u.login}`}
                          onClick={() => openResetPassword(u)}
                        >
                          <KeyRound className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          비밀번호 초기화
                        </Button>
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={`${u.displayName} (${u.login}) 관리`}
                          data-testid={`admin-user-manage-${u.login}`}
                          onClick={() => openManage(u)}
                        >
                          관리
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )
      ) : (
        usersQuery.status === 'loading' && <LoadingState label="사용자 목록을 불러오는 중입니다..." />
      )}

      {createOpen && (
        <UserCreateModal
          users={users}
          demoAvailable={demoAvailable}
          pending={create.pending}
          error={create.error}
          onCreate={(payload) => void createUser(payload)}
          onDismissError={create.clearError}
          onClose={() => setCreateOpen(false)}
        />
      )}
      {managed && (
        <UserManageModal
          key={managed.id}
          user={managed}
          isSelf={managed.id === me.id}
          pending={change.pending}
          error={change.error}
          loadingLatest={latestWanted && usersQuery.status !== 'error'}
          latestError={latestWanted ? usersQuery.error : null}
          onSave={(next) => void saveChange(next)}
          onLoadLatest={() => {
            setLatestWanted(true);
            reloadUsers();
          }}
          onDismissError={clearChangeError}
          onClose={closeManage}
          onForbidden={onForbidden}
        />
      )}
      {resetTarget && (
        <Modal
          open
          title="비밀번호 초기화"
          subtitle={`${resetTarget.displayName} (${resetTarget.login})의 새 비밀번호를 설정합니다. 저장 시 기존 활성 세션은 즉시 종료됩니다.`}
          onClose={closeResetPassword}
          maxWidthClass="max-w-md"
          testId="admin-password-reset-modal"
        >
          <form onSubmit={(e) => void submitResetPassword(e)} className="space-y-4" noValidate>
            <ErrorBanner error={resetError} onDismiss={() => setResetError(null)} />
            <div>
              <label htmlFor="admin-reset-password-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                새 비밀번호 *
              </label>
              <input
                id="admin-reset-password-input"
                data-testid="admin-reset-password-input"
                type="password"
                autoComplete="new-password"
                disabled={reset.pending}
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
                aria-describedby="admin-reset-password-help"
                className="carbon-input"
              />
              <p id="admin-reset-password-help" className="mt-2 text-xs leading-5 text-carbon-ink-muted">
                {PASSWORD_POLICY_HELP}로 설정하세요. 다음 로그인 때 본인이 비밀번호를 변경하도록 안내합니다.{demoHint}
              </p>
            </div>
            <div>
              <label htmlFor="admin-reset-password-confirm" className="block text-xs font-semibold text-carbon-ink mb-1">
                새 비밀번호 확인 *
              </label>
              <input
                id="admin-reset-password-confirm"
                data-testid="admin-reset-password-confirm"
                aria-describedby="admin-reset-password-help"
                type="password"
                autoComplete="new-password"
                disabled={reset.pending}
                value={resetConfirm}
                onChange={(e) => setResetConfirm(e.target.value)}
                className="carbon-input"
              />
            </div>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2 border-t border-carbon-hairline">
              <Button variant="tertiary" size="sm" onClick={closeResetPassword} disabled={reset.pending}>
                취소
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={reset.pending}
                data-testid="admin-reset-password-submit"
              >
                {reset.pending ? '초기화 중...' : '비밀번호 초기화'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
};
