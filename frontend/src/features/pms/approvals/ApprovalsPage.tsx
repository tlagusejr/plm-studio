import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Check, RefreshCw, Undo2, XCircle, ArrowRight } from 'lucide-react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import { createLinkedAbortController } from '../../../api/dateUtils';
import {
  APPROVAL_STATUS_LABELS,
  formatUtcDateTime,
  STEP_STATUS_LABELS,
} from '../../../api/labels';
import type { Approval, ApprovalBox, ApprovalStatus, ApprovalStepStatus, Violation } from '../../../api/types';
import { violationToUrl } from '../../../api/violations';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { ignoreHeldEnter } from '../common/heldEnter';
import { LoadFailed } from '../common/readNotices';
import { ApprovalImpactNotice, EcoImpactEvidenceSection, useApprovalImpactEvidence } from '../../pdm/change/EcoImpactEvidence';
import { ApprovalMbomWarnings } from '../../pdm/change/MbomWarnings';
import { bomUrl, documentUrl, ecnUrl, ecoUrl, ecrUrl, partUrl } from '../../pdm/common/pdmLinks';
import { type ApprovalSession, type DraftPurpose, useApprovalSession } from './useApprovalSession';

const ACCESS_LOST = new Set([401, 403, 404]);

function accessLost(err: unknown): err is ApiError {
  return err instanceof ApiError && ACCESS_LOST.has(err.status);
}

/**
 * Whether a list row shows a later state than a pending detail. Any write in the scope raises the version,
 * so a detail that is still pending can also be on an old step or carry an If-Match the server will refuse.
 */
function isAhead(item: Approval, detail: Approval): boolean {
  if (detail.status !== 'PENDING') return false;
  if (item.status !== 'PENDING' || item.projectVersion > detail.projectVersion) return true;
  return item.projectVersion === detail.projectVersion && item.currentSeq !== detail.currentSeq;
}

function approvalTone(st: ApprovalStatus): BadgeTone {
  switch (st) {
    case 'APPROVED':
      return 'success';
    case 'PENDING':
      return 'warning';
    case 'REJECTED':
      return 'error';
    case 'WITHDRAWN':
      return 'neutral';
  }
}

function stepTone(st: ApprovalStepStatus): BadgeTone {
  switch (st) {
    case 'APPROVED':
      return 'success';
    case 'PENDING':
      return 'warning';
    case 'REJECTED':
      return 'error';
    case 'WAITING':
      return 'info';
    case 'CANCELLED':
      return 'neutral';
  }
}

/** 좁은 폭에서 접힌 목록이 보여 주는 결재 수. 고른 결재도 이 안에 든다. */
const FOLDED_LIST_SIZE = 3;

export const ApprovalsPage: React.FC<{ session?: ApprovalSession }> = ({ session: sharedSession }) => {
  const session = useApprovalSession(sharedSession);
  const { refreshMe } = useSession();
  const current = useSyncExternalStore(session.subscribe, session.current);
  useLayoutEffect(() => {
    if (current) return;
    session.beginCheck();
    refreshMe();
  }, [current, refreshMe, session]);
  return current ? <ApprovalInbox session={session} /> : <LoadingState />;
};

const ApprovalInbox: React.FC<{ session: ApprovalSession }> = ({ session }) => {
  const locale = useCurrentLocale();
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const withdrawalRef = useRef<HTMLTextAreaElement>(null);
  const refocusRef = useRef<{ id: string; purpose: DraftPurpose } | null>(null);
  const { currentUser, sessionEpoch, getRequestContext, userDisplayName } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { key: locationKey } = useLocation();

  const box: ApprovalBox = searchParams.get('box') === 'sent' ? 'sent' : 'mine';
  const paramId = searchParams.get('id');

  const [items, setItems] = useState<Approval[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Approval | null>(null);
  // Only affects widths below lg, where the list sits above the detail
  const [listExpanded, setListExpanded] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [comment, setComment] = useState('');
  // Kept apart from the decision comment: a withdrawal reason must never be sent as a rejection reason, or the reverse
  const [withdrawal, setWithdrawal] = useState('');
  const [invalidReason, setInvalidReason] = useState(false);
  const clearText = () => {
    setComment('');
    setWithdrawal('');
  };
  // The approval whose detail was read again because the refreshed list had moved past it
  const [changedId, setChangedId] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState(() => new Set(session.pending));
  const [listError, setListError] = useState<ApiError | string | null>(null);
  // Stays after the error banner is dismissed, so an unread list never looks like an empty one
  const [listFailure, setListFailure] = useState<{ error: unknown } | null>(null);
  const [detailError, setDetailError] = useState<ApiError | string | null>(null);
  // Stays after the error banner is dismissed, so a failed detail never looks like a loading one
  const [detailFailure, setDetailFailure] = useState<{ id: string; status?: number } | null>(null);

  // Drop everything that belongs to the previous user/box before it can render or trigger a request
  const viewKey = `${sessionEpoch}:${box}`;
  const [renderedViewKey, setRenderedViewKey] = useState(viewKey);
  if (renderedViewKey !== viewKey) {
    setRenderedViewKey(viewKey);
    setSelectedId(null);
    setDetail(null);
    setItems([]);
    setListExpanded(false);
    clearText();
    setInvalidReason(false);
    setListError(null);
    setDetailError(null);
    setDetailFailure(null);
    setListFailure(null);
    setLoadingList(true);
  }

  // Every navigation to a linked approval, even to the same address, opens it again. Drop the previous target before it can
  // render, so nothing else can be decided until the linked one is confirmed. A comment stays only with its own approval.
  const [linkVisit, setLinkVisit] = useState({ locationKey, count: 0 });
  if (linkVisit.locationKey !== locationKey) {
    setLinkVisit({ locationKey, count: linkVisit.count + (paramId ? 1 : 0) });
    if (paramId) {
      if (selectedId !== paramId) {
        setSelectedId(null);
        clearText();
      }
      setDetail(null);
      setInvalidReason(false);
      setListError(null);
      setDetailError(null);
      setLoadingList(true);
    }
  }
  const visitCount = linkVisit.count;

  const listRef = useRef<HTMLDivElement | null>(null);
  const epochRef = useRef(sessionEpoch);
  const sessionRef = useRef(session);
  const selectedIdRef = useRef(selectedId);
  const itemsRef = useRef(items);
  const detailRef = useRef(detail);
  const loadingDetailRef = useRef(loadingDetail);
  /** 이 화면에서 내가 결정한 결과. 그 때문에 목록에서 빠진 것을 남의 변경으로 알리지 않는다. */
  const decidedRef = useRef({ session, results: new Map<string, Approval>() });
  // 앞선 사용자의 결정은 다음 사용자에게 남의 변경이다.
  if (decidedRef.current.session !== session) decidedRef.current = { session, results: new Map() };
  const listSeqRef = useRef(0);
  // Counts applied lists, so a detail requested before one of them is known to be possibly older
  const listReadRef = useRef(0);
  const detailSeqRef = useRef(0);
  const detailAbortRef = useRef<(() => void) | null>(null);
  // The link visit whose approval has been opened, whether that approval was outside the list,
  // and whether the user has picked an approval in the list since
  const openedLinkRef = useRef<{ link: string; outside: boolean; picked: boolean } | null>(null);
  const link = `${visitCount}:${box}:${paramId}`;

  epochRef.current = sessionEpoch;
  sessionRef.current = session;
  selectedIdRef.current = selectedId;
  itemsRef.current = items;
  detailRef.current = detail;
  loadingDetailRef.current = loadingDetail;

  const loadDetail = useCallback(
    async (id: string) => {
      detailAbortRef.current?.();

      const reqEpoch = epochRef.current;
      const seq = ++detailSeqRef.current;
      const listRead = listReadRef.current;
      const isCurrent = () =>
        detailSeqRef.current === seq &&
        epochRef.current === reqEpoch &&
        selectedIdRef.current === id;
      const baseCtx = getRequestContext();
      const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
      const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };

      detailAbortRef.current = () => {
        controller.abort();
        cleanup();
      };

      setDetail(null);
      setDetailError(null);
      setDetailFailure(null);
      setLoadingDetail(true);
      try {
        const res = await plmApi.getApproval(id, ctx);
        if (!isCurrent() || !sessionRef.current.check()) return;
        const listed = itemsRef.current.find((item) => item.id === id);
        if (listRead !== listReadRef.current && listed && isAhead(listed, res)) {
          // A list read after this request began already shows a later step. Never show the older actions.
          // The next request starts after that list, so its answer is accepted as is and this cannot loop.
          setChangedId(id);
          void loadDetail(id);
          return;
        }
        setDetail(res);
      } catch (err) {
        if (isAbortError(err) || !isCurrent()) return;
        setDetail(null);
        if (accessLost(err)) {
          sessionRef.current.drafts.delete(id);
          clearText();
          setInvalidReason(false);
        }
        setDetailError(err instanceof ApiError ? err : String(err));
        setDetailFailure({ id, status: err instanceof ApiError ? err.status : undefined });
      } finally {
        cleanup();
        if (isCurrent()) setLoadingDetail(false);
      }
    },
    [getRequestContext],
  );

  const loadList = useCallback(
    async (options?: { preserveSelection?: boolean }) => {
      const preserveSelection = options?.preserveSelection ?? false;
      const reqEpoch = epochRef.current;
      const inbox = sessionRef.current;
      const beforeRead = inbox.revision;
      const seq = ++listSeqRef.current;
      const isCurrent = () => listSeqRef.current === seq && epochRef.current === reqEpoch;
      const baseCtx = getRequestContext();
      const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
      const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };
      if (openedLinkRef.current?.link !== link) openedLinkRef.current = null;

      if (!preserveSelection) {
        setLoadingList(true);
        setListError(null);
      }
      try {
        const res = await plmApi.listApprovals(box, ctx);
        if (!isCurrent() || !inbox.check()) return;
        const selected = selectedIdRef.current;
        const inList = (id: string) => res.items.some((i) => i.id === id);
        // Mine only lists current assignments. Confirm a vanished selection by detail
        // before discarding its draft, even if the user typed during the list read.
        const retainedMine = preserveSelection && box === 'mine' ? selected : null;
        const left = retainedMine && !inList(retainedMine) && itemsRef.current.some((i) => i.id === retainedMine);
        const removed = inbox.reconcile(box, res.items, beforeRead, retainedMine);
        const terminal = selected && res.items.some((item) => item.id === selected && item.status !== 'PENDING');
        const shown = detailRef.current?.id === selected ? detailRef.current : null;
        const decided = selected ? decidedRef.current.results.get(selected) : undefined;
        const ownDecision =
          !!selected &&
          (inbox.pending.has(selected) ||
            (!!decided && (!shown || (shown.status === decided.status && shown.currentSeq === decided.currentSeq))));
        const missing = left && !ownDecision;
        const outdated = (terminal || missing) && (loadingDetailRef.current || shown?.status === 'PENDING');
        // Still pending, but on another step or version. The draft stays until the new detail confirms the role.
        const listed = res.items.find((i) => i.id === selected);
        const moved = !terminal && !!listed && !!shown && isAhead(listed, shown);
        itemsRef.current = res.items;
        listReadRef.current += 1;
        if (selected && (removed.has(selected) || outdated) && inbox === sessionRef.current) {
          clearText();
          setInvalidReason(false);
          if (outdated) setChangedId(selected);
          if (preserveSelection || terminal) void loadDetail(selected);
        } else if (selected && moved && inbox === sessionRef.current) {
          const active = document.activeElement;
          refocusRef.current =
            active && active === commentRef.current
              ? { id: selected, purpose: 'decision' }
              : active && active === withdrawalRef.current
                ? { id: selected, purpose: 'withdrawal' }
                : null;
          setInvalidReason(false);
          setChangedId(selected);
          void loadDetail(selected);
        }
        setListError(null);
        setListFailure(null);
        setItems(res.items);
        if (preserveSelection) {
          // Keep the just-decided approval selected & displayed in detail panel;
          // do NOT auto-jump to another pending item when the decided item leaves the box.
          return;
        }
        // A linked approval may be outside this box: open exactly that one and never another in its place.
        // Once opened, the link is not applied again after a user switch or another selection.
        const firstOpen = openedLinkRef.current === null;
        const opened = openedLinkRef.current ?? { link, outside: !!paramId && !inList(paramId), picked: false };
        openedLinkRef.current = opened;
        setSelectedId((prev) => {
          const keepsPicked = opened.picked && prev !== null && inList(prev);
          const nextId =
            paramId && (firstOpen || (inList(paramId) && !keepsPicked) || (opened.outside && prev === paramId))
              ? paramId
              : prev && inList(prev)
                ? prev
                : (res.items[0]?.id ?? null);
          if (nextId !== prev || nextId === null) {
            setDetail(null);
            clearText();
            setInvalidReason(false);
            setDetailError(null);
          }
          return nextId;
        });
      } catch (err) {
        if (isAbortError(err) || !isCurrent()) return;
        setListError(err instanceof ApiError ? err : String(err));
        setListFailure({ error: err });
      } finally {
        cleanup();
        if (isCurrent()) setLoadingList(false);
      }
    },
    [box, getRequestContext, link, paramId, loadDetail],
  );
  const loadListRef = useRef(loadList);
  loadListRef.current = loadList;

  useEffect(() => {
    void loadList();
    return () => { listSeqRef.current += 1; };
  }, [loadList, sessionEpoch]);

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId);
    } else {
      detailAbortRef.current?.();
      detailAbortRef.current = null;
      setDetail(null);
      setLoadingDetail(false);
    }
    return () => {
      detailSeqRef.current += 1;
      detailAbortRef.current?.();
      detailAbortRef.current = null;
    };
  }, [selectedId, loadDetail, sessionEpoch, visitCount]);

  // Actions MUST ONLY bind to a verified detail snapshot matching the currently selectedId!
  const matchedDetail = detail && detail.id === selectedId ? detail : null;
  const evidence = useApprovalImpactEvidence(matchedDetail);
  const selectedListItem = items.find((i) => i.id === selectedId) ?? null;
  const selectedIndex = items.findIndex((i) => i.id === selectedId);
  const isFolded = (index: number) =>
    index !== selectedIndex && index >= (selectedIndex >= FOLDED_LIST_SIZE ? FOLDED_LIST_SIZE - 1 : FOLDED_LIST_SIZE);
  const failure = detailFailure?.id === selectedId ? detailFailure : null;

  const canDecide = useMemo(() => {
    if (!matchedDetail || !currentUser || matchedDetail.status !== 'PENDING') return false;
    return matchedDetail.steps.some(
      (s) => s.seq === matchedDetail.currentSeq && s.status === 'PENDING' && s.approverId === currentUser.id,
    );
  }, [matchedDetail, currentUser]);

  const canWithdraw = useMemo(() => {
    if (!matchedDetail || !currentUser) return false;
    return matchedDetail.status === 'PENDING' && matchedDetail.requesterId === currentUser.id;
  }, [matchedDetail, currentUser]);

  const busy = selectedId !== null && busyKeys.has(selectedId);
  const changedNotice = matchedDetail && changedId === matchedDetail.id ? translate(locale, 'approval.changed') : null;
  const withdrawalFieldId = canDecide ? 'approval-withdrawal-input' : 'approval-comment-input';

  // Only restore after the detail confirms this user's current role. Text for a role the user no longer has is dropped.
  useLayoutEffect(() => {
    if (!matchedDetail || !currentUser) return;
    const { id } = matchedDetail;
    if (!canDecide) session.drop(id, 'decision');
    if (!canWithdraw) session.drop(id, 'withdrawal');
    const draft = session.drafts.get(id);
    setComment(draft?.decision ?? '');
    setWithdrawal(draft?.withdrawal ?? '');
    const refocus = refocusRef.current;
    refocusRef.current = null;
    if (refocus?.id === id && document.activeElement === document.body) {
      (refocus.purpose === 'decision' ? commentRef : withdrawalRef).current?.focus();
    }
  }, [session, matchedDetail, currentUser, canDecide, canWithdraw]);

  const handleSelectApproval = (id: string) => {
    openedLinkRef.current = { link, outside: openedLinkRef.current?.outside ?? false, picked: true };
    if (id === selectedId) return;
    setChangedId(null);
    detailAbortRef.current?.();
    setDetail(null);
    clearText();
    setInvalidReason(false);
    setDetailError(null);
    setSelectedId(id);
  };

  // Folding moves everything below the list, so bring the control that has focus back into view
  const foldList = (focused: HTMLElement) => {
    flushSync(() => setListExpanded(false));
    focused.scrollIntoView?.({ block: 'nearest' });
  };

  const toggleList = (toggle: HTMLElement) => {
    if (listExpanded) {
      foldList(toggle);
      return;
    }
    const firstFolded = items.findIndex((_, index) => isFolded(index));
    flushSync(() => setListExpanded(true));
    (listRef.current?.children[firstFolded] as HTMLElement | undefined)?.focus();
  };

  useLayoutEffect(() => {
    setBusyKeys(new Set(session.pending));
    session.onDecision = (requestBox, id, decision) => {
      setBusyKeys(new Set(session.pending));
      if ('result' in decision) decidedRef.current.results.set(id, decision.result);
      const selected = selectedIdRef.current === id;
      // A newer denied detail takes precedence over an older write response.
      if (selected && detailFailure?.id === id && ACCESS_LOST.has(detailFailure.status ?? 0)) return;
      if (box !== requestBox) {
        if (selected && ('result' in decision || accessLost(decision.error))) {
          clearText();
          void loadDetail(id);
        }
        return;
      }
      if ('error' in decision) {
        const err = decision.error;
        if (!selected || isAbortError(err)) return;
        if (accessLost(err)) {
          detailAbortRef.current?.();
          detailSeqRef.current += 1;
          setLoadingDetail(false);
          setDetail(null);
          clearText();
          setDetailFailure({ id, status: err.status });
        }
        setDetailError(err instanceof ApiError ? err : String(err));
        return;
      }
      if (selected) {
        // Supersede any detail GET that started before the decision was committed.
        detailAbortRef.current?.();
        detailSeqRef.current += 1;
        setLoadingDetail(false);
        setDetail(decision.result);
        detailRef.current = decision.result;
        clearText();
      }
      void loadListRef.current({ preserveSelection: selectedIdRef.current !== null });
    };
    return () => { session.onDecision = undefined; };
  }, [session, box, loadDetail, detailFailure]);

  const handleAction = async (action: 'approve' | 'reject' | 'withdraw') => {
    if (!session.check()) return;
    if (!matchedDetail || matchedDetail.id !== selectedId || session.pending.has(selectedId)) return;
    setDetailError(null);
    if (action === 'reject' && !comment.trim()) {
      flushSync(() => setInvalidReason(true));
      commentRef.current?.focus();
      return;
    }
    setInvalidReason(false);
    setChangedId(null);
    const { id, projectVersion: version } = matchedDetail;
    session.pending.add(id);
    setBusyKeys(new Set(session.pending));
    try {
      const ctx = getRequestContext();
      const res =
        action === 'approve'
          ? await plmApi.approveApproval(id, { comment: comment.trim() || null }, version, ctx)
          : action === 'reject'
            ? await plmApi.rejectApproval(id, { comment: comment.trim() }, version, ctx)
            : await plmApi.withdrawApproval(id, { comment: withdrawal.trim() || null }, version, ctx);
      if (!session.check()) return;
      session.drafts.delete(id);
      session.pending.delete(id);
      session.onDecision?.(box, id, { result: res.result });
    } catch (error) {
      if (!session.check()) return;
      if (accessLost(error)) session.drafts.delete(id);
      session.pending.delete(id);
      session.onDecision?.(box, id, { error });
    }
  };

  const handleNavigateViolation = useCallback(
    (v: Violation) => {
      const subject = matchedDetail?.subjectRef ?? selectedListItem?.subjectRef;
      if (subject?.module === 'PDM') return;
      const projectId = matchedDetail?.projectId ?? selectedListItem?.projectId;
      if (!projectId) return;
      const url = violationToUrl(projectId, v);
      if (url) navigate(url);
    },
    [matchedDetail, selectedListItem, navigate],
  );

  const unread = listFailure !== null && items.length === 0;
  const retryList = () => loadList({ preserveSelection: selectedId !== null });
  const refreshRef = useRef<HTMLDivElement>(null);

  const subjectLink = (a: Approval): string => {
    if (a.subjectRef.module === 'PDM') {
      const { entityType, entityId, revisionId } = a.subjectRef;
      switch (entityType) {
        case 'ECO':
          return ecoUrl(a.projectId, entityId);
        case 'ECN':
          return ecnUrl(a.projectId, entityId);
        case 'ECR':
          return ecrUrl(a.projectId, entityId);
        case 'DOCUMENT':
          return documentUrl(a.projectId, entityId, revisionId);
        case 'PART':
          return partUrl(a.projectId, entityId, revisionId);
        case 'BOM':
          return bomUrl(a.projectId, entityId, revisionId);
        default:
          return ecoUrl(a.projectId);
      }
    }
    if (a.subjectRef.entityType === 'GATE') return `/projects/${a.projectId}?tab=gates`;
    if (a.subjectRef.entityType === 'DELIVERABLE') {
      return `/projects/${a.projectId}?tab=deliverables&highlight=${encodeURIComponent(a.subjectRef.entityId)}`;
    }
    return `/projects/${a.projectId}`;
  };

  return (
    <div className="space-y-5" data-testid="approvals-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-carbon-hairline pb-4">
        <div>
          <p className="text-xs text-carbon-ink-muted">공통 결재 엔진 · PMS / PDM</p>
          <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">결재함</h1>
        </div>
        <div ref={refreshRef}>
        <Button
          variant="tertiary"
          size="sm"
          onKeyDown={ignoreHeldEnter}
          onClick={() => {
            void loadList();
            if (selectedId && (failure || !selectedListItem)) void loadDetail(selectedId);
          }}
        >
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          새로고침
        </Button>
        </div>
      </div>

      {/* Tabs: mine / sent */}
      <div className="border-b border-carbon-hairline flex" role="tablist" aria-label="결재함 구분">
        {(
          [
            { key: 'mine', label: '내 결재 (대기)' },
            { key: 'sent', label: '내 상신 (전체)' },
          ] as const
        ).map((t) => {
          const active = box === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`approvals-tab-${t.key}`}
              onClick={() => setSearchParams({ box: t.key })}
              className={`px-5 py-3 text-sm border-b-2 transition-colors ${
                active
                  ? 'border-b-carbon-accent text-carbon-ink font-semibold bg-carbon-canvas'
                  : 'border-b-transparent text-carbon-ink-muted hover:text-carbon-ink hover:bg-carbon-hover'
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <ErrorBanner
        error={listError}
        onDismiss={() => setListError(null)}
        onReload={() => {
          setListError(null);
          void retryList();
        }}
        onRetry={unread ? undefined : retryList}
      />
      <LoadFailed
        title="결재 목록을 불러오지 못했습니다."
        show={unread && !loadingList}
        error={listFailure?.error}
        onRetry={retryList}
        onDone={() => refreshRef.current?.querySelector('button')?.focus()}
      />

      {!loadingList && items.length > 0 && (
        <p className="lg:hidden text-xs text-carbon-ink-muted" data-testid="approval-list-summary">
          전체 {items.length}건
          {selectedId && selectedIndex < 0 && ' · 지금 고른 결재는 목록에 없고 아래 상세에 있습니다.'}
        </p>
      )}

      {loadingList ? (
        <LoadingState label="결재 목록을 불러오는 중입니다..." />
      ) : unread && !selectedId ? null : items.length === 0 && !selectedId ? (
        <EmptyState
          title={box === 'mine' ? '현재 처리할 대기 결재가 없습니다.' : '상신한 결재 이력이 없습니다.'}
          description="게이트 또는 산출물 개정을 상신하면 순차 결재가 여기에 표시됩니다."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Approval List */}
          <div ref={listRef} className="lg:col-span-5 min-w-0 border border-carbon-hairline bg-carbon-canvas divide-y divide-carbon-hairline">
            {unread ? null : items.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  title={box === 'mine' ? '현재 처리할 대기 결재가 없습니다.' : '상신한 결재 이력이 없습니다.'}
                  description={
                    selectedId === paramId
                      ? '링크로 연 결재는 이 목록에 없습니다.'
                      : '방금 처리한 결재 결과가 상세 영역에 유지됩니다.'
                  }
                />
              </div>
            ) : (
              items.map((a, index) => {
                const selected = a.id === selectedId;
                return (
                  <button
                    key={a.id}
                    type="button"
                    data-testid={`approval-item-${a.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={(e) => {
                      handleSelectApproval(a.id);
                      if (listExpanded) foldList(e.currentTarget);
                    }}
                    className={`${!listExpanded && isFolded(index) ? 'hidden lg:inline-block ' : ''}w-full text-left p-4 transition-colors space-y-1.5 ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-semibold text-sm text-carbon-ink min-w-0 break-words">{a.subjectTitle}</span>
                      <StatusBadge
                        tone={approvalTone(a.status)}
                        label={APPROVAL_STATUS_LABELS[a.status]}
                        className="shrink-0"
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-carbon-ink-muted">
                      <span className="font-mono-num inline-flex flex-wrap items-center gap-1.5">
                        <span
                          className={`px-1.5 py-0.5 border text-[11px] ${
                            a.subjectRef.module === 'PDM'
                              ? 'border-carbon-accent text-carbon-accent bg-carbon-canvas'
                              : 'border-carbon-hairline-control text-carbon-ink-muted bg-carbon-canvas'
                          }`}
                          data-testid={`approval-module-${a.id}`}
                        >
                          {a.subjectRef.module === 'PDM' ? 'PDM' : 'PMS'}
                        </span>
                        {a.subjectRef.entityType} · {a.currentSeq}/{a.steps.length}단계
                      </span>
                      <span className="font-mono-num">{formatUtcDateTime(a.submittedAt)}</span>
                    </div>
                    <p className="text-xs text-carbon-ink-muted">상신자: {userDisplayName(a.requesterId)}</p>
                  </button>
                );
              })
            )}
            {items.length > FOLDED_LIST_SIZE && (
              <Button
                variant="ghost"
                size="md"
                className="w-full border-x-0 border-b-0 lg:hidden"
                aria-expanded={listExpanded}
                data-testid="approval-list-toggle"
                onClick={(e) => toggleList(e.currentTarget)}
              >
                {listExpanded ? '목록 접기' : `목록 더 보기 (${items.length - FOLDED_LIST_SIZE}건 남음)`}
              </Button>
            )}
          </div>

          {/* Approval Detail & Decision */}
          <section className="lg:col-span-7 min-w-0 border border-carbon-hairline bg-carbon-canvas p-5 space-y-5" data-testid="approval-detail">
            <ErrorBanner
              error={detailError}
              onDismiss={() => setDetailError(null)}
              onReload={() => {
                setDetailError(null);
                void loadList({ preserveSelection: true });
                if (selectedId) void loadDetail(selectedId);
              }}
              // 상세가 보이는 동안의 오류는 거절되거나 실패한 결정이다. 다시 읽는 것으로 풀 일이 아니다.
              onRetry={selectedId && !matchedDetail ? () => loadDetail(selectedId) : undefined}
              onViolationClick={handleNavigateViolation}
            />

            {changedNotice && (
              <p lang={locale} data-testid="approval-changed-notice" className="text-xs text-carbon-ink border border-carbon-hairline border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2">
                {changedNotice}
              </p>
            )}

            {loadingDetail || (selectedId && !matchedDetail && !failure) ? (
              <LoadingState label="결재 상세 정보를 불러오는 중입니다..." />
            ) : matchedDetail ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-4">
                  <div className="min-w-0 max-w-full">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        data-testid="approval-detail-module"
                        className={`font-mono-num text-xs px-1.5 py-0.5 border ${
                          matchedDetail.subjectRef.module === 'PDM'
                            ? 'border-carbon-accent text-carbon-accent bg-carbon-canvas'
                            : 'border-carbon-hairline-control text-carbon-ink-muted bg-carbon-surface-1'
                        }`}
                      >
                        {matchedDetail.subjectRef.module === 'PDM' ? 'PDM' : 'PMS'}
                      </span>
                      <span className="font-mono-num text-xs bg-carbon-surface-1 border border-carbon-hairline px-1.5 py-0.5 text-carbon-ink">
                        {matchedDetail.subjectRef.entityType}
                      </span>
                      <StatusBadge
                        tone={approvalTone(matchedDetail.status)}
                        label={APPROVAL_STATUS_LABELS[matchedDetail.status]}
                      />
                    </div>
                    <h2 className="text-lg font-semibold text-carbon-ink mt-1.5 break-words">{matchedDetail.subjectTitle}</h2>
                    <p className="text-xs text-carbon-ink-muted mt-1">
                      상신자: {userDisplayName(matchedDetail.requesterId)} · 상신 시각:{' '}
                      <span className="font-mono-num">{formatUtcDateTime(matchedDetail.submittedAt)}</span> · 버전:{' '}
                      <span className="font-mono-num">v{matchedDetail.projectVersion}</span>
                    </p>
                  </div>

                  <Link
                    to={subjectLink(matchedDetail)}
                    className="text-xs text-carbon-accent hover:underline inline-flex items-center gap-1 shrink-0"
                  >
                    대상 화면 이동 <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </Link>
                </div>

                {/* Sequential Steps */}
                <div className="space-y-2.5">
                  <h3 className="text-xs font-semibold text-carbon-ink">순차 결재선 ({matchedDetail.steps.length}단계)</h3>
                  <ol className="space-y-2" data-testid="approval-steps-list">
                    {[...matchedDetail.steps]
                      .sort((a, b) => a.seq - b.seq)
                      .map((step) => (
                        <li
                          key={step.seq}
                          data-testid={`approval-step-${step.seq}`}
                          className={`border p-3 text-xs flex flex-wrap items-start justify-between gap-2 ${
                            step.status === 'PENDING'
                              ? 'border-carbon-hairline-strong bg-carbon-warning-tint'
                              : 'border-carbon-hairline bg-carbon-surface-1'
                          }`}
                        >
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono-num font-semibold text-carbon-ink">{step.seq}차 결재</span>
                              <span className="font-medium text-carbon-ink">{userDisplayName(step.approverId)}</span>
                            </div>
                            {step.comment && (
                              <p className="text-carbon-ink bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5">
                                의견: {step.comment}
                              </p>
                            )}
                          </div>
                          <div className="text-right space-y-1">
                            <StatusBadge tone={stepTone(step.status)} label={STEP_STATUS_LABELS[step.status]} />
                            {step.decidedAt && (
                              <p className="font-mono-num text-[11px] text-carbon-ink-muted">
                                {formatUtcDateTime(step.decidedAt)}
                              </p>
                            )}
                          </div>
                        </li>
                      ))}
                  </ol>
                </div>

                {evidence && <EcoImpactEvidenceSection scopeId={evidence.scopeId} query={evidence.query} />}
                {evidence && <ApprovalMbomWarnings key={matchedDetail.id} approval={matchedDetail} evidence={evidence.query} />}

                {/* Decision / Withdraw Box — ONLY active when matchedDetail.id === selectedId */}
                {(canDecide || canWithdraw) && (
                  <div className="border-t border-carbon-hairline pt-4 space-y-3">
                    {canDecide && (
                      <div>
                        <label lang={locale} htmlFor="approval-comment-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                          {translate(locale, 'approval.comment')}
                        </label>
                        <textarea
                          ref={commentRef}
                          lang={locale}
                          aria-invalid={invalidReason || undefined}
                          aria-describedby={invalidReason ? 'reject-validation-error' : undefined}
                          id="approval-comment-input"
                          data-testid="approval-comment-input"
                          rows={3}
                          value={comment}
                          onChange={(e) => {
                            if (!session.check()) return;
                            const value = e.target.value;
                            session.edit(matchedDetail.id, 'decision', value, selectedListItem ? box : null);
                            setComment(value);
                            if (invalidReason) setInvalidReason(false);
                          }}
                          placeholder={translate(locale, 'approval.placeholder')}
                          className={`carbon-input ${invalidReason ? 'carbon-input-error' : ''}`}
                        />
                        {invalidReason && (
                          <p
                            lang={locale}
                            id="reject-validation-error"
                            role="alert"
                            data-testid="reject-validation-error"
                            className="text-xs text-carbon-error mt-1 font-medium"
                          >
                            {translate(locale, 'approval.reasonRequired')}
                          </p>
                        )}
                      </div>
                    )}
                    {canWithdraw && (
                      <div>
                        <label lang={locale} htmlFor={withdrawalFieldId} className="block text-xs font-semibold text-carbon-ink mb-1">
                          {translate(locale, 'approval.withdrawalComment')}
                        </label>
                        <textarea
                          ref={withdrawalRef}
                          lang={locale}
                          id={withdrawalFieldId}
                          data-testid={withdrawalFieldId}
                          rows={3}
                          value={withdrawal}
                          onChange={(e) => {
                            if (!session.check()) return;
                            const value = e.target.value;
                            session.edit(matchedDetail.id, 'withdrawal', value, selectedListItem ? box : null);
                            setWithdrawal(value);
                          }}
                          placeholder={translate(locale, 'approval.withdrawalPlaceholder')}
                          className="carbon-input"
                        />
                      </div>
                    )}

                    {evidence && <ApprovalImpactNotice query={evidence.query} />}

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {canWithdraw && (
                        <Button
                          variant="secondary"
                          size="md"
                          disabled={busy}
                          lang={locale}
                          data-testid="withdraw-approval-btn"
                          onClick={() => void handleAction('withdraw')}
                        >
                          <Undo2 className="w-4 h-4" aria-hidden="true" />
                          {translate(locale, 'approval.withdraw')}
                        </Button>
                      )}
                      {canDecide && (
                        <>
                          <Button
                            variant="danger"
                            size="md"
                            disabled={busy}
                            lang={locale}
                            data-testid="reject-approval-btn"
                            aria-describedby={evidence?.noticeId}
                            onClick={() => void handleAction('reject')}
                          >
                            <XCircle className="w-4 h-4" aria-hidden="true" />
                            {translate(locale, 'approval.reject')}
                          </Button>
                          <Button
                            variant="primary"
                            size="md"
                            disabled={busy}
                            lang={locale}
                            data-testid="approve-approval-btn"
                            aria-describedby={evidence?.noticeId}
                            onClick={() => void handleAction('approve')}
                          >
                            <Check className="w-4 h-4" aria-hidden="true" />
                            {translate(locale, 'approval.approve')}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <EmptyState
                title="결재 상세를 불러올 수 없습니다."
                description={
                  failure?.status === 403
                    ? '상신자, 결재자, 관리자만 볼 수 있습니다. 소유자가 바뀌었다면 이전 소유자가 올린 결재일 수 있습니다.'
                    : '항목을 다시 선택하거나 새로고침하세요.'
                }
              />
            )}
            {/* Stays mounted so the change is announced when it appears */}
            <span role="status" lang={locale} className="sr-only">{changedNotice}</span>
          </section>
        </div>
      )}
    </div>
  );
};
