import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Edit2, Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { plmApi, type ApiError, type RequestContext } from '../../../api/client';
import {
  ALLOWED_TICKET_TRANSITIONS,
  SEVERITY_LABELS,
  STAGE_SHORT,
  TICKET_KIND_LABELS,
  TICKET_STATUS_LABELS,
} from '../../../api/labels';
import type {
  Gate,
  Member,
  Project,
  Ticket,
  TicketFilter,
  TicketKind,
  TicketSeverity,
  TicketStatus,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices } from '../../../hooks';
import { LoadFailed, SavedUnreadNotice } from '../common/readNotices';
import { useProjectQuery } from '../common/useProjectQuery';
import { useProjectSave } from '../common/useProjectSave';
import { useVanishedFocus } from '../wbs/useWbsVisit';
import { isReadDenied } from '../wbs/wbsConflict';

interface TicketsPanelProps {
  project: Project;
  gates: Gate[];
  members: Member[];
  isPm: boolean;
  isMember: boolean;
  isReadOnly: boolean;
  initialFilter?: TicketFilter;
  highlightTicketId?: string | null;
  onRemoteVersionDetected?: (version: number) => void;
  onReloadProject?: () => Promise<void>;
}

function statusTone(status: TicketStatus): BadgeTone {
  switch (status) {
    case 'OPEN':
      return 'error';
    case 'IN_PROGRESS':
      return 'info';
    case 'RESOLVED':
      return 'success';
    case 'CLOSED':
      return 'neutral';
  }
}

function severityTone(sev: TicketSeverity): BadgeTone {
  switch (sev) {
    case 'HIGH':
      return 'error';
    case 'MEDIUM':
      return 'warning';
    case 'LOW':
      return 'neutral';
  }
}

/** Enter를 누르고 있어 되풀이되는 누름. 저장이 끝나 초점이 돌아온 버튼을 다시 누르지 않게 한다. */
const ignoreHeldEnter = (e: React.KeyboardEvent) => {
  if (e.key === 'Enter' && e.repeat) e.preventDefault();
};

export const TicketsPanel: React.FC<TicketsPanelProps> = ({
  project,
  gates,
  members,
  isPm,
  isMember,
  isReadOnly,
  initialFilter,
  highlightTicketId,
  onRemoteVersionDetected,
  onReloadProject,
}) => {
  const { currentUser, sessionEpoch, userDisplayName } = useSession();

  // 목록이나 저장 응답으로 확인한 가장 새 버전. 화면의 행은 이보다 오래됐을 수 있어 저장의 기준으로 쓰지 않는다.
  const [ticketsVersion, setTicketsVersion] = useState<number>(project.projectVersion);
  /** 마지막으로 읽은 목록의 버전. 화면의 행은 이 버전으로 저장해, 저장한 뒤 목록을 다시 읽지 못했으면 옛 행의 변경이 충돌로 거절되게 한다. */
  const [rowsVersion, setRowsVersion] = useState<number>(project.projectVersion);
  const [error, setError] = useState<ApiError | string | null>(null);
  /** 목록을 읽지 못한 오류. 다시 읽는 버튼은 여기에만 붙인다. */
  const [readError, setReadError] = useState<ApiError | string | null>(null);
  const [formError, setFormError] = useState<ApiError | string | null>(null);

  const [kindFilter, setKindFilter] = useState<TicketKind | ''>(initialFilter?.kind ?? '');
  const [statusFilter, setStatusFilter] = useState<TicketStatus | ''>(initialFilter?.status ?? '');
  const [gateFilter, setGateFilter] = useState<string>(initialFilter?.gateId ?? '');
  const [blockingFilter, setBlockingFilter] = useState<'ALL' | 'true' | 'false'>(
    initialFilter?.blocking === true ? 'true' : initialFilter?.blocking === false ? 'false' : 'ALL',
  );

  // Create / Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [closedByDenial, setClosedByDenial] = useState(false);
  const [modalBaseVersion, setModalBaseVersion] = useState<number>(project.projectVersion);
  const [editing, setEditing] = useState<Ticket | null>(null);
  const [kind, setKind] = useState<TicketKind>('ISSUE');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [gateId, setGateId] = useState('');
  const [severity, setSeverity] = useState<TicketSeverity>('MEDIUM');
  const [blocking, setBlocking] = useState(false);
  const [dueDate, setDueDate] = useState('');
  const [probability, setProbability] = useState<number>(3);
  const [impact, setImpact] = useState<number>(3);
  const [status, setStatus] = useState<TicketStatus>('OPEN');

  useEffect(() => {
    setModalOpen(false);
    setEditing(null);
    setError(null);
    setReadError(null);
    setFormError(null);
  }, [sessionEpoch]);

  useEffect(() => {
    if (initialFilter?.blocking === true) setBlockingFilter('true');
    else if (initialFilter?.blocking === false) setBlockingFilter('false');
    if (initialFilter?.kind) setKindFilter(initialFilter.kind);
    if (initialFilter?.status) setStatusFilter(initialFilter.status);
    if (initialFilter?.gateId) setGateFilter(initialFilter.gateId);
  }, [initialFilter?.blocking, initialFilter?.kind, initialFilter?.status, initialFilter?.gateId]);

  const activeFilter = useMemo<TicketFilter>(() => {
    const f: TicketFilter = {};
    if (kindFilter) f.kind = kindFilter;
    if (statusFilter) f.status = statusFilter;
    if (gateFilter) f.gateId = gateFilter;
    if (blockingFilter === 'true') f.blocking = true;
    if (blockingFilter === 'false') f.blocking = false;
    return f;
  }, [kindFilter, statusFilter, gateFilter, blockingFilter]);

  const {
    data: ticketList,
    status: listStatus,
    error: listError,
    loading,
    reload: loadTickets,
  } = useProjectQuery({
    projectId: project.id,
    targetId: 'tickets',
    // 필터를 바꾼 조회가 실패하면 마지막 목록이 오류와 함께 남도록 targetId가 아니라 여기에 넣는다.
    reloadKey: JSON.stringify([project.projectVersion, activeFilter]),
    dropDenied: true,
    load: (ctx) => {
      setError(null);
      setReadError(null);
      setFormError(null);
      return plmApi.listTickets(project.id, activeFilter, ctx);
    },
    onLoaded: (res) => {
      setTicketsVersion(res.projectVersion);
      setRowsVersion(res.projectVersion);
      if (res.projectVersion > project.projectVersion) onRemoteVersionDetected?.(res.projectVersion);
    },
    onFailed: (failure) => {
      setReadError(failure);
      // 행을 지우므로 행의 내용을 담은 창도 닫는다. 새로 등록하던 내용은 남긴다.
      if (!isReadDenied(failure) || !modalOpen || !editing) return;
      setModalOpen(false);
      setClosedByDenial(true);
    },
  });
  const tickets = ticketList?.items ?? [];

  const reloadTicketsAndProject = async () => {
    await loadTickets();
    await onReloadProject?.();
  };
  // 행 빠른 변경의 오류와 모달 폼 오류를 분리해, 빠른 변경의 늦은 실패가 새로 연 모달 안에 나타나지 않게 한다.
  const form = useProjectSave({ setError: setFormError, reload: reloadTicketsAndProject });
  const rowAction = useProjectSave({ setError, reload: reloadTicketsAndProject });

  const savedUnread = listStatus === 'error' && !form.saving && !rowAction.saving && ticketsVersion > rowsVersion;

  // 비어 있던 목록을 다시 읽지 못했을 때도 지금 비었는지는 알 수 없다.
  const unread = listStatus === 'error' && tickets.length === 0;

  // 저장한 뒤 목록을 다시 읽는 동안 표가 사라진다. 다 읽으면 누른 버튼으로, 없어졌으면 같은 행의 수정이나 새로고침으로 초점을 돌린다.
  const panelRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef<HTMLDivElement>(null);
  const focusRefresh = () => refreshRef.current?.querySelector('button')?.focus();

  // 창을 연 행의 버튼이 없어져 초점이 돌아갈 곳이 없다.
  useEffect(() => {
    if (!closedByDenial) return;
    setClosedByDenial(false);
    if (document.activeElement === document.body) focusRefresh();
  }, [closedByDenial]);
  const lostFocusRef = useRef<string[] | null>(null);
  const focusedRowRef = useRef<string | undefined>(undefined);
  const rowFocusWatch = useVanishedFocus((element) => {
    lostFocusRef.current = [
      `[data-testid="${element.dataset.testid}"]`,
      `[data-testid="${focusedRowRef.current}"] [data-testid^="edit-ticket-btn-"]`,
    ];
  });
  useLayoutEffect(() => {
    const lost = lostFocusRef.current;
    if (!lost || loading || rowAction.saving) return;
    lostFocusRef.current = null;
    if (document.activeElement !== document.body) return;
    const target = lost.map((selector) => panelRef.current?.querySelector<HTMLElement>(selector)).find(Boolean);
    if (target) target.focus();
    else focusRefresh();
  });

  const gateById = useMemo(() => {
    const map = new Map<string, Gate>();
    for (const g of gates) map.set(g.id, g);
    return map;
  }, [gates]);

  // 통과한 게이트에는 새로 연결할 수 없지만, 이미 연결된 게이트는 그대로 둘 수 있고 연결을 풀 수도 있다.
  const linkedGateId = editing?.gateId;
  const linkableGates = useMemo(
    () => gates.filter((g) => g.status !== 'PASSED' || g.id === linkedGateId),
    [gates, linkedGateId],
  );
  const { selectable, memberLabel, rechooseMessage, keepsInactive, recheckAfter } = useMemberChoices();
  const owners = useMemo(() => members.filter((m) => m.role === 'PM' || m.role === 'MEMBER'), [members]);
  const ownerCandidates = selectable(owners, ownerId, editing?.ownerId);
  const rechooseOwner = rechooseMessage([ownerId], editing?.ownerId);

  const canCreate = !isReadOnly && (isPm || isMember);
  const canEditTicket = (t: Ticket) => !isReadOnly && (isPm || (isMember && t.ownerId === currentUser?.id));

  const openCreateModal = () => {
    setEditing(null);
    // 새로 등록하는 폼은 옛 행을 덮어쓸 일이 없다. 방금 저장한 목록을 읽는 동안에는 저장으로 안 버전을 써, 내 저장과 충돌하지 않게 한다.
    setModalBaseVersion(loading ? ticketsVersion : rowsVersion);
    setKind('ISSUE');
    setTitle('');
    setDescription('');
    setOwnerId(isPm ? (selectable(owners)[0]?.userId ?? currentUser?.id ?? '') : (currentUser?.id ?? ''));
    setGateId(linkableGates.find((g) => g.status === 'OPEN')?.id ?? '');
    setSeverity('MEDIUM');
    setBlocking(false);
    setDueDate('');
    setProbability(3);
    setImpact(3);
    setStatus('OPEN');
    form.startForm();
    setModalOpen(true);
  };

  const openEditModal = (t: Ticket) => {
    setEditing(t);
    setModalBaseVersion(rowsVersion);
    setKind(t.kind);
    setTitle(t.title);
    setDescription(t.description ?? '');
    setOwnerId(t.ownerId);
    setGateId(t.gateId ?? '');
    setSeverity(t.severity);
    setBlocking(t.blocking);
    setDueDate(t.dueDate ?? '');
    setProbability(t.probability ?? 3);
    setImpact(t.impact ?? 3);
    setStatus(t.status);
    form.startForm();
    setModalOpen(true);
  };

  const sendTicket = (ctx: RequestContext) => {
    if (!editing) {
      return plmApi.createTicket(
        project.id,
        {
          kind,
          title: title.trim(),
          description: description.trim() || null,
          ownerId: isPm ? ownerId : (currentUser?.id ?? ownerId),
          gateId: gateId || null,
          severity,
          blocking: isPm ? blocking : false,
          dueDate: dueDate || null,
          probability: kind === 'RISK' ? probability : null,
          impact: kind === 'RISK' ? impact : null,
        },
        modalBaseVersion,
        ctx,
      );
    }
    const patch: Record<string, unknown> = {
      title: title.trim(),
      description: description.trim() || null,
      severity,
      dueDate: dueDate || null,
    };
    if (editing.kind === 'RISK') {
      patch.probability = probability;
      patch.impact = impact;
    }
    if (status !== editing.status) {
      patch.status = status;
    }
    if (isPm) {
      if (!keepsInactive(ownerId, editing.ownerId)) patch.ownerId = ownerId;
      patch.gateId = gateId || null;
      patch.blocking = blocking;
    }
    return plmApi.updateTicket(project.id, editing.id, patch, modalBaseVersion, ctx);
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    void form.save(sendTicket, {
      onSaved: (res, isSameForm) => {
        setTicketsVersion((prev) => Math.max(prev, res.projectVersion));
        if (isSameForm) setModalOpen(false);
      },
      onFailed: recheckAfter,
    });
  };

  const handleQuickPatch = (t: Ticket, patch: { status?: TicketStatus; blocking?: boolean }) => {
    if (rowAction.saving) return;
    void rowAction.save((ctx) => plmApi.updateTicket(project.id, t.id, patch, rowsVersion, ctx), {
      onSaved: (res) => setTicketsVersion((prev) => Math.max(prev, res.projectVersion)),
    });
  };

  return (
    <div ref={panelRef} className="space-y-4" data-testid="tickets-panel">
      {/* Filters & Actions */}
      <div className="flex flex-wrap items-end justify-between gap-3 bg-carbon-surface-1 border border-carbon-hairline p-3">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="ticket-filter-kind" className="block text-[11px] font-semibold text-carbon-ink-muted mb-1">
              유형
            </label>
            <select
              id="ticket-filter-kind"
              data-testid="ticket-filter-kind"
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as TicketKind | '')}
              className="bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 text-xs"
            >
              <option value="">전체</option>
              <option value="ISSUE">이슈 (ISSUE)</option>
              <option value="RISK">리스크 (RISK)</option>
            </select>
          </div>

          <div>
            <label htmlFor="ticket-filter-status" className="block text-[11px] font-semibold text-carbon-ink-muted mb-1">
              상태
            </label>
            <select
              id="ticket-filter-status"
              data-testid="ticket-filter-status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as TicketStatus | '')}
              className="bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 text-xs"
            >
              <option value="">전체</option>
              <option value="OPEN">미해결</option>
              <option value="IN_PROGRESS">처리 중</option>
              <option value="RESOLVED">해결됨</option>
              <option value="CLOSED">종료</option>
            </select>
          </div>

          <div>
            <label htmlFor="ticket-filter-gate" className="block text-[11px] font-semibold text-carbon-ink-muted mb-1">
              게이트
            </label>
            <select
              id="ticket-filter-gate"
              data-testid="ticket-filter-gate"
              value={gateFilter}
              onChange={(e) => setGateFilter(e.target.value)}
              className="bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 text-xs"
            >
              <option value="">전체</option>
              {gates.map((g) => (
                <option key={g.id} value={g.id}>
                  {STAGE_SHORT[g.stage]} ({g.stage})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="ticket-filter-blocking" className="block text-[11px] font-semibold text-carbon-ink-muted mb-1">
              게이트 차단
            </label>
            <select
              id="ticket-filter-blocking"
              data-testid="ticket-filter-blocking"
              value={blockingFilter}
              onChange={(e) => setBlockingFilter(e.target.value as 'ALL' | 'true' | 'false')}
              className="bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 text-xs"
            >
              <option value="ALL">전체</option>
              <option value="true">차단(Blocking)만</option>
              <option value="false">일반만</option>
            </select>
          </div>
        </div>

        <div ref={refreshRef} className="flex items-center gap-2">
          <Button variant="tertiary" size="sm" onClick={() => void loadTickets()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
          {canCreate && (
            <Button variant="primary" size="sm" data-testid="open-create-ticket-btn" onClick={openCreateModal}>
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              티켓 등록
            </Button>
          )}
        </div>
      </div>

      <ErrorBanner
        error={error}
        onDismiss={() => setError(null)}
        onReload={() => {
          setError(null);
          void loadTickets();
          if (onReloadProject) void onReloadProject();
        }}
      />

      <ErrorBanner
        error={readError}
        onDismiss={() => setReadError(null)}
        onReload={() => {
          void loadTickets();
          if (onReloadProject) void onReloadProject();
        }}
        onRetry={unread || savedUnread ? undefined : loadTickets}
      />

      {!modalOpen && (
        <ErrorBanner
          error={formError}
          onDismiss={() => setFormError(null)}
          onReload={() => {
            setFormError(null);
            void loadTickets();
            if (onReloadProject) void onReloadProject();
          }}
        />
      )}

      <SavedUnreadNotice show={savedUnread} error={listError} onRetry={loadTickets} onDone={focusRefresh} />
      <LoadFailed
        title="이슈/리스크 목록을 불러오지 못했습니다."
        show={unread && !savedUnread}
        error={listError}
        onRetry={loadTickets}
        onDone={focusRefresh}
      />

      {loading ? (
        <LoadingState label="이슈/리스크 목록을 불러오는 중입니다..." />
      ) : unread ? null : tickets.length === 0 ? (
        <EmptyState
          title="조건에 맞는 이슈/리스크가 없습니다."
          description="필터를 조정하거나 새 이슈/리스크를 등록하세요."
        />
      ) : (
        <div
          onBlur={rowFocusWatch.onBlur}
          onFocus={(e) => {
            // 버튼만 사라지면 그 버튼에서 행을 찾을 수 없어 초점을 받을 때 적어 둔다.
            focusedRowRef.current = e.target.closest('tr')?.dataset.testid;
            rowFocusWatch.onFocus(e);
          }}
        >
        <TableScroll label="이슈/리스크 표" className="border border-carbon-hairline bg-carbon-canvas">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                <th className="py-2.5 px-3 font-semibold">유형</th>
                <th className="py-2.5 px-3 font-semibold">제목 / 설명</th>
                <th className="py-2.5 px-3 font-semibold">게이트</th>
                <th className="py-2.5 px-3 font-semibold">심각도 / 점수</th>
                <th className="py-2.5 px-3 font-semibold">차단</th>
                <th className="py-2.5 px-3 font-semibold">상태</th>
                <th className="py-2.5 px-3 font-semibold">담당자 / 기한</th>
                <th className="py-2.5 px-3 font-semibold text-right">관리</th>
              </tr>
            </thead>
            <tbody>
              {tickets.map((t) => {
                const gate = t.gateId ? gateById.get(t.gateId) : null;
                const editable = canEditTicket(t);
                const nextStatuses = ALLOWED_TICKET_TRANSITIONS[t.status] ?? [];
                const isHighlighted = highlightTicketId === t.id;

                return (
                  <tr
                    key={t.id}
                    data-testid={`ticket-row-${t.id}`}
                    className={`border-b border-carbon-hairline ${isHighlighted ? 'bg-carbon-selected' : 'hover:bg-carbon-hover'}`}
                  >
                    <td className="py-3 px-3 whitespace-nowrap">
                      <StatusBadge
                        tone={t.kind === 'RISK' ? 'warning' : 'info'}
                        label={TICKET_KIND_LABELS[t.kind]}
                      />
                    </td>
                    <td className="cell-name py-3 px-3">
                      <p className="font-semibold text-sm text-carbon-ink">{t.title}</p>
                      {t.description && <p className="text-carbon-ink-muted mt-0.5 line-clamp-2">{t.description}</p>}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap font-mono-num text-carbon-ink-muted">
                      {gate ? STAGE_SHORT[gate.stage] : '공통'}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className="flex flex-col gap-1">
                        <StatusBadge tone={severityTone(t.severity)} label={SEVERITY_LABELS[t.severity]} />
                        {t.kind === 'RISK' && t.probability != null && t.impact != null && (
                          <span
                            data-testid={`risk-score-${t.id}`}
                            className="font-mono-num text-[11px] text-carbon-ink font-semibold"
                          >
                            {t.probability}×{t.impact}={t.score ?? t.probability * t.impact}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      {isPm && !isReadOnly ? (
                        <button
                          type="button"
                          data-testid={`toggle-blocking-btn-${t.id}`}
                          aria-disabled={rowAction.saving || undefined}
                          onKeyDown={ignoreHeldEnter}
                          onClick={() => handleQuickPatch(t, { blocking: !t.blocking })}
                          className={`inline-flex items-center gap-1 px-2 py-1 text-xs border ${
                            rowAction.saving ? 'opacity-60 cursor-not-allowed ' : ''
                          }${
                            t.blocking
                              ? 'bg-carbon-canvas text-carbon-error border-carbon-error font-semibold'
                              : 'bg-carbon-surface-1 text-carbon-ink-muted border-carbon-hairline-medium'
                          }`}
                        >
                          <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                          {t.blocking ? '차단 ON' : '일반'}
                        </button>
                      ) : t.blocking ? (
                        <StatusBadge tone="error" label="차단" />
                      ) : (
                        <span className="text-carbon-ink-muted">일반</span>
                      )}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <StatusBadge tone={statusTone(t.status)} label={TICKET_STATUS_LABELS[t.status]} />
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className="text-carbon-ink">{userDisplayName(t.ownerId)}</div>
                      <div className="font-mono-num text-[11px] text-carbon-ink-muted">{t.dueDate ?? '기한 없음'}</div>
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        {editable && nextStatuses.includes('RESOLVED') && (
                          <Button
                            variant="tertiary"
                            size="sm"
                            data-testid={`resolve-ticket-btn-${t.id}`}
                            aria-disabled={rowAction.saving || undefined}
                            className={rowAction.saving ? 'opacity-60 cursor-not-allowed' : ''}
                            onKeyDown={ignoreHeldEnter}
                            onClick={() => handleQuickPatch(t, { status: 'RESOLVED' })}
                          >
                            해결
                          </Button>
                        )}
                        {editable && (
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`${t.title} 수정`}
                            data-testid={`edit-ticket-btn-${t.id}`}
                            onKeyDown={ignoreHeldEnter}
                            onClick={() => openEditModal(t)}
                          >
                            <Edit2 className="w-3.5 h-3.5" aria-hidden="true" />
                            수정
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
        </div>
      )}

      {/* Create / Edit Ticket Modal */}
      <Modal
        open={modalOpen}
        title={editing ? `티켓 수정 — ${editing.title}` : '새 이슈 / 리스크 등록'}
        subtitle={
          !isPm
            ? '담당자(MEMBER)는 본인 담당·비차단(blocking=false) 티켓만 등록하며 본인 티켓의 내용·상태만 수정할 수 있습니다.'
            : '통과한 게이트에는 티켓을 연결할 수 없습니다. RISK는 발생확률×영향도(1~5)가 필수입니다.'
        }
        onClose={() => setModalOpen(false)}
        testId="ticket-modal"
      >
        <form onSubmit={handleSave} className="space-y-4">
          <ErrorBanner error={formError} onDismiss={() => setFormError(null)} />
          <ErrorBanner error={rechooseOwner} />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="ticket-kind-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                유형 *
              </label>
              <select
                id="ticket-kind-select"
                data-testid="ticket-kind-select"
                disabled={Boolean(editing)}
                value={kind}
                onChange={(e) => setKind(e.target.value as TicketKind)}
                className="carbon-input"
              >
                <option value="ISSUE">이슈 (ISSUE)</option>
                <option value="RISK">리스크 (RISK)</option>
              </select>
            </div>
            <div>
              <label htmlFor="ticket-severity-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                심각도 *
              </label>
              <select
                id="ticket-severity-select"
                data-testid="ticket-severity-select"
                value={severity}
                onChange={(e) => setSeverity(e.target.value as TicketSeverity)}
                className="carbon-input"
              >
                <option value="LOW">낮음 (LOW)</option>
                <option value="MEDIUM">보통 (MEDIUM)</option>
                <option value="HIGH">높음 (HIGH)</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="ticket-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              제목 *
            </label>
            <input
              id="ticket-title-input"
              data-testid="ticket-title-input"
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="carbon-input"
            />
          </div>

          <div>
            <label htmlFor="ticket-desc-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              설명
            </label>
            <textarea
              id="ticket-desc-input"
              data-testid="ticket-desc-input"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="carbon-input"
            />
          </div>

          {kind === 'RISK' && (
            <div className="bg-carbon-surface-1 border border-carbon-hairline p-3 grid grid-cols-3 gap-3 items-end">
              <div>
                <label htmlFor="ticket-prob-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                  발생확률 (1~5) *
                </label>
                <input
                  id="ticket-prob-input"
                  data-testid="ticket-prob-input"
                  type="number"
                  min={1}
                  max={5}
                  required
                  value={probability}
                  onChange={(e) => setProbability(Number(e.target.value))}
                  className="carbon-input bg-carbon-canvas font-mono-num"
                />
              </div>
              <div>
                <label htmlFor="ticket-impact-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                  영향도 (1~5) *
                </label>
                <input
                  id="ticket-impact-input"
                  data-testid="ticket-impact-input"
                  type="number"
                  min={1}
                  max={5}
                  required
                  value={impact}
                  onChange={(e) => setImpact(Number(e.target.value))}
                  className="carbon-input bg-carbon-canvas font-mono-num"
                />
              </div>
              <div className="pb-2">
                <span className="text-[11px] text-carbon-ink-muted block">리스크 점수</span>
                <span className="font-mono-num text-base font-semibold text-carbon-ink" data-testid="ticket-score-preview">
                  {probability}×{impact} = {probability * impact}
                </span>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="ticket-owner-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                담당자 *
              </label>
              <select
                id="ticket-owner-select"
                data-testid="ticket-owner-select"
                disabled={!isPm}
                value={ownerId}
                onChange={(e) => setOwnerId(e.target.value)}
                className="carbon-input"
              >
                {ownerCandidates.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {memberLabel(m)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="ticket-gate-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                연결 게이트
              </label>
              <select
                id="ticket-gate-select"
                data-testid="ticket-gate-select"
                disabled={Boolean(editing && !isPm)}
                value={gateId}
                onChange={(e) => setGateId(e.target.value)}
                className="carbon-input"
              >
                <option value="">프로젝트 공통</option>
                {linkableGates.map((g) => (
                  <option key={g.id} value={g.id}>
                    {STAGE_SHORT[g.stage]} ({g.stage}){g.status === 'PASSED' ? ' (통과)' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="ticket-due-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                목표 기한
              </label>
              <input
                id="ticket-due-input"
                data-testid="ticket-due-input"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>

            {editing && (
              <div>
                <label htmlFor="ticket-status-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                  상태 전이
                </label>
                <select
                  id="ticket-status-select"
                  data-testid="ticket-status-select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as TicketStatus)}
                  className="carbon-input"
                >
                  <option value={editing.status}>{TICKET_STATUS_LABELS[editing.status]} (현재)</option>
                  {(ALLOWED_TICKET_TRANSITIONS[editing.status] ?? []).map((st) => (
                    <option key={st} value={st}>
                      {TICKET_STATUS_LABELS[st]}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-carbon-ink">
            <input
              type="checkbox"
              disabled={!isPm}
              checked={isPm ? blocking : false}
              onChange={(e) => setBlocking(e.target.checked)}
              data-testid="ticket-blocking-checkbox"
            />
            <span>게이트 차단 (Blocking) 지정 — PM 전용</span>
          </label>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setModalOpen(false)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving || rechooseOwner !== null} data-testid="save-ticket-btn">
              {form.saving ? '저장 중...' : editing ? '티켓 저장' : '티켓 등록'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
