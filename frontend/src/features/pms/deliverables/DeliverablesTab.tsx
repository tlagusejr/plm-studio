import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FilePlus2, History, Plus, Send, Edit2, RefreshCw } from 'lucide-react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import { createLinkedAbortController } from '../../../api/dateUtils';
import {
  formatBytes,
  formatUtcDateTime,
  REVISION_STATUS_LABELS,
  STAGE_SHORT,
} from '../../../api/labels';
import type { Deliverable, Gate, Member, Project, Revision } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';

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

function makeDeterministicSha256(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const parts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    parts.push((h1 >>> 0).toString(16).padStart(8, '0'));
  }
  return parts.join('');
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
  const { currentUser, sessionEpoch, getRequestContext, userDisplayName } = useSession();

  const [deliverables, setDeliverables] = useState<Deliverable[]>([]);
  const [listVersion, setListVersion] = useState<number>(project.projectVersion);
  const [listLoaded, setListLoaded] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | string | null>(null);
  const [gateFilter, setGateFilter] = useState<string>(initialGateId || 'ALL');

  const [selectedDeliverableId, setSelectedDeliverableId] = useState<string | null>(highlightDeliverableId ?? null);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);

  // Create/Edit Slot Modal (baseVersion pinned to list snapshot version when modal opens)
  const [slotModalOpen, setSlotModalOpen] = useState(false);
  const [slotBaseVersion, setSlotBaseVersion] = useState<number>(project.projectVersion);
  const [editingSlot, setEditingSlot] = useState<Deliverable | null>(null);
  const [slotGateId, setSlotGateId] = useState('');
  const [slotTitle, setSlotTitle] = useState('');
  const [slotOwnerId, setSlotOwnerId] = useState('');
  const [slotRequired, setSlotRequired] = useState(true);
  const [savingSlot, setSavingSlot] = useState(false);

  // Create Revision Modal
  const [revModalDeliverable, setRevModalDeliverable] = useState<Deliverable | null>(null);
  const [revBaseVersion, setRevBaseVersion] = useState<number>(project.projectVersion);
  const [revNote, setRevNote] = useState('');
  const [revFileName, setRevFileName] = useState('');
  const [revSizeBytes, setRevSizeBytes] = useState('102400');
  const [revSha256, setRevSha256] = useState('');
  const [savingRev, setSavingRev] = useState(false);

  // Submit Revision Modal
  const [submitTarget, setSubmitTarget] = useState<{ deliverable: Deliverable; revision: Revision } | null>(null);
  const [submitBaseVersion, setSubmitBaseVersion] = useState<number>(project.projectVersion);
  const [approverIds, setApproverIds] = useState<string[]>([]);
  const [submittingRev, setSubmittingRev] = useState(false);

  const epochRef = useRef(sessionEpoch);
  const projectIdRef = useRef(project.id);
  const selectedIdRef = useRef(selectedDeliverableId);
  const listSeqRef = useRef(0);
  const revSeqRef = useRef(0);
  const revAbortRef = useRef<(() => void) | null>(null);
  // Bumped whenever a form opens, so a late response for a dismissed form cannot touch the one opened after it
  const formSeqRef = useRef(0);

  epochRef.current = sessionEpoch;
  projectIdRef.current = project.id;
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
  }, [sessionEpoch]);

  const loadDeliverables = useCallback(async () => {
    const reqEpoch = epochRef.current;
    const reqProjectId = project.id;
    const seq = ++listSeqRef.current;
    const baseCtx = getRequestContext();
    const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
    const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };

    setLoading(true);
    setError(null);
    try {
      const res = await plmApi.listDeliverables(reqProjectId, ctx);
      if (
        listSeqRef.current !== seq ||
        epochRef.current !== reqEpoch ||
        projectIdRef.current !== reqProjectId
      ) {
        return;
      }
      setDeliverables(res.items);
      setListVersion(res.projectVersion);
      setListLoaded(true);

      if (res.projectVersion > project.projectVersion) {
        onRemoteVersionDetected(res.projectVersion);
      }

      // Only keep a selectedDeliverableId that actually exists in loaded deliverables (prevents 404 on invalid/gateId highlight)
      setSelectedDeliverableId((prev) => {
        if (prev && res.items.some((d) => d.id === prev)) return prev;
        return res.items[0]?.id ?? null;
      });
    } catch (err) {
      if (
        isAbortError(err) ||
        listSeqRef.current !== seq ||
        epochRef.current !== reqEpoch ||
        projectIdRef.current !== reqProjectId
      ) {
        return;
      }
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      cleanup();
      if (
        listSeqRef.current === seq &&
        epochRef.current === reqEpoch &&
        projectIdRef.current === reqProjectId
      ) {
        setLoading(false);
      }
    }
  }, [project.id, project.projectVersion, getRequestContext, onRemoteVersionDetected]);

  const loadRevisions = useCallback(
    async (deliverableId: string) => {
      // Abort any previous in-flight /revisions request immediately
      revAbortRef.current?.();

      const reqEpoch = epochRef.current;
      const reqProjectId = project.id;
      const seq = ++revSeqRef.current;
      const baseCtx = getRequestContext();
      const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
      const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };

      revAbortRef.current = () => {
        controller.abort();
        cleanup();
      };

      setRevisions([]);
      setLoadingRevisions(true);
      try {
        const res = await plmApi.listRevisions(reqProjectId, deliverableId, ctx);
        if (
          revSeqRef.current !== seq ||
          epochRef.current !== reqEpoch ||
          projectIdRef.current !== reqProjectId ||
          selectedIdRef.current !== deliverableId
        ) {
          return;
        }
        setRevisions(res.items);
        // Auxiliary GET /revisions MUST NOT overwrite listVersion or projectVersion!
        if (res.projectVersion > listVersion) {
          onRemoteVersionDetected(res.projectVersion);
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          revSeqRef.current !== seq ||
          epochRef.current !== reqEpoch ||
          projectIdRef.current !== reqProjectId ||
          selectedIdRef.current !== deliverableId
        ) {
          return;
        }
        setError(err instanceof ApiError ? err : String(err));
      } finally {
        cleanup();
        if (
          revSeqRef.current === seq &&
          epochRef.current === reqEpoch &&
          projectIdRef.current === reqProjectId &&
          selectedIdRef.current === deliverableId
        ) {
          setLoadingRevisions(false);
        }
      }
    },
    [project.id, listVersion, getRequestContext, onRemoteVersionDetected],
  );

  useEffect(() => {
    void loadDeliverables();
  }, [loadDeliverables, sessionEpoch]);

  const selectedDeliverable = useMemo(
    () => deliverables.find((d) => d.id === selectedDeliverableId) ?? null,
    [deliverables, selectedDeliverableId],
  );

  // Only fetch revisions once list is loaded AND selectedDeliverable exists in the list!
  useEffect(() => {
    if (listLoaded && selectedDeliverable) {
      void loadRevisions(selectedDeliverable.id);
    } else {
      revAbortRef.current?.();
      revAbortRef.current = null;
      setRevisions([]);
      setLoadingRevisions(false);
    }
    return () => {
      revAbortRef.current?.();
      revAbortRef.current = null;
    };
  }, [listLoaded, selectedDeliverable?.id, loadRevisions, sessionEpoch]);

  const gateById = useMemo(() => {
    const map = new Map<string, Gate>();
    for (const g of gates) map.set(g.id, g);
    return map;
  }, [gates]);

  const openGates = useMemo(() => gates.filter((g) => g.status === 'OPEN'), [gates]);
  const ownerCandidates = useMemo(() => members.filter((m) => m.role === 'PM' || m.role === 'MEMBER'), [members]);
  const eligibleApprovers = useMemo(
    () => members.filter((m) => m.role === 'APPROVER' && m.userId !== currentUser?.id),
    [members, currentUser],
  );

  const filteredDeliverables = useMemo(() => {
    if (gateFilter === 'ALL') return deliverables;
    return deliverables.filter((d) => d.gateId === gateFilter);
  }, [deliverables, gateFilter]);

  const canModifyDeliverable = (d: Deliverable): boolean => {
    if (isReadOnly) return false;
    const gate = gateById.get(d.gateId);
    if (!gate || gate.status !== 'OPEN') return false;
    if (isPm) return true;
    return isMember && d.ownerId === currentUser?.id;
  };

  const openCreateSlot = () => {
    setError(null);
    setEditingSlot(null);
    setSlotBaseVersion(listVersion);
    setSlotGateId((gateFilter !== 'ALL' && openGates.some((g) => g.id === gateFilter) ? gateFilter : openGates[0]?.id) ?? '');
    setSlotTitle('');
    setSlotOwnerId(ownerCandidates[0]?.userId ?? currentUser?.id ?? '');
    setSlotRequired(true);
    formSeqRef.current += 1;
    setSavingSlot(false);
    setSlotModalOpen(true);
  };

  const openEditSlot = (d: Deliverable) => {
    setError(null);
    setEditingSlot(d);
    setSlotBaseVersion(listVersion);
    setSlotGateId(d.gateId);
    setSlotTitle(d.title);
    setSlotOwnerId(d.ownerId);
    setSlotRequired(d.required);
    formSeqRef.current += 1;
    setSavingSlot(false);
    setSlotModalOpen(true);
  };

  const handleSaveSlot = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSavingSlot(true);
    const formSeq = formSeqRef.current;
    const isSameForm = () => formSeqRef.current === formSeq;
    const selectedAtStart = selectedIdRef.current;
    try {
      if (!editingSlot) {
        const res = await plmApi.createDeliverable(
          project.id,
          {
            gateId: slotGateId,
            title: slotTitle.trim(),
            ownerId: slotOwnerId,
            required: slotRequired,
          },
          slotBaseVersion,
          getRequestContext(),
        );
        setListVersion(res.projectVersion);
        if (isSameForm() && selectedIdRef.current === selectedAtStart) setSelectedDeliverableId(res.result.id);
      } else {
        const res = await plmApi.updateDeliverable(
          project.id,
          editingSlot.id,
          {
            title: slotTitle.trim(),
            ownerId: slotOwnerId,
            required: slotRequired,
          },
          slotBaseVersion,
          getRequestContext(),
        );
        setListVersion(res.projectVersion);
      }
      if (isSameForm()) setSlotModalOpen(false);
      await loadDeliverables();
      await onReloadProject();
    } catch (err) {
      if (isAbortError(err) || !isSameForm()) return;
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      if (isSameForm()) setSavingSlot(false);
    }
  };

  const openCreateRevision = (d: Deliverable) => {
    setError(null);
    const nextNo = (d.currentRevision?.revNo ?? 0) + 1;
    const defaultName = `${d.title.replace(/\s+/g, '_')}_v${nextNo}.pdf`;
    formSeqRef.current += 1;
    setSavingRev(false);
    setRevBaseVersion(listVersion);
    setRevModalDeliverable(d);
    setRevNote('');
    setRevFileName(defaultName);
    setRevSizeBytes('248320');
    setRevSha256(makeDeterministicSha256(`${d.id}-${defaultName}-${Date.now()}`));
  };

  const handleSaveRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revModalDeliverable) return;
    setError(null);
    setSavingRev(true);
    const formSeq = formSeqRef.current;
    const isSameForm = () => formSeqRef.current === formSeq;
    const selectedAtStart = selectedIdRef.current;
    try {
      const res = await plmApi.createRevision(
        project.id,
        revModalDeliverable.id,
        {
          note: revNote.trim() || null,
          fileName: revFileName.trim(),
          sizeBytes: Number(revSizeBytes),
          sha256: revSha256.trim().toLowerCase(),
        },
        revBaseVersion,
        getRequestContext(),
      );
      setListVersion(res.projectVersion);
      if (isSameForm()) {
        setRevModalDeliverable(null);
        if (selectedIdRef.current === selectedAtStart) setSelectedDeliverableId(revModalDeliverable.id);
      }
      // The new listVersion already re-fetches the selected deliverable's revisions
      await loadDeliverables();
      await onReloadProject();
    } catch (err) {
      if (isAbortError(err) || !isSameForm()) return;
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      if (isSameForm()) setSavingRev(false);
    }
  };

  const toggleApprover = (uid: string) => {
    setApproverIds((prev) => {
      if (prev.includes(uid)) return prev.filter((id) => id !== uid);
      if (prev.length >= 3) return prev;
      return [...prev, uid];
    });
  };

  const handleSubmitRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submitTarget || approverIds.length === 0) return;
    setError(null);
    setSubmittingRev(true);
    const formSeq = formSeqRef.current;
    const isSameForm = () => formSeqRef.current === formSeq;
    try {
      const res = await plmApi.submitRevision(
        project.id,
        submitTarget.deliverable.id,
        submitTarget.revision.id,
        { approverIds },
        submitBaseVersion,
        getRequestContext(),
      );
      setListVersion(res.projectVersion);
      if (isSameForm()) {
        setSubmitTarget(null);
        setApproverIds([]);
      }
      await loadDeliverables();
      await onReloadProject();
    } catch (err) {
      if (isAbortError(err) || !isSameForm()) return;
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      if (isSameForm()) setSubmittingRev(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="deliverables-tab">
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#f4f4f4] border border-[#e0e0e0] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="deliverable-gate-filter" className="text-xs font-semibold text-[#161616]">
            단계 필터
          </label>
          <select
            id="deliverable-gate-filter"
            data-testid="deliverable-gate-filter"
            value={gateFilter}
            onChange={(e) => setGateFilter(e.target.value)}
            className="bg-white border border-[#e0e0e0] px-2.5 py-1.5 text-xs text-[#161616]"
          >
            <option value="ALL">전체 게이트</option>
            {gates.map((g) => (
              <option key={g.id} value={g.id}>
                {STAGE_SHORT[g.stage]} ({g.stage})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="tertiary" size="sm" onClick={() => void loadDeliverables()}>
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
          if (selectedDeliverable) void loadRevisions(selectedDeliverable.id);
        }}
      />

      {loading ? (
        <LoadingState label="산출물 목록을 불러오는 중입니다..." />
      ) : filteredDeliverables.length === 0 ? (
        <EmptyState
          title="등록된 산출물이 없습니다."
          description="OPEN 게이트에 필수 산출물 슬롯을 등록하고 개정 메타데이터를 관리하세요."
        />
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          {/* Deliverables List */}
          <div className="xl:col-span-7 border border-[#e0e0e0] bg-white overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-[#525252]">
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
                        if (d.id !== selectedDeliverableId) {
                          setRevisions([]);
                          setSelectedDeliverableId(d.id);
                        }
                      }}
                      className={`border-b border-[#e0e0e0] cursor-pointer ${
                        selected || highlighted ? 'bg-[#edf5ff]' : 'hover:bg-[#f4f4f4]'
                      }`}
                    >
                      <td className="py-3 px-3 whitespace-nowrap font-mono-num">
                        {gate ? STAGE_SHORT[gate.stage] : '—'}
                      </td>
                      <td className="py-3 px-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-[#161616] text-sm">{d.title}</span>
                          {d.required && (
                            <span className="text-[11px] border border-[#161616] bg-[#f4f4f4] px-1 text-[#161616]">
                              필수
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-[#525252]">{userDisplayName(d.ownerId)}</td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        {rev ? (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono-num font-semibold text-[#161616]">v{rev.revNo}</span>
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
                                setError(null);
                                setApproverIds([]);
                                formSeqRef.current += 1;
                                setSubmittingRev(false);
                                setSubmitBaseVersion(listVersion);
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
          </div>

          {/* Revision History Detail Pane (Metadata Only — NO file download button) */}
          <section
            className="xl:col-span-5 border border-[#e0e0e0] bg-white flex flex-col"
            aria-label="산출물 개정 이력"
            data-testid="revision-history-panel"
          >
            <div className="px-4 py-3 bg-[#f4f4f4] border-b border-[#e0e0e0] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <History className="w-4 h-4 text-[#161616] shrink-0" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-[#161616] truncate">
                  {selectedDeliverable ? `${selectedDeliverable.title} — 개정 이력` : '개정 이력'}
                </h3>
              </div>
              <span className="text-[11px] text-[#525252] shrink-0">메타데이터 전용 (실파일 미저장)</span>
            </div>

            <div className="p-4 flex-1">
              {!selectedDeliverable ? (
                <p className="text-xs text-[#525252]">산출물을 선택하면 개정 이력을 확인할 수 있습니다.</p>
              ) : loadingRevisions ? (
                <LoadingState label="개정 이력을 불러오는 중입니다..." />
              ) : revisions.length === 0 ? (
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
                      className="border border-[#e0e0e0] bg-[#f4f4f4] p-3.5 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-sm font-semibold text-[#161616]">v{r.revNo}</span>
                          <StatusBadge tone={revTone(r.status)} label={REVISION_STATUS_LABELS[r.status]} />
                        </div>
                        <span className="font-mono-num text-[#525252]">{formatUtcDateTime(r.createdAt)}</span>
                      </div>

                      {r.note && <p className="text-[#161616]">{r.note}</p>}

                      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 bg-white border border-[#e0e0e0] p-2.5">
                        <div>
                          <dt className="text-[11px] text-[#525252]">파일 표시명</dt>
                          <dd className="font-mono-num text-[#161616] break-all">{r.fileName}</dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-[#525252]">크기 / 작성자</dt>
                          <dd className="font-mono-num text-[#161616]">
                            {formatBytes(r.sizeBytes)} · {userDisplayName(r.createdBy)}
                          </dd>
                        </div>
                        <div className="col-span-2">
                          <dt className="text-[11px] text-[#525252]">SHA-256</dt>
                          <dd className="font-mono-num text-[11px] text-[#525252] break-all">{r.sha256}</dd>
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

          {!editingSlot && (
            <div>
              <label htmlFor="slot-gate-select" className="block text-xs font-semibold text-[#161616] mb-1">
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
            <label htmlFor="slot-title-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
            <label htmlFor="slot-owner-select" className="block text-xs font-semibold text-[#161616] mb-1">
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
                  {m.displayName} ({m.role})
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-[#161616] cursor-pointer">
            <input
              type="checkbox"
              checked={slotRequired}
              onChange={(e) => setSlotRequired(e.target.checked)}
              data-testid="slot-required-checkbox"
            />
            게이트 통과 필수 산출물
          </label>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
            <Button variant="tertiary" onClick={() => setSlotModalOpen(false)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={savingSlot} data-testid="save-slot-btn">
              {savingSlot ? '저장 중...' : editingSlot ? '수정 저장' : '슬롯 등록'}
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
            <label htmlFor="rev-note-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="rev-filename-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="rev-size-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
            <label htmlFor="rev-sha256-input" className="block text-xs font-semibold text-[#161616] mb-1">
              SHA-256 해시 * (소문자 16진수 64자리)
            </label>
            <input
              id="rev-sha256-input"
              data-testid="rev-sha256-input"
              type="text"
              required
              pattern="[0-9a-f]{64}"
              value={revSha256}
              onChange={(e) => setRevSha256(e.target.value)}
              className="carbon-input font-mono-num text-xs"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
            <Button variant="tertiary" onClick={() => setRevModalDeliverable(null)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={savingRev} data-testid="save-revision-btn">
              {savingRev ? '등록 중...' : '새 개정 저장'}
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

          {eligibleApprovers.length === 0 ? (
            <p className="text-xs text-[#525252] bg-[#f4f4f4] p-3 border border-[#e0e0e0]">
              선택 가능한 활성 APPROVER 멤버가 없습니다.
            </p>
          ) : (
            <div className="border border-[#e0e0e0] divide-y divide-[#e0e0e0]">
              {eligibleApprovers.map((m) => {
                const idx = approverIds.indexOf(m.userId);
                const checked = idx >= 0;
                return (
                  <label
                    key={m.userId}
                    className={`flex items-center justify-between px-3 py-2.5 cursor-pointer text-sm ${
                      checked ? 'bg-[#edf5ff]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleApprover(m.userId)}
                        data-testid={`rev-approver-checkbox-${m.userId}`}
                      />
                      <span>{m.displayName}</span>
                    </span>
                    {checked && <StatusBadge tone="info" label={`${idx + 1}차 결재`} />}
                  </label>
                );
              })}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
            <Button variant="tertiary" onClick={() => setSubmitTarget(null)}>
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={submittingRev || approverIds.length === 0}
              data-testid="confirm-submit-revision-btn"
            >
              {submittingRev ? '상신 중...' : '결재 상신'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
