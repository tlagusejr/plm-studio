import React from 'react';
import { adminApi } from '../../api/admin';
import { formatUtcDateTime, SYSTEM_ROLE_LABELS } from '../../api/labels';
import type { AdminAuditList, AdminUserList, Audit } from '../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, TableScroll } from '../../components/CarbonUI';
import { useVisibleRows } from '../../context/PublicSettingsContext';
import { useSession } from '../../context/SessionContext';
import { useScopedQuery } from '../../hooks';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { useForbidden } from './useForbidden';

const roleLabel = (role: string | null): string =>
  role === 'ADMIN' || role === 'USER' ? SYSTEM_ROLE_LABELS[role] : (role ?? '—');

const CODE_ACTIONS: Record<string, string> = {
  CODE_GROUP_CREATED: '코드 그룹 추가',
  CODE_GROUP_UPDATED: '코드 그룹 수정',
  CODE_GROUP_DEACTIVATED: '코드 그룹 비활성화',
  CODE_GROUP_REACTIVATED: '코드 그룹 재활성화',
  CODE_ITEM_CREATED: '코드 항목 추가',
  CODE_ITEM_UPDATED: '코드 항목 수정',
  CODE_ITEM_DEACTIVATED: '코드 항목 비활성화',
  CODE_ITEM_REACTIVATED: '코드 항목 재활성화',
};

const NUMBERING_ACTIONS: Record<string, string> = {
  NUMBERING_RULE_CREATED: '채번 규칙 추가',
  NUMBERING_RULE_UPDATED: '채번 규칙 수정',
  NUMBERING_RULE_DEACTIVATED: '채번 규칙 비활성화',
  NUMBERING_RULE_REACTIVATED: '채번 규칙 재활성화',
};
const NUMBERING_TARGETS: Record<string, string> = { PART: '품목', DOCUMENT: '문서', ECR: 'ECR', ECO: 'ECO' };

/** 서버는 입력 원문 없이 `PART, GLOBAL, active=true, v0`처럼 대상과 적용 범위만 남긴다. */
function numberingRuleOf({ afterState, subjectRef }: Audit): string {
  const parsed = /^(\w+), (GLOBAL|SCOPE),/.exec(afterState ?? '');
  if (!parsed) return `채번 규칙 (${subjectRef.entityId})`;
  return `채번 규칙 (${NUMBERING_TARGETS[parsed[1]] ?? parsed[1]}, ${parsed[2] === 'GLOBAL' ? '전역' : '범위별'})`;
}

function describe({ action, beforeState, afterState }: Audit): string {
  if (Object.hasOwn(CODE_ACTIONS, action)) return CODE_ACTIONS[action];
  if (Object.hasOwn(NUMBERING_ACTIONS, action)) return NUMBERING_ACTIONS[action];
  switch (action) {
    case 'USER_CREATED': {
      const created = /^login=(.*), role=(.*)$/.exec(afterState ?? '');
      return created ? `사용자 추가: login ${created[1]}, 역할 ${roleLabel(created[2])}` : `사용자 추가: ${afterState ?? '—'}`;
    }
    case 'AUTH_INITIAL_PASSWORD_SET':
      return '초기 비밀번호 부여';
    case 'AUTH_PASSWORD_RESET':
      return '관리자 비밀번호 초기화';
    case 'USER_ROLE_CHANGED':
      return `역할 변경: ${roleLabel(beforeState)} → ${roleLabel(afterState)}`;
    case 'USER_DEACTIVATED':
      return '비활성화';
    case 'USER_REACTIVATED':
      return '재활성화';
    case 'SETTING_UPDATED':
      return `설정 변경: ${beforeState || '빈 값'} → ${afterState || '빈 값'}`;
    case 'CACHE_EVICT':
      return afterState ? `캐시 초기화 (${afterState.replace(/^caches=/, '')})` : '캐시 초기화';
    case 'CACHE_EVICT_ALL':
      return '전체 캐시 초기화';
    case 'CACHE_WARMUP':
    case 'CACHE_WARMUP_ALL': {
      const prefix = action === 'CACHE_WARMUP_ALL' ? '전체 캐시 워밍업' : '캐시 워밍업';
      const parsed = /^warmed=(\d+),\s*failed=(\d+),\s*skipped=(\d+),\s*loaded=(\d+)$/.exec(afterState ?? '');
      if (parsed) {
        return `${prefix}: 성공 ${parsed[1]}개, 실패 ${parsed[2]}개, 건너뜀 ${parsed[3]}개, 적재 ${parsed[4]}건`;
      }
      return afterState ? `${prefix} (${afterState})` : prefix;
    }
    default:
      // 모르는 action은 숨기지 않고 받은 그대로 보여 준다.
      return beforeState || afterState ? `${action}: ${beforeState ?? '—'} → ${afterState ?? '—'}` : action;
  }
}

export const AdminAuditPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const { userDisplayName } = useSession();
  const auditQuery = useScopedQuery<AdminAuditList>({ scopeId: null, targetId: 'admin-audit', load: adminApi.listAudit });
  const usersQuery = useScopedQuery<AdminUserList>({ scopeId: null, targetId: 'admin-audit-users', load: adminApi.listUsers });
  useForbidden(onForbidden, auditQuery.error, usersQuery.error);

  const nameOf = (userId: string) => {
    const user = usersQuery.data?.items.find((u) => u.id === userId);
    return user ? `${user.displayName} (${user.login})` : userDisplayName(userId);
  };
  const targetOf = (audit: Audit) => {
    if (audit.subjectRef.entityType === 'CODE_GROUP') return `코드 그룹 (${audit.subjectRef.entityId})`;
    if (audit.subjectRef.entityType === 'CODE_ITEM') {
      return `코드 항목 (${audit.afterState?.split(',')[0] || audit.subjectRef.entityId})`;
    }
    if (audit.subjectRef.entityType === 'SETTING') return `시스템 설정 (${audit.subjectRef.entityId})`;
    if (audit.subjectRef.entityType === 'NUMBERING_RULE') return numberingRuleOf(audit);
    if (audit.subjectRef.entityType === 'CACHE') {
      return audit.subjectRef.entityId === 'ALL' ? '캐시 전체 (ALL)' : `캐시 (${audit.subjectRef.entityId})`;
    }
    return nameOf(audit.subjectRef.entityId);
  };
  const loading = auditQuery.status === 'loading' || usersQuery.status === 'loading';
  const items = auditQuery.data?.items;
  const { listRef, visibleCount, showMore } = useVisibleRows<HTMLTableSectionElement>();

  return (
    <div className="space-y-4" data-testid="admin-audit-page">
      <p className="text-xs text-[#525252]">최근 200건</p>
      {auditQuery.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toDisplayError(auditQuery.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void auditQuery.reload()}>
            변경 기록 다시 읽기
          </Button>
        </div>
      )}
      {usersQuery.error !== null && (
        <div className="space-y-2">
          <p className="text-xs text-[#161616]">사용자 목록을 읽지 못해 일부 이름이 ID로 보일 수 있습니다.</p>
          <ErrorBanner error={toDisplayError(usersQuery.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void usersQuery.reload()}>
            사용자 이름 다시 읽기
          </Button>
        </div>
      )}
      {loading ? (
        <LoadingState label="변경 기록을 불러오는 중입니다..." />
      ) : items && items.length === 0 ? (
        <EmptyState title="변경 기록이 없습니다." />
      ) : (
        items && (
          <TableScroll label="변경 기록 표" className="border border-[#e0e0e0] bg-white">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-xs text-[#525252]">
                  <th className="py-2.5 px-4 font-semibold">시각 (UTC)</th>
                  <th className="py-2.5 px-4 font-semibold">한 사람</th>
                  <th className="py-2.5 px-4 font-semibold">대상</th>
                  <th className="py-2.5 px-4 font-semibold">내용</th>
                </tr>
              </thead>
              <tbody ref={listRef}>
                {items.slice(0, visibleCount).map((audit) => (
                  <tr key={audit.id} tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#0f62fe] border-b border-[#e0e0e0]" data-testid={`admin-audit-row-${audit.id}`}>
                    <td className="py-3 px-4 font-mono-num text-xs text-[#525252] whitespace-nowrap">{formatUtcDateTime(audit.occurredAt)}</td>
                    <td className="cell-name py-3 px-4">{nameOf(audit.actorId)}</td>
                    <td className="cell-name py-3 px-4">{targetOf(audit)}</td>
                    <td className="cell-name py-3 px-4">{describe(audit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )
      )}
      {!loading && items && items.length > visibleCount && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-[#525252]">{visibleCount} / {items.length}건 표시 중</p>
          <Button variant="tertiary" size="sm" onClick={showMore}>
            더 보기 ({items.length - visibleCount}건 남음)
          </Button>
        </div>
      )}
    </div>
  );
};
