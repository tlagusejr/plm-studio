import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, RefreshCw, Settings, Users } from 'lucide-react';
import { PDM_OWNER_CHANGE_RULE_LABELS, PDM_ROLE_LABELS, formatUtcDateTime } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  PdmDeletedResult,
  PdmMember,
  PdmMemberPut,
  PdmOwnerChangeRule,
  PdmOwnerChangeRulePut,
  PdmRole,
  PdmScope,
  PdmScopeCreate,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, type ScopedQuery } from '../../../hooks';
import { isStaleVersion, toDisplayError, validateRequiredText } from './pdmHelpers';
import { isReadDenial } from '../change/ecnReadAccess';
import { PdmOwnerChange } from './PdmOwnerChange';
import { PdmReadError, PdmReadNote } from './PdmReadError';
import { useHideDenied } from './useHideDenied';
import type { PdmScopeState } from './usePdmScope';
import { useSavedUnread } from './useSavedUnread';

const ROLE_OPTIONS: PdmRole[] = ['MANAGER', 'EDITOR', 'APPROVER', 'VIEWER'];
const RULE_SELECT_ID = 'pdm-owner-change-rule';
const MEMBER_RELOAD_ID = 'pdm-member-reload-btn';
const MEMBERS_TAB_ID = 'pdm-scope-tab-members';
const SCOPE_RELOAD_ID = 'pdm-owner-change-rule-scope-reload';
const RULE_OPTIONS: PdmOwnerChangeRule[] = ['MANAGER_ONLY', 'MANAGER_AND_OWNER'];

/**
 * 헤더가 범위를 다시 읽어(범위 새로고침·멤버 변경) 목록보다 새 버전을 알게 되면 목록도 다시 조회한다.
 * 만들기 창은 목록의 scopeVersion을 If-Match로 보내므로 목록이 뒤처지면 계속 거절된다.
 */
export function useReloadListBehindScope(
  scope: PdmScope,
  listQuery: Pick<ScopedQuery<{ scopeVersion: number }>, 'data' | 'reload'>,
): void {
  const listVersion = listQuery.data?.scopeVersion;
  useEffect(() => {
    if (listVersion !== undefined && listVersion < scope.scopeVersion) void listQuery.reload();
    // scope는 범위를 다시 읽을 때마다 새 객체다. 앞선 목록 재조회가 실패했어도 새로고침이 다시 시도한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, listVersion]);
}

export const PdmScopeHeader: React.FC<{
  scopeState: PdmScopeState;
  title: string;
  description?: string;
  /** 설명만 화면 언어로 번역했을 때 그 언어. */
  descriptionLang?: string;
  children?: React.ReactNode;
}> = ({ scopeState, title, description, descriptionLang, children }) => {
  const { sessionEpoch } = useSession();
  const [createOpen, setCreateOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);

  useEffect(() => {
    setCreateOpen(false);
    setManageOpen(false);
  }, [sessionEpoch]);

  const { scope, scopes } = scopeState;

  return (
    <div className="space-y-4" data-testid="pdm-scope-header">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-4">
        <div>
          <p className="text-xs text-carbon-ink-muted">PDM · 제품 데이터 관리</p>
          <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">{title}</h1>
          {description && <p lang={descriptionLang} className="text-xs text-carbon-ink-muted mt-1 max-w-3xl">{description}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="pdm-scope-select" className="text-xs text-carbon-ink-muted">
            PDM 범위
          </label>
          <select
            id="pdm-scope-select"
            data-testid="pdm-scope-select"
            aria-label="PDM 범위 선택"
            value={scope?.id ?? ''}
            disabled={scopes.length === 0}
            onChange={(e) => scopeState.selectScope(e.target.value)}
            className="h-8 bg-carbon-surface-1 border border-carbon-hairline-control px-2 text-xs text-carbon-ink max-w-[260px]"
          >
            {scopes.length === 0 && (
              <option value="">
                {scopeState.query.data !== null
                  ? '접근 가능한 범위 없음'
                  : scopeState.query.status === 'error'
                    ? '범위를 불러오지 못함'
                    : '불러오는 중...'}
              </option>
            )}
            {scopes.map((item) => (
              <option key={item.id} value={item.id}>
                {item.code} — {item.name}
                {item.myRole ? ` (${item.myRole})` : ''}
              </option>
            ))}
          </select>
          <Button
            variant="tertiary"
            size="sm"
            data-testid="pdm-scope-refresh-btn"
            onClick={() => void scopeState.reloadScopes()}
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            범위 새로고침
          </Button>
          <Button
            variant="tertiary"
            size="sm"
            data-testid="pdm-open-create-scope-btn"
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            새 범위
          </Button>
          {scope && (
            <Button
              variant="tertiary"
              size="sm"
              data-testid="pdm-open-manage-scope-btn"
              onClick={() => {
                setManageOpen(true);
                // 다른 화면의 쓰기는 범위 목록을 갱신하지 않는다. 창의 규칙과 버전을 새로 받는다.
                void scopeState.reloadScopes();
              }}
            >
              <Settings className="w-3.5 h-3.5" aria-hidden="true" />
              멤버·감사
            </Button>
          )}
        </div>
      </div>

      {scope && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-carbon-ink-muted" data-testid="pdm-scope-summary">
          <span className="font-mono-num">{scope.code}</span>
          <span aria-hidden="true">·</span>
          <span>{scope.name}</span>
          <span aria-hidden="true">·</span>
          <StatusBadge
            tone={scope.myRole === 'MANAGER' ? 'info' : scope.myRole ? 'neutral' : 'warning'}
            label={scope.myRole ? PDM_ROLE_LABELS[scope.myRole] : 'ADMIN 읽기 전용'}
          />
          <span className="font-mono-num">v{scope.scopeVersion}</span>
        </div>
      )}

      <PdmReadError
        query={{ ...scopeState.query, reload: scopeState.reloadScopes }}
        stale={isReadDenial(scopeState.query.error) ? null : '범위를 새로 불러오지 못했습니다. 역할과 버전이 최신이 아닐 수 있습니다.'}
      />

      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}

      <CreateScopeModal
        key={sessionEpoch}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scopeState={scopeState}
      />
      {scope && (
        <ScopeMembersModal
          open={manageOpen}
          onClose={() => setManageOpen(false)}
          scope={scope}
          scopeStatus={scopeState.query.status}
          scopeError={scopeState.query.error}
          onChanged={() => void scopeState.reloadScopes()}
        />
      )}
    </div>
  );
};

const CreateScopeModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scopeState: PdmScopeState;
}> = ({ open, onClose, scopeState }) => {
  const { hasUnsaved } = useUnsavedChanges();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const create = useScopedMutation<PdmScopeCreate, PdmScope>({
    scopeId: null,
    targetId: 'pdm-scope-create',
    send: (payload, _version, ctx) => pdmApi.createScope(payload, ctx),
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const codeError = validateRequiredText(code, '범위 코드', 64);
    const nameError = validateRequiredText(name, '범위 이름', 200);
    if (codeError || nameError) {
      setFormError(codeError ?? nameError);
      return;
    }
    const outcome = await create.run({ code: code.trim(), name: name.trim() }, 0);
    if (outcome.kind === 'applied') {
      setCode('');
      setName('');
      onClose();
      await scopeState.reloadScopes();
      if (!hasUnsaved()) scopeState.selectScope(outcome.result.id);
    }
  };

  return (
    <Modal open={open} title="PDM 범위 만들기" onClose={onClose} testId="pdm-create-scope-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error)} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-scope-code-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            범위 코드
          </label>
          <input
            id="pdm-scope-code-input"
            data-testid="pdm-scope-code-input"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="carbon-input"
            placeholder="예: PDM-002"
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="pdm-scope-name-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            범위 이름
          </label>
          <input
            id="pdm-scope-name-input"
            data-testid="pdm-scope-name-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="carbon-input"
            placeholder="예: 양산 제품 데이터"
            autoComplete="off"
          />
        </div>
        <p className="text-xs text-carbon-ink-muted">범위를 만든 사용자가 소유 MANAGER가 되며 이후 멤버를 초대할 수 있습니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" size="md" type="submit" disabled={create.pending} data-testid="pdm-create-scope-submit">
            {create.pending ? '만드는 중...' : '범위 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

const ScopeMembersModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  /** 규칙과 If-Match는 범위 조회의 값이다. ready일 때만 규칙을 바꾼다. */
  scopeStatus: ScopedQuery<unknown>['status'];
  scopeError: unknown;
  onChanged: () => void;
}> = ({ open, onClose, scope, scopeStatus, scopeError, onChanged }) => {
  const { currentUser, demoUsers, refreshDemoUsers, userDisplayName, sessionEpoch } = useSession();
  const [tab, setTab] = useState<'members' | 'audit'>('members');
  const [newUserId, setNewUserId] = useState('');
  const [newRole, setNewRole] = useState<PdmRole>('EDITOR');
  const [formError, setFormError] = useState<string | null>(null);
  /** 고르기만 한 규칙. 저장 버튼을 눌러야 보낸다. */
  const [ruleDraft, setRuleDraft] = useState<PdmOwnerChangeRule | null>(null);

  useEffect(() => {
    setRuleDraft(null);
  }, [open, scope.id, scope.ownerChangeRule, sessionEpoch]);

  /** 저장한 규칙은 범위를 다시 읽을 때까지만 보여 준다. 그사이 다른 관리자가 되돌렸으면 위의 값들은 저장 전과 같다. */
  const ruleSavedRef = useRef(false);
  useEffect(() => {
    // scope는 범위를 다시 읽을 때마다 새 객체다.
    if (!ruleSavedRef.current) return;
    ruleSavedRef.current = false;
    setRuleDraft(null);
  }, [scope]);

  const memberLoginLabel = (userId: string): string => {
    const active = demoUsers.find((u) => u.id === userId);
    if (active) return active.login;
    if (currentUser?.id === userId) return currentUser.login;
    const resolved = userDisplayName(userId);
    const match = /\(([^()]+)\)$/.exec(resolved);
    return match ? match[1] : userId.slice(0, 8);
  };

  /** 저장하는 동안 잠긴 입력에서 빠진 초점을 돌려줄 요소의 id와 원래 트리거 요소. */
  const [focusRequest, setFocusRequest] = useState<{ id: string; from: Element | null } | null>(null);
  const requestFocus = (id: string, from: Element | null = document.activeElement) => setFocusRequest({ id, from });
  useEffect(() => {
    if (focusRequest === null) return;
    const { id: focusId, from } = focusRequest;
    let target = document.getElementById(focusId);
    if (focusId === RULE_SELECT_ID) {
      if (target?.matches(':disabled')) {
        // 아직 잠겨 있으면 풀리는 렌더에서 다시 확인한다. 규칙은 범위를 읽지 못하면 풀리지 않으므로 다시 조회 버튼으로 보낸다.
        if (scopeStatus !== 'error') return;
        target = document.getElementById(SCOPE_RELOAD_ID);
      }
    } else {
      const busy =
        putMember.pending ||
        deleteMember.pending ||
        membersQuery.status === 'loading' ||
        membersQuery.status === 'refreshing';
      if (busy) return;
      if (!target || target.matches(':disabled')) {
        target =
          (membersQuery.status === 'error' ? document.getElementById(MEMBER_RELOAD_ID) : null) ??
          document.getElementById('pdm-add-member-user') ??
          document.getElementById(MEMBERS_TAB_ID);
      }
    }
    const active = document.activeElement;
    // 그동안 사용자가 다른 입력으로 옮겼으면 뺏지 않는다.
    if (!active || active === document.body || active.matches(':disabled') || active === from) target?.focus();
    setFocusRequest(null);
  });

  useEffect(() => {
    setTab('members');
    setNewUserId('');
    setFormError(null);
    setFocusRequest(null);
  }, [scope.id, sessionEpoch]);

  const loadedMembers = useScopedQuery({
    scopeId: scope.id,
    targetId: 'scope-members',
    enabled: open,
    load: (ctx) => pdmApi.listScopeMembers(scope.id, ctx),
  });
  const membersQuery = useHideDenied(loadedMembers);
  const auditQuery = useHideDenied(useScopedQuery({
    scopeId: scope.id,
    targetId: 'scope-audit',
    enabled: open && tab === 'audit',
    load: (ctx) => pdmApi.listScopeAudit(scope.id, ctx),
  }));

  const putMember = useScopedMutation<{ userId: string; payload: PdmMemberPut }, PdmWriteResponse<PdmMember>>({
    scopeId: scope.id,
    targetId: 'scope-member-put',
    send: (input, version, ctx) => pdmApi.putScopeMember(scope.id, input.userId, input.payload, version, ctx),
  });
  const deleteMember = useScopedMutation<string, PdmWriteResponse<PdmDeletedResult>>({
    scopeId: scope.id,
    targetId: 'scope-member-delete',
    send: (userId, version, ctx) => pdmApi.deleteScopeMember(scope.id, userId, version, ctx),
  });

  const putRule = useScopedMutation<PdmOwnerChangeRulePut, PdmWriteResponse<PdmScope>>({
    scopeId: scope.id,
    targetId: 'scope-owner-change-rule-put',
    send: (payload, version, ctx) => pdmApi.putOwnerChangeRule(scope.id, payload, version, ctx),
  });

  const rule = scope.ownerChangeRule ?? 'MANAGER_AND_OWNER';
  const selectedRule = ruleDraft ?? rule;
  /** 저장한 멤버 변경. 다시 읽을 때까지 옛 역할이나 해제한 멤버를 지금 값처럼 보이지 않는다. role이 null이면 해제다. */
  const {
    unread: savedUnread,
    change: savedMember,
    markSaved,
  } = useSavedUnread<{ userId: string; role: PdmRole | null }>(loadedMembers);
  const members = (membersQuery.data?.items ?? []).flatMap((m) =>
    m.userId !== savedMember?.userId ? [m] : savedMember.role === null ? [] : [{ ...m, role: savedMember.role }],
  );
  const manager = scope.myRole === 'MANAGER';
  const candidates = useMemo(
    () => demoUsers.filter((u) => !members.some((m) => m.userId === u.id)),
    [demoUsers, members],
  );
  const selectedUserId = candidates.some((u) => u.id === newUserId) ? newUserId : '';

  useEffect(() => {
    if (newUserId && membersQuery.status === 'ready' && !putMember.pending && !candidates.some((u) => u.id === newUserId)) {
      setNewUserId('');
    }
  }, [newUserId, candidates, membersQuery.status, putMember.pending]);

  const clearMemberErrors = () => {
    setFormError(null);
    putMember.clearError();
    deleteMember.clearError();
    putRule.clearError();
  };
  const reloadMembers = () => {
    clearMemberErrors();
    void membersQuery.reload();
    onChanged();
  };
  /** 버전 충돌이면 목록과 버전만 새로 받는다. 거절된 변경은 다시 보내지 않고 안내를 남긴다. */
  const refreshIfStale = async (error: unknown) => {
    if (!isStaleVersion(error)) return;
    onChanged();
    await membersQuery.reload();
  };

  const saveMember = async (
    userId: string,
    role: PdmRole,
    focusAfter: string,
  ): Promise<'applied' | 'failed' | 'ignored'> => {
    clearMemberErrors();
    const version = membersQuery.data?.scopeVersion;
    if (version === undefined) return 'ignored';
    const trigger = document.activeElement;
    const outcome = await putMember.run({ userId, payload: { role } }, version);
    if (outcome.kind === 'applied') {
      requestFocus(focusAfter, trigger);
      markSaved({ userId, role });
      await membersQuery.reload();
      if (auditQuery.status !== 'idle') await auditQuery.reload();
      onChanged();
      return 'applied';
    } else if (outcome.kind === 'failed') {
      requestFocus(focusAfter, trigger);
      await refreshIfStale(outcome.error);
      return 'failed';
    }
    return 'ignored';
  };

  const removeMember = async (userId: string) => {
    clearMemberErrors();
    const version = membersQuery.data?.scopeVersion;
    if (version === undefined) return;
    const trigger = document.activeElement;
    const editableMembers = members.filter((m) => m.userId !== scope.ownerId);
    const idx = editableMembers.findIndex((m) => m.userId === userId);
    const adjacent = idx >= 0 ? (editableMembers[idx + 1] ?? editableMembers[idx - 1]) : undefined;
    const focusAfterRemove = adjacent ? `pdm-member-role-${adjacent.userId}` : 'pdm-add-member-user';
    const outcome = await deleteMember.run(userId, version);
    if (outcome.kind === 'applied') {
      requestFocus(focusAfterRemove, trigger);
      markSaved({ userId, role: null });
      await membersQuery.reload();
      if (auditQuery.status !== 'idle') await auditQuery.reload();
      onChanged();
    } else if (outcome.kind === 'failed') {
      requestFocus(`pdm-member-remove-${userId}`, trigger);
      await refreshIfStale(outcome.error);
    }
  };

  const saveRule = async () => {
    clearMemberErrors();
    const trigger = document.activeElement;
    // 멤버 목록의 버전이 아니라 화면의 규칙과 함께 받은 범위 버전이다. 못 본 규칙을 덮어쓰지 않는다.
    const outcome = await putRule.run({ rule: selectedRule }, scope.scopeVersion);
    if (outcome.kind === 'applied') {
      requestFocus(RULE_SELECT_ID, trigger);
      // 범위부터 다시 읽어 그동안 규칙을 막는다.
      ruleSavedRef.current = true;
      markSaved();
      onChanged();
      await membersQuery.reload();
      if (auditQuery.status !== 'idle') await auditQuery.reload();
    } else if (outcome.kind === 'failed') {
      requestFocus(RULE_SELECT_ID, trigger);
      await refreshIfStale(outcome.error);
    }
  };

  const addMember = async () => {
    if (!selectedUserId) {
      setFormError('추가할 사용자를 선택하세요.');
      return;
    }
    const targetUserId = selectedUserId;
    const kind = await saveMember(targetUserId, newRole, 'pdm-add-member-user');
    if (kind === 'applied') {
      setNewUserId((cur) => (cur === targetUserId ? '' : cur));
    } else if (kind === 'failed') {
      void refreshDemoUsers();
    }
  };

  return (
    <Modal
      open={open}
      title={`범위 멤버·감사 — ${scope.code}`}
      subtitle={scope.name}
      onClose={() => {
        clearMemberErrors();
        onClose();
      }}
      maxWidthClass="max-w-3xl"
      testId="pdm-scope-manage-modal"
    >
      <div className="flex border-b border-carbon-hairline" role="tablist" aria-label="범위 관리 구분">
        {(
          [
            { key: 'members', label: '멤버' },
            { key: 'audit', label: '감사 기록' },
          ] as const
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            id={`pdm-scope-tab-${item.key}`}
            aria-selected={tab === item.key}
            data-testid={`pdm-scope-tab-${item.key}`}
            onClick={() => setTab(item.key)}
            className={`px-4 py-2 text-xs border-b-2 ${
              tab === item.key
                ? 'border-b-carbon-accent text-carbon-ink font-semibold'
                : 'border-b-transparent text-carbon-ink-muted hover:text-carbon-ink'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'members' ? (
        <div className="space-y-4">
          <PdmReadNote query={membersQuery} failed="멤버 목록을 불러오지 못했습니다." saved={savedUnread} />
          <ErrorBanner error={toDisplayError(membersQuery.error)} />
          {membersQuery.error !== null && !isStaleVersion(putMember.error || deleteMember.error || putRule.error) && (
            <Button
              variant="tertiary"
              size="sm"
              id={MEMBER_RELOAD_ID}
              data-testid="pdm-member-reload-btn"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.repeat) e.preventDefault();
              }}
              onClick={() => {
                requestFocus(MEMBER_RELOAD_ID);
                reloadMembers();
              }}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              멤버 다시 조회
            </Button>
          )}
          <ErrorBanner
            error={toDisplayError(putMember.error || deleteMember.error || putRule.error)}
            onReload={reloadMembers}
            onDismiss={clearMemberErrors}
          />
          {scopeStatus === 'error' && <ErrorBanner error={toDisplayError(scopeError)} />}
          {formError && (
            <p role="alert" className="text-xs text-carbon-error">
              {formError}
            </p>
          )}
          {membersQuery.status === 'loading' ? (
            <LoadingState label="멤버를 불러오는 중입니다..." />
          ) : membersQuery.data === null ? null : members.length === 0 ? (
            <EmptyState title="등록된 멤버가 없습니다." />
          ) : (
            <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-member-list">
              {members.map((member) => {
                const isOwner = member.userId === scope.ownerId;
                const saving = putMember.pending || deleteMember.pending;
                return (
                  <li key={member.userId} className="p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-carbon-ink">
                        {member.displayName}
                        {member.userId === currentUser?.id && <span className="text-xs text-carbon-ink-muted"> (나)</span>}
                      </p>
                      <p className="text-xs text-carbon-ink-muted font-mono-num">{memberLoginLabel(member.userId)}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {isOwner && <StatusBadge tone="info" label="소유자" />}
                      {manager ? (
                        <>
                          <label htmlFor={`pdm-member-role-${member.userId}`} className="sr-only">
                            {member.displayName} 역할
                          </label>
                          <select
                            id={`pdm-member-role-${member.userId}`}
                            data-testid={`pdm-member-role-${member.userId}`}
                            value={member.role}
                            disabled={isOwner || saving || membersQuery.status !== 'ready'}
                            title={isOwner ? '범위 소유자는 MANAGER로 고정됩니다.' : undefined}
                            onChange={(e) => void saveMember(member.userId, e.target.value as PdmRole, e.target.id)}
                            className="h-8 bg-carbon-surface-1 border border-carbon-hairline-control px-2 text-xs"
                          >
                            {ROLE_OPTIONS.map((role) => (
                              <option key={role} value={role}>
                                {PDM_ROLE_LABELS[role]}
                              </option>
                            ))}
                          </select>
                          <Button
                            id={`pdm-member-remove-${member.userId}`}
                            variant="danger"
                            size="sm"
                            disabled={isOwner || saving || membersQuery.status !== 'ready'}
                            disabledReason={isOwner ? '범위 소유자는 해제할 수 없습니다.' : undefined}
                            data-testid={`pdm-member-remove-${member.userId}`}
                            onClick={() => void removeMember(member.userId)}
                          >
                            해제
                          </Button>
                        </>
                      ) : (
                        <StatusBadge tone="neutral" label={PDM_ROLE_LABELS[member.role]} />
                      )}
                    </div>
                    {isOwner && membersQuery.data && (
                      <PdmOwnerChange
                        scoped={scope}
                        entityType="SCOPE"
                        entityId={scope.id}
                        ownerId={scope.ownerId}
                        version={membersQuery.data.scopeVersion}
                        inline
                        onLateScopeChange={() => {
                          onChanged();
                          void membersQuery.reload();
                        }}
                        onChanged={async (saved) => {
                          if (saved) markSaved();
                          onChanged();
                          await membersQuery.reload();
                          if (auditQuery.status !== 'idle') await auditQuery.reload();
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {manager ? (
            <div className="border border-carbon-hairline p-3 space-y-2">
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label htmlFor="pdm-owner-change-rule" className="block text-xs font-semibold text-carbon-ink mb-1">
                    소유자 변경 권한
                  </label>
                  <select
                    id={RULE_SELECT_ID}
                    data-testid="pdm-owner-change-rule"
                    aria-describedby="pdm-owner-change-rule-help"
                    value={selectedRule}
                    disabled={scopeStatus !== 'ready' || putRule.pending}
                    onChange={(e) => setRuleDraft(e.target.value as PdmOwnerChangeRule)}
                    className="h-8 bg-carbon-surface-1 border border-carbon-hairline-control px-2 text-xs"
                  >
                    {RULE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {PDM_OWNER_CHANGE_RULE_LABELS[option]}
                      </option>
                    ))}
                  </select>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="pdm-owner-change-rule-save"
                  disabled={selectedRule === rule || scopeStatus !== 'ready' || putRule.pending}
                  onClick={() => void saveRule()}
                >
                  {putRule.pending ? '저장 중...' : '규칙 저장'}
                </Button>
                {scopeStatus === 'error' && (
                  <Button
                    variant="tertiary"
                    size="sm"
                    id={SCOPE_RELOAD_ID}
                    onClick={() => {
                      requestFocus(RULE_SELECT_ID);
                      onChanged();
                    }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    범위 다시 조회
                  </Button>
                )}
              </div>
              <p id="pdm-owner-change-rule-help" className="text-[11px] text-carbon-ink-muted">
                관리자만으로 바꾸면 편집자는 자기가 소유한 품목·BOM·문서·ECO·ECR도 넘길 수 없습니다.
              </p>
            </div>
          ) : (
            <div className="text-xs text-carbon-ink-muted" data-testid="pdm-owner-change-rule-readonly">
              <p>소유자 변경 권한: {PDM_OWNER_CHANGE_RULE_LABELS[rule]}</p>
              <p>규칙은 MANAGER만 바꿀 수 있습니다.</p>
            </div>
          )}

          {manager ? (
            <div className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2">
              <p className="text-xs font-semibold text-carbon-ink">멤버 추가·역할 변경</p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[180px] flex-1">
                  <label htmlFor="pdm-add-member-user" className="block text-xs text-carbon-ink-muted mb-1">
                    사용자
                  </label>
                  <select
                    id="pdm-add-member-user"
                    data-testid="pdm-add-member-user"
                    value={selectedUserId}
                    onChange={(e) => setNewUserId(e.target.value)}
                    className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
                  >
                    <option value="">사용자 선택</option>
                    {candidates.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.displayName} ({user.login})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="pdm-add-member-role" className="block text-xs text-carbon-ink-muted mb-1">
                    역할
                  </label>
                  <select
                    id="pdm-add-member-role"
                    data-testid="pdm-add-member-role"
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as PdmRole)}
                    className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
                  >
                    {ROLE_OPTIONS.map((role) => (
                      <option key={role} value={role}>
                        {PDM_ROLE_LABELS[role]}
                      </option>
                    ))}
                  </select>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={putMember.pending || deleteMember.pending || !selectedUserId || membersQuery.status !== 'ready'}
                  data-testid="pdm-add-member-submit"
                  onClick={() => void addMember()}
                >
                  <Users className="w-3.5 h-3.5" aria-hidden="true" />
                  {putMember.pending ? '저장 중...' : '추가'}
                </Button>
              </div>
              <p className="text-[11px] text-carbon-ink-muted">
                남은 초안·체크아웃·대기 결재가 있는 멤버는 해제하거나 편집 권한 없는 역할로 바꿀 수 없습니다(409).
              </p>
            </div>
          ) : (
            <p className="text-xs text-carbon-ink-muted">멤버 변경은 MANAGER만 할 수 있습니다.</p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <PdmReadError query={auditQuery} failed="감사 기록을 불러오지 못했습니다." />
          {auditQuery.status === 'loading' ? (
            <LoadingState label="감사 기록을 불러오는 중입니다..." />
          ) : auditQuery.data === null ? null : auditQuery.data.items.length === 0 ? (
            <EmptyState title="감사 기록이 없습니다." />
          ) : (
            <TableScroll label="범위 감사 기록 표" className="border border-carbon-hairline" data-testid="pdm-audit-list">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                    <th className="py-2 px-3 font-semibold">동작</th>
                    <th className="py-2 px-3 font-semibold">행위자</th>
                    <th className="py-2 px-3 font-semibold">대상</th>
                    <th className="py-2 px-3 font-semibold">상태</th>
                    <th className="py-2 px-3 font-semibold">시각</th>
                  </tr>
                </thead>
                <tbody>
                  {auditQuery.data?.items.map((record) => (
                    <tr key={record.id} className="border-b border-carbon-hairline align-top">
                      <td className="py-2 px-3 font-mono-num">{record.action}</td>
                      <td className="py-2 px-3">{userDisplayName(record.actorId)}</td>
                      <td className="py-2 px-3 font-mono-num">
                        {record.subjectRef.module}/{record.subjectRef.entityType}/
                        {record.subjectRef.entityId.slice(0, 8)}
                      </td>
                      <td className="py-2 px-3">
                        {record.beforeState ?? '—'} → {record.afterState ?? '—'}
                      </td>
                      <td className="py-2 px-3 font-mono-num">{formatUtcDateTime(record.occurredAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </div>
      )}
    </Modal>
  );
};
