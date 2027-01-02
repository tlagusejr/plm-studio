import React, { useRef, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { adminApi } from '../../api/admin';
import {
  adminAuditApi,
  AUDIT_DEFAULT_LIMIT,
  AUDIT_MAX_LIMIT,
  AUDIT_MODULES,
  type AuditSearchFilter,
  type AuditSearchItem,
  type AuditSearchResult,
} from '../../api/adminAudit';
import { formatUtcDateTime, SYSTEM_ROLE_LABELS } from '../../api/labels';
import type { AdminAuditList, AdminUserList, Audit, DocumentDownload } from '../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, TableScroll } from '../../components/CarbonUI';
import { useVisibleRows } from '../../context/PublicSettingsContext';
import { useSession } from '../../context/SessionContext';
import { useScopedMutation, useScopedQuery } from '../../hooks';
import { toDisplayError, triggerBrowserDownload } from '../pdm/common/pdmHelpers';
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

/** 폼 입력. from·to는 datetime-local 값이며 UTC로 읽는다. */
const EMPTY_FORM: AuditSearchFilter = {
  actorId: '',
  module: '',
  action: '',
  traceId: '',
  from: '',
  to: '',
  limit: String(AUDIT_DEFAULT_LIMIT),
};

/** 브라우저는 0초를 생략한 값을 준다. */
const toUtc = (local: string): string => (local ? `${local.length === 16 ? `${local}:00` : local}Z` : '');

const toFilter = (form: AuditSearchFilter): AuditSearchFilter => ({
  ...form,
  action: form.action.trim(),
  traceId: form.traceId.trim(),
  from: toUtc(form.from),
  to: toUtc(form.to),
  limit: form.limit && String(Number(form.limit)),
});

const showUtc = (value: string): string => value.replace('T', ' ');

const stateLabel = (state: string | null): string =>
  state === 'ACTIVE' ? '활성' : state === 'INACTIVE' ? '비활성' : roleLabel(state);

const subjectOf = ({ subjectRef }: AuditSearchItem, nameOf: (id: string) => string): string =>
  subjectRef.entityType === 'USER' ? nameOf(subjectRef.entityId) : `${subjectRef.entityType} (${subjectRef.entityId})`;

const AuditSearchResults: React.FC<{
  filter: AuditSearchFilter;
  seq: number;
  /** 폼 입력이 적용한 조건과 다르다. 보이는 결과와 다른 파일을 받지 않게 내보내기를 막는다. */
  changed: boolean;
  isFormValid: () => boolean;
  nameOf: (userId: string) => string;
  onForbidden: () => void;
}> = ({ filter, seq, changed, isFormValid, nameOf, onForbidden }) => {
  const targetId = `admin-audit-search:${seq}:${JSON.stringify(filter)}`;
  const query = useScopedQuery<AuditSearchResult>({ scopeId: null, targetId, load: (ctx) => adminAuditApi.search(filter, ctx) });
  const exportCsv = useScopedMutation<AuditSearchFilter, DocumentDownload>({
    scopeId: null,
    targetId,
    send: (input, _version, ctx) => adminAuditApi.exportCsv(input, ctx),
  });
  const [message, setMessage] = useState<string | null>(null);
  const { listRef, visibleCount, showMore } = useVisibleRows<HTMLTableSectionElement>();
  useForbidden(onForbidden, query.error, exportCsv.error);

  const onExport = async () => {
    if (exportCsv.pending || !isFormValid()) return;
    setMessage(null);
    const outcome = await exportCsv.run(filter, 0);
    if (outcome.kind !== 'applied') return;
    const { blob, contentType, fileName } = outcome.result;
    if (contentType?.split(';')[0].trim().toLowerCase() !== 'text/csv') {
      setMessage('CSV가 아닌 응답이라 저장하지 않았습니다.');
      return;
    }
    triggerBrowserDownload(blob, fileName ?? 'audit-search.csv');
    setMessage('CSV를 내려받았습니다.');
  };

  const conditions = [
    filter.actorId && `한 사람 ${nameOf(filter.actorId)}`,
    filter.module && `모듈 ${filter.module}`,
    filter.action && `행위 ${filter.action}`,
    filter.traceId && `추적 ID ${filter.traceId}`,
    filter.from && `시작 ${showUtc(filter.from)}(포함)`,
    filter.to && `종료 ${showUtc(filter.to)}(제외)`,
    `상한 ${filter.limit}건`,
  ].filter(Boolean);
  const { data } = query;

  return (
    <div className="space-y-4" data-testid="admin-audit-search-results">
      <p className="text-xs text-carbon-ink break-words" data-testid="admin-audit-applied">
        적용한 조건: {conditions.join(', ')}
      </p>
      {changed && (
        <p role="status" className="text-xs text-carbon-ink border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2">
          바꾼 조건을 아직 적용하지 않았습니다. 아래는 마지막으로 적용한 조건의 결과입니다. 검색을 눌러 적용해야 CSV로 내보낼 수 있습니다.
        </p>
      )}
      {query.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toDisplayError(query.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>
            검색 다시 하기
          </Button>
        </div>
      )}
      {query.status === 'loading' && <LoadingState label="감사 기록을 검색하는 중입니다..." />}
      {data && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="text-xs text-carbon-ink-muted">
              검색 결과 {data.items.length}건.
              {data.items.length === data.limit && ` 상한 ${data.limit}건까지만 가져왔습니다. 더 있을 수 있으니 기간이나 조건을 좁혀 보세요.`}
            </p>
            <Button
              variant="tertiary"
              size="sm"
              disabled={changed}
              disabledReason="바꾼 조건을 먼저 검색으로 적용하세요."
              aria-disabled={exportCsv.pending || undefined}
              onClick={() => void onExport()}
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              {exportCsv.pending ? '내보내는 중...' : 'CSV 내보내기'}
            </Button>
          </div>
          <p className="text-xs text-carbon-ink-muted">
            CSV는 화면에 펼친 행 수와 관계없이 적용한 조건의 상한까지 담습니다. 내보낼 때 다시 조회하므로 그 사이 새 기록이 생기면 화면과 다를 수 있습니다.
          </p>
          <ErrorBanner error={toDisplayError(exportCsv.error)} onDismiss={exportCsv.clearError} />
          <p role="status" className="text-xs text-carbon-ink empty:hidden">{message}</p>
          {data.items.length === 0 ? (
            <EmptyState title="조건에 맞는 감사 기록이 없습니다." />
          ) : (
            <TableScroll label="감사 기록 검색 결과 표" className="border border-carbon-hairline bg-carbon-canvas">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                    {['시각 (UTC)', '한 사람', '범위', '대상', '행위', '추적 ID'].map((name) => (
                      <th key={name} scope="col" className="py-2.5 px-4 font-semibold whitespace-nowrap">{name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody ref={listRef}>
                  {data.items.slice(0, visibleCount).map((item) => (
                    <tr key={item.id} tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus border-b border-carbon-hairline" data-testid={`admin-audit-search-row-${item.id}`}>
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">{showUtc(item.occurredAt)}</td>
                      <td className="cell-name py-3 px-4">{nameOf(item.actorId)}</td>
                      <td className="cell-name py-3 px-4">{item.scopeModule} · {item.scopeId}</td>
                      <td className="cell-name py-3 px-4">{subjectOf(item, nameOf)}</td>
                      <td className="cell-name py-3 px-4">
                        {item.action}
                        {(item.beforeState !== null || item.afterState !== null) && ` (${stateLabel(item.beforeState)} → ${stateLabel(item.afterState)})`}
                      </td>
                      <td className="cell-name py-3 px-4 font-mono-num text-xs">{item.traceId ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
          {data.items.length > visibleCount && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-carbon-ink-muted">{visibleCount} / {data.items.length}건 표시 중</p>
              <Button variant="tertiary" size="sm" onClick={showMore}>
                더 보기 ({data.items.length - visibleCount}건 남음)
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

const FormField: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({ id, label, children }) => (
  <div className="min-w-0">
    <label htmlFor={id} className="block text-xs font-semibold text-carbon-ink mb-1">{label}</label>
    {children}
  </div>
);

export const AdminAuditPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const [form, setForm] = useState(EMPTY_FORM);
  // null이면 기본 목록이다. 검색을 누를 때마다 seq가 올라 같은 조건도 새로 조회한다.
  const [applied, setApplied] = useState<{ filter: AuditSearchFilter; seq: number } | null>(null);
  const seqRef = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const { userDisplayName } = useSession();
  const auditQuery = useScopedQuery<AdminAuditList>({ scopeId: null, targetId: 'admin-audit', enabled: applied === null, load: adminApi.listAudit });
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
  const field = (name: keyof AuditSearchFilter) => ({
    id: `admin-audit-${name}`,
    value: form[name],
    className: 'carbon-input',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      const { value } = e.target;
      setForm((prev) => ({ ...prev, [name]: value }));
    },
  });
  const filter = toFilter(form);
  const search = (e: React.FormEvent) => {
    e.preventDefault();
    seqRef.current += 1;
    setApplied({ filter, seq: seqRef.current });
  };
  const reset = () => {
    // 덜 채운 날짜는 value가 비어 있어 상태만 비워서는 지워지지 않는다.
    formRef.current?.reset();
    setForm(EMPTY_FORM);
    setApplied(null);
  };
  const period = { type: 'datetime-local', step: 1, min: '1000-01-01T00:00:00', max: '9999-12-31T23:59:59' };
  const loading = auditQuery.status === 'loading' || usersQuery.status === 'loading';
  const items = auditQuery.data?.items;
  const { listRef, visibleCount, showMore } = useVisibleRows<HTMLTableSectionElement>();

  return (
    <div className="space-y-4" data-testid="admin-audit-page">
      <form ref={formRef} onSubmit={search} aria-label="감사 기록 검색" className="border border-carbon-hairline bg-carbon-canvas p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <FormField id="admin-audit-actorId" label="한 사람">
            <select {...field('actorId')}>
              <option value="">전체</option>
              {usersQuery.data?.items.map((user) => (
                <option key={user.id} value={user.id}>{user.displayName} ({user.login})</option>
              ))}
            </select>
          </FormField>
          <FormField id="admin-audit-module" label="모듈">
            <select {...field('module')}>
              <option value="">전체</option>
              {AUDIT_MODULES.map((module) => <option key={module} value={module}>{module}</option>)}
            </select>
          </FormField>
          <FormField id="admin-audit-action" label="행위 코드">
            <input {...field('action')} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </FormField>
          <FormField id="admin-audit-traceId" label="추적 ID">
            <input {...field('traceId')} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </FormField>
          <FormField id="admin-audit-from" label="시작 (UTC, 포함)">
            <input {...field('from')} {...period} />
          </FormField>
          <FormField id="admin-audit-to" label="종료 (UTC, 제외)">
            <input {...field('to')} {...period} />
          </FormField>
          <FormField id="admin-audit-limit" label={`최대 건수 (1~${AUDIT_MAX_LIMIT})`}>
            <input {...field('limit')} type="number" min={1} max={AUDIT_MAX_LIMIT} step={1} required />
          </FormField>
        </div>
        <p className="text-xs text-carbon-ink-muted">
          모든 조건을 함께 만족하는 기록만 찾습니다. 행위 코드와 추적 ID는 대소문자까지 전체가 같아야 합니다. 기간은 한국 시각이 아닌 UTC이며 초 단위로 고릅니다.
          기록 시각은 소수 초 6자리까지 비교합니다. 인증 기록은 초기 비밀번호 부여와 관리자 비밀번호 초기화만 나옵니다.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm">
            <Search className="w-3.5 h-3.5" aria-hidden="true" />
            검색
          </Button>
          <Button variant="tertiary" size="sm" onClick={reset}>초기화</Button>
        </div>
      </form>
      {applied && (
        <AuditSearchResults
          key={applied.seq}
          filter={applied.filter}
          seq={applied.seq}
          changed={JSON.stringify(filter) !== JSON.stringify(applied.filter)}
          isFormValid={() => formRef.current?.reportValidity() ?? false}
          nameOf={nameOf}
          onForbidden={onForbidden}
        />
      )}
      {!applied && <p className="text-xs text-carbon-ink-muted">최근 200건</p>}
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
          <p className="text-xs text-carbon-ink">사용자 목록을 읽지 못해 일부 이름이 ID로 보일 수 있습니다.</p>
          <ErrorBanner error={toDisplayError(usersQuery.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void usersQuery.reload()}>
            사용자 이름 다시 읽기
          </Button>
        </div>
      )}
      {applied ? null : loading ? (
        <LoadingState label="변경 기록을 불러오는 중입니다..." />
      ) : items && items.length === 0 ? (
        <EmptyState title="변경 기록이 없습니다." />
      ) : (
        items && (
          <TableScroll label="변경 기록 표" className="border border-carbon-hairline bg-carbon-canvas">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                  <th className="py-2.5 px-4 font-semibold">시각 (UTC)</th>
                  <th className="py-2.5 px-4 font-semibold">한 사람</th>
                  <th className="py-2.5 px-4 font-semibold">대상</th>
                  <th className="py-2.5 px-4 font-semibold">내용</th>
                </tr>
              </thead>
              <tbody ref={listRef}>
                {items.slice(0, visibleCount).map((audit) => (
                  <tr key={audit.id} tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus border-b border-carbon-hairline" data-testid={`admin-audit-row-${audit.id}`}>
                    <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">{formatUtcDateTime(audit.occurredAt)}</td>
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
      {!applied && !loading && items && items.length > visibleCount && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-carbon-ink-muted">{visibleCount} / {items.length}건 표시 중</p>
          <Button variant="tertiary" size="sm" onClick={showMore}>
            더 보기 ({items.length - visibleCount}건 남음)
          </Button>
        </div>
      )}
    </div>
  );
};
