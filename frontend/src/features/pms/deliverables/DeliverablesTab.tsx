import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FilePlus2, History, Plus, Send, Edit2, RefreshCw } from 'lucide-react';
import { plmApi, type ApiError, type RequestContext } from '../../../api/client';
import {
  formatBytes,
  formatUtcDateTime,
  REVISION_STATUS_LABELS,
  STAGE_SHORT,
} from '../../../api/labels';
import type { Deliverable, Gate, Member, Project, Revision } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices } from '../../../hooks';
import { ignoreHeldEnter } from '../common/heldEnter';
import { LoadFailed, SavedUnreadNotice } from '../common/readNotices';
import { useApproverSelection } from '../common/useApproverSelection';
import { useProjectQuery } from '../common/useProjectQuery';
import { useProjectSave } from '../common/useProjectSave';
import { isReadDenied } from '../wbs/wbsConflict';

interface DeliverablesTabProps {
  project: Project;
  gates: Gate[];
  members: Member[];
  isPm: boolean;
  isMember: boolean;
  isReadOnly: boolean;
  initialGateId?: string | null;
  highlightDeliverableId?: string | null;
  onRemoteVersionDetected: (version: number) => void;
  onReloadProject: () => Promise<void>;
}

function revTone(status: Revision['status']): BadgeTone {
  switch (status) {
    case 'APPROVED':
      return 'success';
    case 'IN_REVIEW':
      return 'warning';
    case 'REJECTED':
      return 'error';
    case 'DRAFT':
      return 'info';
  }
}

export const DeliverablesTab: React.FC<DeliverablesTabProps> = ({
  project,
  gates,
  members,
  isPm,
  isMember,
  isReadOnly,
  initialGateId,
  highlightDeliverableId,
  onRemoteVersionDetected,
  onReloadProject,
}) => {
  const { currentUser, sessionEpoch, userDisplayName } = useSession();

  // 목록이나 저장 응답으로 확인한 가장 새 버전. 화면의 행은 이보다 오래됐을 수 있어 폼의 기준으로 쓰지 않는다.
  const [listVersion, setListVersion] = useState<number>(project.projectVersion);
  /** 마지막으로 읽은 목록의 버전. 화면의 행은 이 버전으로 저장해, 저장한 뒤 목록을 다시 읽지 못했으면 옛 행의 변경이 충돌로 거절되게 한다. */
  const [rowsVersion, setRowsVersion] = useState<number>(project.projectVersion);
  const [error, setError] = useState<ApiError | string | null>(null);
  /** 목록을 읽지 못한 오류. 저장 오류와 달리 다시 읽는 버튼을 붙인다. */
  const [readError, setReadError] = useState<ApiError | string | null>(null);
  const [revisionError, setRevisionError] = useState<ApiError | string | null>(null);
  const [gateFilter, setGateFilter] = useState<string>(initialGateId || 'ALL');

  const [selectedDeliverableId, setSelectedDeliverableId] = useState<string | null>(highlightDeliverableId ?? null);

  // Create/Edit Slot Modal (baseVersion pinned to list snapshot version when modal opens)
  const [slotModalOpen, setSlotModalOpen] = useState(false);
  const [slotBaseVersion, setSlotBaseVersion] = useState<number>(project.projectVersion);
  const [editingSlot, setEditingSlot] = useState<Deliverable | null>(null);
  const [slotGateId, setSlotGateId] = useState('');
  const [slotTitle, setSlotTitle] = useState('');
  const [slotOwnerId, setSlotOwnerId] = useState('');
  const [slotRequired, setSlotRequired] = useState(true);

  // Create Revision Modal
  const [revModalDeliverable, setRevModalDeliverable] = useState<Deliverable | null>(null);
  const [revBaseVersion, setRevBaseVersion] = useState<number>(project.projectVersion);
  const [revNote, setRevNote] = useState('');
  const [revFileName, setRevFileName] = useState('');
  const [revSizeBytes, setRevSizeBytes] = useState('');
  const [revSha256, setRevSha256] = useState('');

  // Submit Revision Modal
  const [submitTarget, setSubmitTarget] = useState<{ deliverable: Deliverable; revision: Revision } | null>(null);
  const [closedByDenial, setClosedByDenial] = useState(false);
  const [submitBaseVersion, setSubmitBaseVersion] = useState<number>(project.projectVersion);
  const { approverIds, setApproverIds, eligibleApprovers, toggleApprover, approverLabel, rechooseApprovers } =
    useApproverSelection(members, currentUser?.id);
  const { selectable, memberLabel, rechooseMessage, keepsInactive, recheckAfter } = useMemberChoices();

  const refreshRef = useRef<HTMLDivElement>(null);
  const revisionsRef = useRef<HTMLDivElement>(null);
  const selectedIdRef = useRef(selectedDeliverableId);

  selectedIdRef.current = selectedDeliverableId;

  useEffect(() => {
    if (initialGateId) {
      setGateFilter(initialGateId);
    }
  }, [initialGateId]);

  useEffect(() => {
    if (highlightDeliverableId) {
      setSelectedDeliverableId(highlightDeliverableId);
    }
  }, [highlightDeliverableId]);

  useEffect(() => {
    setSlotModalOpen(false);
    setRevModalDeliverable(null);
    setSubmitTarget(null);
    setError(null);
    setReadError(null);
    setRevisionError(null);
  }, [sessionEpoch]);

  const {
    data: list,
    status: listStatus,
    error: listError,
    loading,
    reload: loadDeliverables,
  } = useProjectQuery({
    projectId: project.id,
    targetId: 'deliverables',
    reloadKey: project.projectVersion,
    dropDenied: true,
    load: (ctx) => {
      setError(null);
      setReadError(null);
      return plmApi.listDeliverables(project.id, ctx);
    },
    onLoaded: (res) => {
      setListVersion(res.projectVersion);
      setRowsVersion(res.projectVersion);
      if (res.projectVersion > project.projectVersion) onRemoteVersionDetected(res.projectVersion);
      // Only keep a selectedDeliverableId that actually exists in loaded deliverables (prevents 404 on invalid/gateId highlight)
      setSelectedDeliverableId((prev) => {
        if (prev && res.items.some((d) => d.id === prev)) return prev;
        return res.items[0]?.id ?? null;
      });
    },
    onFailed: (failure) => {
      setReadError(failure);
      // 행을 지우므로 행의 내용을 담은 창도 닫는다. 새로 등록하던 내용은 남긴다.
      if (!isReadDenied(failure) || !((slotModalOpen && editingSlot) || revModalDeliverable || submitTarget)) return;
      if (editingSlot) setSlotModalOpen(false);
      setRevModalDeliverable(null);
      setSubmitTarget(null);
      setClosedByDenial(true);
    },
  });
  const deliverables = useMemo(() => list?.items ?? [], [list]);

  const selectedDeliverable = useMemo(
    () => deliverables.find((d) => d.id === selectedDeliverableId) ?? null,
    [deliverables, selectedDeliverableId],
  );

  // Only fetch revisions once list is loaded AND selectedDeliverable exists in the list!
  const revisionsQuery = useProjectQuery({
    projectId: project.id,
    targetId: `deliverable-revisions:${selectedDeliverable?.id}:${listVersion}`,
    enabled: selectedDeliverable !== null,
    load: (ctx) => {
      setRevisionError(null);
      return plmApi.listRevisions(project.id, selectedDeliverable!.id, ctx);
    },
    onLoaded: (res) => {
      // Auxiliary GET /revisions MUST NOT overwrite listVersion or projectVersion!
      if (res.projectVersion > listVersion) onRemoteVersionDetected(res.projectVersion);
    },
    onFailed: setRevisionError,
  });
  // 다시 읽지 못한 이력은 최신인지 알 수 없으므로 보이지 않는다.
  const revisions = revisionsQuery.status === 'ready' ? (revisionsQuery.data?.items ?? []) : [];

  // 등록, 개정, 상신 창은 함께 열리지 않으므로 하나를 같이 쓴다.
  const form = useProjectSave({
    setError,
    reload: async () => {
      // The new listVersion already re-fetches the selected deliverable's revisions
      await loadDeliverables();
      await onReloadProject();
    },
  });

  const savedUnread = listStatus === 'error' && !form.saving && listVersion > rowsVersion;

  const focusRefresh = () => refreshRef.current?.querySelector('button')?.focus();

  // 창을 연 행의 버튼이 없어져 초점이 돌아갈 곳이 없다.
  useEffect(() => {
    if (!closedByDenial) return;
    setClosedByDenial(false);
    if (document.activeElement === document.body) focusRefresh();
  }, [closedByDenial]);

  const gateById = useMemo(() => {
    const map = new Map<string, Gate>();
    for (const g of gates) map.set(g.id, g);
    return map;
  }, [gates]);

  const openGates = useMemo(() => gates.filter((g) => g.status === 'OPEN'), [gates]);
  const owners = useMemo(() => members.filter((m) => m.role === 'PM' || m.role === 'MEMBER'), [members]);
  const ownerCandidates = selectable(owners, slotOwnerId, editingSlot?.ownerId);
  const rechooseOwner = rechooseMessage([slotOwnerId], editingSlot?.ownerId);

  const filteredDeliverables = useMemo(() => {
    if (gateFilter === 'ALL') return deliverables;
    return deliverables.filter((d) => d.gateId === gateFilter);
  }, [deliverables, gateFilter]);

  // 비어 있던 목록을 다시 읽지 못했을 때도 지금 비었는지는 알 수 없다.
  const unread = listStatus === 'error' && filteredDeliverables.length === 0;

  const canModifyDeliverable = (d: Deliverable): boolean => {
    if (isReadOnly) return false;
    const gate = gateById.get(d.gateId);
    if (!gate || gate.status !== 'OPEN') return false;
    if (isPm) return true;
    return isMember && d.ownerId === currentUser?.id;
  };

  const openCreateSlot = () => {
    setEditingSlot(null);
    // 새로 등록하는 폼은 옛 행을 덮어쓸 일이 없다. 방금 저장한 목록을 읽는 동안에는 저장으로 안 버전을 써, 내 저장과 충돌하지 않게 한다.
    setSlotBaseVersion(loading ? listVersion : rowsVersion);
    setSlotGateId((gateFilter !== 'ALL' && openGates.some((g) => g.id === gateFilter) ? gateFilter : openGates[0]?.id) ?? '');
    setSlotTitle('');
    setSlotOwnerId(selectable(owners)[0]?.userId ?? currentUser?.id ?? '');
    setSlotRequired(true);
    form.startForm();
    setSlotModalOpen(true);
  };

  const openEditSlot = (d: Deliverable) => {
    setEditingSlot(d);
    setSlotBaseVersion(rowsVersion);
    setSlotGateId(d.gateId);
    setSlotTitle(d.title);
    setSlotOwnerId(d.ownerId);
    setSlotRequired(d.required);
    form.startForm();
    setSlotModalOpen(true);
  };

  const sendSlot = (ctx: RequestContext) =>
    editingSlot
      ? plmApi.updateDeliverable(
          project.id,
          editingSlot.id,
          {
            title: slotTitle.trim(),
            ...(keepsInactive(slotOwnerId, editingSlot.ownerId) ? {} : { ownerId: slotOwnerId }),
            required: slotRequired,
          },
          slotBaseVersion,
          ctx,
        )
      : plmApi.createDeliverable(
          project.id,
          {
            gateId: slotGateId,
            title: slotTitle.trim(),
            ownerId: slotOwnerId,
            required: slotRequired,
          },
          slotBaseVersion,
          ctx,
        );

  const handleSaveSlot = (e: React.FormEvent) => {
    e.preventDefault();
    const selectedAtStart = selectedIdRef.current;
    void form.save(sendSlot, {
      onSaved: (res, isSameForm) => {
        setListVersion((prev) => Math.max(prev, res.projectVersion));
        if (!isSameForm) return;
        if (!editingSlot && selectedIdRef.current === selectedAtStart) setSelectedDeliverableId(res.result.id);
        setSlotModalOpen(false);
      },
      onFailed: recheckAfter,
    });
  };

  const openCreateRevision = (d: Deliverable) => {
    const nextNo = (d.currentRevision?.revNo ?? 0) + 1;
    const defaultName = `${d.title.replace(/\s+/g, '_')}_v${nextNo}.pdf`;
    form.startForm();
    setRevBaseVersion(rowsVersion);
    setRevModalDeliverable(d);
    setRevNote('');
    setRevFileName(defaultName);
    setRevSizeBytes('');
    setRevSha256('');
  };

  const handleSaveRevision = (e: React.FormEvent) => {
    e.preventDefault();
    if (!revModalDeliverable) return;
    const selectedAtStart = selectedIdRef.current;
    void form.save(
      (ctx) =>
        plmApi.createRevision(
          project.id,
          revModalDeliverable.id,
          {
            note: revNote.trim() || null,
            fileName: revFileName.trim(),
            sizeBytes: Number(revSizeBytes),
            sha256: revSha256.trim().toLowerCase(),
          },
          revBaseVersion,
          ctx,
        ),
      {
        onSaved: (res, isSameForm) => {
          setListVersion((prev) => Math.max(prev, res.projectVersion));
          if (!isSameForm) return;
          setRevModalDeliverable(null);
          if (selectedIdRef.current === selectedAtStart) setSelectedDeliverableId(revModalDeliverable.id);
        },
      },
    );
  };

  const handleSubmitRevision = (e: React.FormEvent) => {
    e.preventDefault();
    if (!submitTarget || approverIds.length === 0) return;
    void form.save(
      (ctx) =>
        plmApi.submitRevision(
          project.id,
          submitTarget.deliverable.id,
          submitTarget.revision.id,
          { approverIds },
          submitBaseVersion,
          ctx,
        ),
      {
        onSaved: (res, isSameForm) => {
          setListVersion((prev) => Math.max(prev, res.projectVersion));
          if (!isSameForm) return;
          setSubmitTarget(null);
          setApproverIds([]);
        },
        onFailed: recheckAfter,
      },
    );
  };

  return (
    <div className="space-y-5" data-testid="deliverables-tab">
      <div className="flex flex-wrap items-center justify-between gap-3 bg-carbon-surface-1 border border-carbon-hairline px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="deliverable-gate-filter" className="text-xs font-semibold text-carbon-ink">
            단계 필터
          </label>
          <select
            id="deliverable-gate-filter"
            data-testid="deliverable-gate-filter"
            value={gateFilter}
            onChange={(e) => setGateFilter(e.target.value)}
            className="bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 text-xs text-carbon-ink"
          >
            <option value="ALL">전체 게이트</option>
            {gates.map((g) => (
              <option key={g.id} value={g.id}>
                {STAGE_SHORT[g.stage]} ({g.stage})
              </option>
            ))}
          </select>
        </div>

        <div ref={refreshRef} className="flex items-center gap-2">
          <Button variant="tertiary" size="sm" onKeyDown={ignoreHeldEnter} onClick={() => void loadDeliverables()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
          {isPm && !isReadOnly && (
            <Button
              variant="primary"
              size="sm"
              data-testid="open-create-deliverable-btn"
              disabled={openGates.length === 0}
              disabledReason="현재 OPEN 상태인 게이트가 없습니다."
              onClick={openCreateSlot}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              산출물 슬롯 등록
            </Button>
          )}
        </div>
      </div>

      <ErrorBanner
        error={error}
        onDismiss={() => setError(null)}
        onReload={() => {
          setError(null);
          void loadDeliverables();
          void revisionsQuery.reload();
        }}
      />
      <ErrorBanner
        error={readError}
        onDismiss={() => setReadError(null)}
        onReload={() => void loadDeliverables()}
        onRetry={unread || savedUnread ? undefined : loadDeliverables}
      />
      <ErrorBanner
        error={revisionError}
        onDismiss={() => setRevisionError(null)}
        onReload={() => {
          void loadDeliverables();
          void revisionsQuery.reload();
        }}
      />

      <SavedUnreadNotice
        show={savedUnread}
        error={listError}
        onRetry={loadDeliverables}
        onDone={focusRefresh}
      />
      <LoadFailed
        title="산출물 목록을 불러오지 못했습니다."
        show={unread && !savedUnread}
        error={listError}
        onRetry={loadDeliverables}
        onDone={focusRefresh}
      />

      {loading ? (
        <LoadingState label="산출물 목록을 불러오는 중입니다..." />
      ) : unread ? null : filteredDeliverables.length === 0 ? (
        <EmptyState
          title="등록된 산출물이 없습니다."
          description="OPEN 게이트에 필수 산출물 슬롯을 등록하고 개정 메타데이터를 관리하세요."
        />
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          {/* Deliverables List */}
          <TableScroll label="산출물 표" className="xl:col-span-7 border border-carbon-hairline bg-carbon-canvas">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                  <th className="py-2.5 px-3 font-semibold">단계</th>
                  <th className="py-2.5 px-3 font-semibold">산출물명</th>
                  <th className="py-2.5 px-3 font-semibold">소유자</th>
                  <th className="py-2.5 px-3 font-semibold">최신 개정</th>
                  <th className="py-2.5 px-3 font-semibold text-right">액션</th>
                </tr>
              </thead>
              <tbody>
                {filteredDeliverables.map((d) => {
                  const gate = gateById.get(d.gateId);
                  const rev = d.currentRevision;
                  const selected = d.id === selectedDeliverableId;
                  const highlighted = d.id === highlightDeliverableId;
                  const canModify = canModifyDeliverable(d);
                  const canCreateRev = canModify && !d.activeRequestId && rev?.status !== 'IN_REVIEW';
                  const canSubmitRev = canModify && Boolean(rev && rev.status === 'DRAFT' && !d.activeRequestId);
                  const canEditSlot = isPm && !isReadOnly && gate?.status === 'OPEN' && !d.activeRequestId;

                  return (
                    <tr
                      key={d.id}
                      data-testid={`deliverable-row-${d.id}`}
                      onClick={() => {
                        setSelectedDeliverableId(d.id);
                      }}
                      className={`border-b border-carbon-hairline cursor-pointer ${
                        selected || highlighted ? 'bg-carbon-selected' : 'hover:bg-carbon-hover'
                      }`}
                    >
                      <td className="py-3 px-3 whitespace-nowrap font-mono-num">
                        {gate ? STAGE_SHORT[gate.stage] : '—'}
                      </td>
                      <td className="cell-name py-3 px-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-carbon-ink text-sm">{d.title}</span>
                          {d.required && (
                            <span className="text-[11px] border border-carbon-hairline-strong bg-carbon-surface-1 px-1 text-carbon-ink">
                              필수
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-carbon-ink-muted">{userDisplayName(d.ownerId)}</td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        {rev ? (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono-num font-semibold text-carbon-ink">v{rev.revNo}</span>
                            <StatusBadge tone={revTone(rev.status)} label={REVISION_STATUS_LABELS[rev.status]} />
                          </div>
                        ) : (
                          <StatusBadge tone="neutral" label="빈 슬롯" />
                        )}
                      </td>
                      <td
                        className="py-3 px-3 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1">
                          {canEditSlot && (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={`${d.title} 슬롯 수정`}
                              data-testid={`edit-deliverable-btn-${d.id}`}
                              onClick={() => openEditSlot(d)}
                            >
                              <Edit2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </Button>
                          )}
                          {canModify && (
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid={`new-revision-btn-${d.id}`}
                              disabled={!canCreateRev}
                              disabledReason="결재 대기 중에는 새 개정을 추가할 수 없습니다."
                              onClick={() => openCreateRevision(d)}
                            >
                              <FilePlus2 className="w-3.5 h-3.5" aria-hidden="true" />
                              개정
                            </Button>
                          )}
                          {canModify && rev && (
                            <Button
                              variant="primary"
                              size="sm"
                              data-testid={`submit-revision-btn-${d.id}`}
                              disabled={!canSubmitRev}
                              disabledReason="최신 DRAFT 개정만 상신할 수 있습니다."
                              onClick={() => {
                                form.startForm();
                                setApproverIds([]);
                                setSubmitBaseVersion(rowsVersion);
                                setSubmitTarget({ deliverable: d, revision: rev });
                              }}
                            >
                              <Send className="w-3.5 h-3.5" aria-hidden="true" />
                              상신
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

          {/* Revision History Detail Pane (Metadata Only — NO file download button) */}
          <section
            className="xl:col-span-5 border border-carbon-hairline bg-carbon-canvas flex flex-col"
            aria-label="산출물 개정 이력"
            data-testid="revision-history-panel"
          >
            <div className="px-4 py-3 bg-carbon-surface-1 border-b border-carbon-hairline flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <History className="w-4 h-4 text-carbon-ink shrink-0" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-carbon-ink">
                  {selectedDeliverable ? `${selectedDeliverable.title} — 개정 이력` : '개정 이력'}
                </h3>
              </div>
              <span className="text-[11px] text-carbon-ink-muted shrink-0">메타데이터 전용 (실파일 미저장)</span>
            </div>

            <div ref={revisionsRef} tabIndex={-1} className="p-4 flex-1 focus:outline-none">
              <LoadFailed
                title="개정 이력을 불러오지 못했습니다."
                show={selectedDeliverable !== null && revisionsQuery.status === 'error'}
                error={revisionsQuery.error}
                onRetry={revisionsQuery.reload}
                onDone={() => revisionsRef.current?.focus()}
              />
              {!selectedDeliverable ? (
                <p className="text-xs text-carbon-ink-muted">산출물을 선택하면 개정 이력을 확인할 수 있습니다.</p>
              ) : revisionsQuery.loading ? (
                <LoadingState label="개정 이력을 불러오는 중입니다..." />
              ) : revisionsQuery.status === 'error' ? null : revisions.length === 0 ? (
                <EmptyState
                  title="등록된 개정이 없습니다."
                  description="이 산출물은 빈 슬롯 상태입니다. 새 개정을 등록해 파일 메타데이터를 기록하세요."
                />
              ) : (
                <div className="space-y-3">
                  {revisions.map((r) => (
                    <article
                      key={r.id}
                      data-testid={`revision-item-v${r.revNo}`}
                      className="border border-carbon-hairline bg-carbon-surface-1 p-3.5 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-sm font-semibold text-carbon-ink">v{r.revNo}</span>
                          <StatusBadge tone={revTone(r.status)} label={REVISION_STATUS_LABELS[r.status]} />
                        </div>
                        <span className="font-mono-num text-carbon-ink-muted">{formatUtcDateTime(r.createdAt)}</span>
                      </div>

                      {r.note && <p className="text-carbon-ink">{r.note}</p>}

                      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 bg-carbon-canvas border border-carbon-hairline p-2.5">
                        <div>
                          <dt className="text-[11px] text-carbon-ink-muted">파일 표시명</dt>
                          <dd className="font-mono-num text-carbon-ink break-all">{r.fileName}</dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-carbon-ink-muted">크기 / 작성자</dt>
                          <dd className="font-mono-num text-carbon-ink">
                            {formatBytes(r.sizeBytes)} · {userDisplayName(r.createdBy)}
                          </dd>
                        </div>
                        <div className="col-span-2">
                          <dt className="text-[11px] text-carbon-ink-muted">SHA-256</dt>
                          <dd className="font-mono-num text-[11px] text-carbon-ink-muted break-all">{r.sha256}</dd>
                        </div>
                      </dl>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Create / Edit Slot Modal */}
      <Modal
        open={slotModalOpen}
        title={editingSlot ? '산출물 슬롯 수정' : '산출물 슬롯 등록'}
        subtitle="OPEN 상태인 게이트에만 산출물 슬롯을 생성하거나 수정할 수 있습니다."
        onClose={() => setSlotModalOpen(false)}
        testId="deliverable-slot-modal"
      >
        <form onSubmit={handleSaveSlot} className="space-y-4">
          <ErrorBanner
            error={error}
            onDismiss={() => setError(null)}
            onReload={() => {
              setError(null);
              setSlotModalOpen(false);
              void loadDeliverables();
            }}
          />
          <ErrorBanner error={rechooseOwner} />

          {!editingSlot && (
            <div>
              <label htmlFor="slot-gate-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                대상 게이트 *
              </label>
              <select
                id="slot-gate-select"
                data-testid="slot-gate-select"
                required
                value={slotGateId}
                onChange={(e) => setSlotGateId(e.target.value)}
                className="carbon-input"
              >
                {openGates.map((g) => (
                  <option key={g.id} value={g.id}>
                    {STAGE_SHORT[g.stage]} ({g.stage})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label htmlFor="slot-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              산출물명 *
            </label>
            <input
              id="slot-title-input"
              data-testid="slot-title-input"
              type="text"
              required
              value={slotTitle}
              onChange={(e) => setSlotTitle(e.target.value)}
              placeholder="예: 시스템 요구사항 정의서"
              className="carbon-input"
            />
          </div>

          <div>
            <label htmlFor="slot-owner-select" className="block text-xs font-semibold text-carbon-ink mb-1">
              소유자 (PM 또는 MEMBER) *
            </label>
            <select
              id="slot-owner-select"
              data-testid="slot-owner-select"
              required
              value={slotOwnerId}
              onChange={(e) => setSlotOwnerId(e.target.value)}
              className="carbon-input"
            >
              {ownerCandidates.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {memberLabel(m)} ({m.role})
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-carbon-ink cursor-pointer">
            <input
              type="checkbox"
              checked={slotRequired}
              onChange={(e) => setSlotRequired(e.target.checked)}
              data-testid="slot-required-checkbox"
            />
            게이트 통과 필수 산출물
          </label>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setSlotModalOpen(false)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving || rechooseOwner !== null} data-testid="save-slot-btn">
              {form.saving ? '저장 중...' : editingSlot ? '수정 저장' : '슬롯 등록'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* New Revision Modal */}
      <Modal
        open={Boolean(revModalDeliverable)}
        title={revModalDeliverable ? `${revModalDeliverable.title} — 새 개정 등록` : '새 개정 등록'}
        subtitle="이전 개정과 파일 메타데이터는 덮어쓰지 않고 보존됩니다. 실파일은 전송하지 않습니다."
        onClose={() => setRevModalDeliverable(null)}
        testId="revision-create-modal"
      >
        <form onSubmit={handleSaveRevision} className="space-y-4">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />

          <div>
            <label htmlFor="rev-note-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              개정 사유 / 변경 메모
            </label>
            <textarea
              id="rev-note-input"
              data-testid="rev-note-input"
              rows={2}
              value={revNote}
              onChange={(e) => setRevNote(e.target.value)}
              placeholder="예: 시험 조건 보완 및 QA 의견 반영"
              className="carbon-input"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="rev-filename-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                파일 표시명 * (경로 구분자 제외)
              </label>
              <input
                id="rev-filename-input"
                data-testid="rev-filename-input"
                type="text"
                required
                value={revFileName}
                onChange={(e) => setRevFileName(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="rev-size-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                파일 크기 (bytes) *
              </label>
              <input
                id="rev-size-input"
                data-testid="rev-size-input"
                type="number"
                min={0}
                required
                value={revSizeBytes}
                onChange={(e) => setRevSizeBytes(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
          </div>

          <div>
            <label htmlFor="rev-sha256-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              SHA-256 해시 * (16진수 64자리)
            </label>
            <input
              id="rev-sha256-input"
              data-testid="rev-sha256-input"
              type="text"
              required
              pattern="\s*[0-9a-fA-F]{64}\s*"
              title="숫자와 a~f로 된 16진수 64자리를 입력하세요. 대문자도 됩니다."
              value={revSha256}
              onChange={(e) => setRevSha256(e.target.value)}
              className="carbon-input font-mono-num text-xs"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setRevModalDeliverable(null)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving} data-testid="save-revision-btn">
              {form.saving ? '등록 중...' : '새 개정 저장'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Submit Revision Modal */}
      <Modal
        open={Boolean(submitTarget)}
        title={submitTarget ? `${submitTarget.deliverable.title} v${submitTarget.revision.revNo} 결재 상신` : '개정 상신'}
        subtitle="활성 APPROVER 멤버 중 1~3명을 순서대로 선택하세요."
        onClose={() => setSubmitTarget(null)}
        testId="submit-revision-modal"
      >
        <form onSubmit={handleSubmitRevision} className="space-y-4">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
          <ErrorBanner error={rechooseApprovers} />

          {eligibleApprovers.length === 0 ? (
            <p className="text-xs text-carbon-ink-muted bg-carbon-surface-1 p-3 border border-carbon-hairline">
              선택 가능한 활성 APPROVER 멤버가 없습니다.
            </p>
          ) : (
            <div className="border border-carbon-hairline divide-y divide-carbon-hairline">
              {eligibleApprovers.map((m) => {
                const idx = approverIds.indexOf(m.userId);
                const checked = idx >= 0;
                return (
                  <label
                    key={m.userId}
                    className={`flex items-center justify-between px-3 py-2.5 cursor-pointer text-sm ${
                      checked ? 'bg-carbon-selected' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleApprover(m.userId)}
                        data-testid={`rev-approver-checkbox-${m.userId}`}
                      />
                      <span>{approverLabel(m)}</span>
                    </span>
                    {checked && <StatusBadge tone="info" label={`${idx + 1}차 결재`} />}
                  </label>
                );
              })}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setSubmitTarget(null)}>
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={form.saving || approverIds.length === 0 || rechooseApprovers !== null}
              data-testid="confirm-submit-revision-btn"
            >
              {form.saving ? '상신 중...' : '결재 상신'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
