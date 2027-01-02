import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Download, GitCompare, History, RefreshCw } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { pdmApi, XLSX_TYPE } from '../../../api/pdm';
import type {
  BomDetail,
  BomRevisionCreate,
  BomUsage,
  MbomDraftSourceCorrection,
  MbomSourceRevisionCreate,
  DocumentDownload,
  PdmItemsResponse,
  PdmRevisionView,
  PdmScope,
  MbomSaveResult,
  PdmWriteResponse,
  RevisionChange,
} from '../../../api/types';
import {
  bomPathKey,
  type BomDraftState,
  type BomEditableField,
  type BomLineEdit,
  type BomLoadState,
  type BomPathKey,
  type BomPermission,
  type BomViewCallbacks,
  type BomViewProps,
  type BomViewRoot,
  type BomViewRow,
} from '../contract/bomView';
import { Button, ErrorBanner, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges, useUnsavedGuard } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../../hooks';
import { draftConflict } from '../common/pdmDraftState';
import { PdmRevisionBadge } from '../common/PdmRevisionBadge';
import {
  asApiError,
  formatPdmRevisionLabel,
  isStaleVersion,
  toDisplayError,
  toViewError,
  triggerBrowserDownload,
} from '../common/pdmHelpers';
import { pdmPermissions } from '../common/usePdmScope';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import {
  asBomTreeLimit,
  BomSnapshotMismatchError,
  buildBomRows,
  hasFieldErrors,
  isOtherOrigin,
  locateMappingViolations,
  mapTempLineKeys,
  mapViolationsToFieldErrors,
  matchesBomTree,
  MAX_BOM_SNAPSHOT_READS,
  remapDraftKeys,
  remapSelectedKey,
  removeDraftLine,
  setMapping,
  splitDraftLine,
  toBomPut,
  toDraftValue,
  toMbomPut,
  validateDraft,
  type BomDraftLine,
  type BomDraftValue,
  type BomFieldErrorMap,
  type BomFieldErrors,
  type BomLoadData,
  type BomSaveInput,
} from './bomDraft';
import { readStoredLocale, translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { isReadDenied } from './bomReadAccess';
import { mergeEbom } from './mergeEbom';
import { BomDiffPanel } from './BomDiffPanel';
import { BomPartPickerModal } from './BomPartPickerModal';
import { CadComparisonModal } from './CadComparisonModal';
import { useBomRevisionRefresh } from './useBomRevisionRefresh';
import { useBomSaveNotice } from './useBomSaveNotice';
import { BomRootRevisionSelect } from './BomRootRevisionSelect';
import { BomRevisionChooser } from './BomRevisionChooser';
import { MbomLineMapEditor } from './MbomLineMapEditor';
import { MbomSourceDiffPanel, type SourceReviewInput } from './MbomSourceDiffPanel';
import { useSentImports } from './PdmBulkImportModal';

interface BomSaved {
  detail: BomDetail;
  scopeVersion: number;
  /** MBOM만 서버가 새 행의 키를 알려 준다. */
  createdLines: MbomSaveResult['createdLines'] | null;
}

export interface EbomImportState {
  root: string;
  editing: boolean;
  refreshing: boolean;
}

export interface BomContainerProps {
  onImportState?: (state: EbomImportState | null) => void;
  scoped: PdmScope;
  listedOwner?: { id: string; version: number };
  bomId: string;
  revisionId: string | null;
  View: React.ComponentType<BomViewProps>;
  onSelectRevision: (revisionId: string | null) => void;
  onListChanged: () => void;
  /** 화면의 범위 정보보다 새 버전이 확정됐다. */
  onScopeBehind?: () => void;
  onReadDenied?: () => void;
  /** 조회한 BOM의 실제 용도. 목록이 딥링크의 BOM을 보여 주는 데 쓴다. */
  onUsageResolved?: (usage: BomUsage) => void;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}

const lacksSource = (detail: BomDetail) => detail.usage === 'MBOM' && (!detail.source || !detail.lineMappings);

export const BomContainer: React.FC<BomContainerProps> = ({
  scoped,
  onImportState,
  listedOwner,
  bomId,
  revisionId,
  View,
  onSelectRevision,
  onListChanged,
  onScopeBehind,
  onReadDenied,
  onUsageResolved,
  onOpenPart,
}) => {
  const { currentUser, currentLogin, sessionEpoch } = useSession();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const targetId = `bom:${bomId}:${revisionId ?? 'latest'}`;
  const contextKey = JSON.stringify([currentLogin, scoped.id, bomId, revisionId]);

  const [selection, setSelection] = useState<{ contextKey: string; key: BomPathKey } | null>(null);
  const [picker, setPicker] = useState<{ mode: 'add' | 'replace'; lineKey?: string } | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const discardConfirmedRef = useRef(false);
  const [revisionModal, setRevisionModal] = useState<RevisionChange | null>(null);
  /** 개정 창을 열 때의 최신 개정. 다시 읽은 뒤 달라졌으면 이미 다른 개정이 생긴 것이다. */
  const [revisionBaseId, setRevisionBaseId] = useState<string | null>(null);
  /** 개정 창을 열 때의 기준 개정 라벨. 충돌 재조회로 최신 개정이 바뀌어도 부제목이 덮이지 않게 고정한다. */
  const [revisionBaseLabel, setRevisionBaseLabel] = useState<string | null>(null);
  // 직접 고른 개정만 기억한다. 기본값은 충돌 재조회 후에도 BOM의 실제 루트를 따른다.
  const [selectedRoot, setSelectedRoot] = useState<PdmRevisionView | null>(null);
  const [revisionNote, setRevisionNote] = useState('');
  const [serverFieldErrors, setServerFieldErrors] = useState<BomFieldErrorMap>({});
  const [clientSaveError, setClientSaveError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const tempSeqRef = useRef(1);
  /** 마지막으로 보낸 저장의 If-Match 버전. */
  const sentBaseRef = useRef<number | null>(null);
  /** 서버가 발급한 행 키 → 저장 전의 임시 키. */
  const rowIdsRef = useRef(new Map<string, string>());

  const { sent: sentImports, settledAt: importSettledAt, read: readImports } = useSentImports(scoped.id);
  /** 마지막으로 시작한 조회가 알고 있던 일괄 반영 결과의 순번. */
  const loadStartedAtRef = useRef(0);
  // An unavailable source can be followed by a failed tree or root load. Keep that
  // result scoped to this visit until a complete refresh replaces the old snapshot.
  const [missingSource, setMissingSource] = useState<string | null>(null);
  const visit = JSON.stringify([contextKey, sessionEpoch]);
  // 상세와 트리가 어긋난 방문. 맞는 조회가 끝날 때까지 재조회 중에도 쓰기를 막는다.
  const [mismatchVisit, setMismatchVisit] = useState<string | null>(null);
  const [deniedRead, setDeniedRead] = useState<{ visit: string; signal?: AbortSignal } | null>(null);
  const dataQuery = useScopedQuery<BomLoadData & { importSequence: number }>({
    scopeId: scoped.id,
    targetId,
    load: async (ctx) => {
      const importSequence = readImports().sequence;
      loadStartedAtRef.current = importSequence;
      // Promise.all reports the first failure immediately. A later denial from
      // either sibling still invalidates this read until a retry cancels it.
      const observeFailure = (error: unknown): never => {
        if (isReadDenied(error) && !ctx.signal?.aborted) setDeniedRead({ visit, signal: ctx.signal });
        throw error;
      };
      for (let read = 1; ; read += 1) {
        const detailRes = await pdmApi.getBom(scoped.id, bomId, revisionId, ctx);
        if (lacksSource(detailRes.item) && !ctx.signal?.aborted) setMissingSource(visit);
        const returnedRevision = detailRes.item.revision.revisionId;
        const [tree, partRes] = await Promise.all([
          // "최신"도 상세가 실제로 준 개정으로 트리를 받는다. 두 요청 사이에 새 개정이 생길 수 있다.
          pdmApi.getBomTree(scoped.id, bomId, returnedRevision, ctx).then(
            (res) => ({ tree: res.item, treeLimit: null, matches: matchesBomTree(detailRes, res) }),
            (error: unknown) => {
              // 너무 깊어 전체 구조를 못 받아도 직속 행은 보고 고칠 수 있어야 한다. 다른 오류는 그대로 실패한다.
              const treeLimit = asBomTreeLimit(error);
              if (!treeLimit) throw error;
              return { tree: null, treeLimit, matches: true };
            },
          ).catch(observeFailure),
          pdmApi.getPart(scoped.id, detailRes.item.rootPartId, detailRes.item.rootPartRevisionId, ctx).catch(observeFailure),
        ]);
        const requested = detailRes.item.id === bomId && (!revisionId || revisionId === returnedRevision);
        if (requested && tree.matches) {
          if (!ctx.signal?.aborted) {
            setMissingSource(null);
            setMismatchVisit(null);
          }
          return {
            detail: detailRes.item,
            detailScopeVersion: detailRes.scopeVersion,
            tree: tree.tree,
            treeLimit: tree.treeLimit,
            rootPart: partRes.item,
            importSequence,
          };
        }
        if (read >= MAX_BOM_SNAPSHOT_READS || ctx.signal?.aborted) {
          if (!ctx.signal?.aborted) setMismatchVisit(visit);
          throw new BomSnapshotMismatchError();
        }
      }
    },
  });
  const revisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-revisions:${bomId}`,
    load: (ctx) => pdmApi.listBomRevisions(scoped.id, bomId, ctx),
  });

  useEffect(() => {
    setPicker(null);
    setDiscardOpen(false);
    discardConfirmedRef.current = false;
    setRevisionModal(null);
    setRevisionBaseLabel(null);
    setRevisionNote('');
    setSelectedRoot(null);
    setServerFieldErrors({});
    setClientSaveError(null);
  }, [contextKey, sessionEpoch]);

  useEffect(() => {
    if (discardOpen || !discardConfirmedRef.current) return;
    discardConfirmedRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(':disabled')) return;
    const container = document.querySelector<HTMLElement>('[data-testid="pdm-bom-container"]');
    const target =
      container?.querySelector<HTMLElement>(
        '[data-testid="bom-detail-pane"] input:not([disabled]):not([type="hidden"]), [data-testid="bom-detail-pane"] textarea:not([disabled]), [data-testid="bom-detail-pane"] select:not([disabled])',
      ) ??
      container?.querySelector<HTMLElement>('[data-testid="bom-add-line-btn"]:not([disabled])') ??
      container?.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), select:not([disabled]), button:not([disabled])',
      );
    target?.focus();
  }, [discardOpen]);

  // 쓰기 거절과 달리 읽기 거절 뒤에는 훅에 남은 마지막 성공 응답도 표시하지 않는다.
  const readDenied = (deniedRead?.visit === visit && !deniedRead.signal?.aborted) ||
    [dataQuery.error, revisionsQuery.error].some(isReadDenied);
  React.useLayoutEffect(() => {
    if (readDenied) onReadDenied?.();
  }, [readDenied, onReadDenied]);
  const data = readDenied ? null : dataQuery.data;
  const detail = data?.detail ?? null;
  const rootPart = data?.rootPart ?? null;
  const treeLimit = data?.treeLimit ?? null;
  const mismatched = mismatchVisit === visit;
  const mismatchError = dataQuery.error instanceof BomSnapshotMismatchError;
  const resolvedUsage = detail?.usage;
  useEffect(() => {
    if (resolvedUsage) onUsageResolved?.(resolvedUsage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedUsage]);

  // PUT 403 뒤 상세 조회까지 실패해도 이전 소유자 정보로 편집을 다시 열지 않는다.
  const [ownerUnconfirmed, setOwnerUnconfirmed] = useState(false);
  useEffect(() => setOwnerUnconfirmed(false), [data, contextKey, sessionEpoch]);
  // 필터에 행이 없으면 판단하지 않는다. 더 새 목록에서 소유자가 다르면 상세로 다시 확인한다.
  const changedOwnerVersion = listedOwner && data?.detail.usage === 'EBOM' &&
    listedOwner.version > data.detailScopeVersion && listedOwner.id !== data.detail.ownerId
    ? listedOwner.version : null;
  const reloadDetail = dataQuery.reload;
  useEffect(() => {
    if (changedOwnerVersion === null) return;
    setOwnerUnconfirmed(true);
    void reloadDetail();
  }, [changedOwnerVersion, reloadDetail]);
  const checkingOwner = ownerUnconfirmed || changedOwnerVersion !== null;
  const accessPermission: BomPermission = !permissions.canEdit
    ? { mode: 'readonly', reason: 'ROLE' }
    : checkingOwner || (detail && !permissions.isOwner(detail.ownerId))
      ? { mode: 'readonly', reason: 'NOT_OWNER' }
      : detail && detail.revision.revisionId !== detail.latestRevisionId
        ? { mode: 'readonly', reason: 'NOT_LATEST' }
        : detail && detail.revision.state !== 'IN_WORK'
          ? { mode: 'readonly', reason: detail.revision.state === 'RELEASED' ? 'RELEASED' : 'IN_REVIEW' }
          : { mode: 'edit' };

  const snapshot = data ? { value: toDraftValue(data.detail), version: data.detailScopeVersion } : null;
  // 한 버전 앞선 GET도 다른 창의 쓰기일 수 있다. PUT 결과가 확정될 때까지
  // 원복과 재편집 모두 제출 당시 원본에 묶고, 그 뒤 최신 조회를 한 번에 비교한다.
  const pendingEdit = useRef<{ key: string; revision: number } | null>(null);
  const [uncertain, setUncertain] = useState<{ key: string; value: BomDraftValue } | null>(null);
  useEffect(() => {
    pendingEdit.current = null;
    setUncertain(null);
  }, [contextKey, sessionEpoch]);
  const pending = pendingEdit.current;
  const raw = useVersionedDraft<BomDraftValue>({ scopeId: scoped.id, targetId, snapshot: pending || uncertain ? null : snapshot });
  const current = raw.submission();
  const followUp = pending && current && pending.key === current.key && pending.revision !== current.revision;
  // 원래 값으로 돌아와도 PUT 성공 시에는 미저장 입력이 된다.
  // 응답 유실 시 조회 버전만으로 제출 성공을 단정하지 않는다. 사용자가 비교 후
  // 선택하기 전에는 원복한 값도 초안이며, 공통 훅에 새 원본을 넘기지 않는다.
  const unresolved = uncertain && current?.key === uncertain.key ? uncertain : null;
  const draft = {
    ...raw,
    dirty: !!unresolved || !!followUp || raw.dirty,
    remote: unresolved ? (dataQuery.status === 'ready' ? snapshot : null) : raw.remote,
  };
  const unavailable = detail?.usage === 'MBOM' && (missingSource === visit || lacksSource(detail) || !draft.value?.mappings);
  const protectedDraft = unavailable && accessPermission.mode === 'edit';
  // MBOM 초안의 대응은 작성을 시작한 개정과 고정 원본에서만 뜻이 있다. 그중 하나라도 바뀌면 저장 기준을
  // 옮기지 않고, 복사하거나 버린 뒤 새로 편집하게 한다.
  const otherOrigin = !!detail && !unavailable && isOtherOrigin(draft.value, detail);
  const movedDraft = otherOrigin && draft.dirty && accessPermission.mode === 'edit';
  const permission: BomPermission = protectedDraft ? { mode: 'readonly', reason: 'SOURCE_UNAVAILABLE' }
    : movedDraft ? { mode: 'readonly', reason: 'DRAFT_MOVED' }
    : mismatched && accessPermission.mode === 'edit' ? { mode: 'readonly', reason: 'SNAPSHOT_MISMATCH' } : accessPermission;

  // 공통 초안 훅이 채택한 원본만 기억한다. 편집 중 재조회한 값은 비교 기준이 아니다.
  const [base, setBase] = useState<{ version: number; value: BomDraftValue } | null>(null);
  if (!draft.dirty && (base?.value ?? null) !== draft.value) {
    setBase(draft.value && draft.baseVersion !== null ? { value: draft.value, version: draft.baseVersion } : null);
  }
  const onLateScopeChange = () => {
    void dataQuery.reload();
    void revisionsQuery.reload();
    onListChanged();
  };
  /** 이 BOM에서 저장이 확정된 가장 높은 범위 버전. 뒤따르는 조회가 실패하거나 늦어도 이보다 먼저 계산한 비교는 쓰지 않는다. */
  const [savedVersion, setSavedVersion] = useState(0);
  const raiseSaved = (version: number) => setSavedVersion((prev) => Math.max(prev, version));
  // 저장을 기다리다 떠났던 이 BOM을 다시 연 경우다. 초안과 주소는 그대로 두고 저장된 내용을 읽기만 한다.
  const notifySaved = useBomSaveNotice(scoped.id, bomId, (version) => {
    raiseSaved(version);
    if (!data || data.detailScopeVersion < version) onLateScopeChange();
    if (scoped.scopeVersion < version) onScopeBehind?.();
  });
  const confirmSaved = (version: number) => {
    raiseSaved(version);
    notifySaved(version);
  };
  const save = useScopedMutation<BomSaveInput, BomSaved>({
    scopeId: scoped.id,
    targetId,
    send: async (input, version, ctx) => {
      sentBaseRef.current = version;
      if (input.usage === 'MBOM') {
        const { result, scopeVersion } = await pdmApi.putMbom(scoped.id, bomId, input.body, version, ctx);
        confirmSaved(scopeVersion);
        return { detail: result.bom, scopeVersion, createdLines: result.createdLines };
      }
      const { result, scopeVersion } = await pdmApi.putBom(scoped.id, bomId, input.body, version, ctx);
      // 저장을 기다리는 동안 다른 개정으로 옮겨도 결과는 같은 BOM의 비교에 적용된다.
      confirmSaved(scopeVersion);
      return { detail: result, scopeVersion, createdLines: null };
    },
    onLateScopeChange,
  });
  // 미리보기는 목록 필터와 무관하게 실제 상세의 편집 상태를 확인한다.
  const importRoot = detail?.usage === 'EBOM' ? detail.rootPartNumber : null;
  const editing = draft.dirty || save.pending;
  const refreshing = dataQuery.status === 'refreshing';
  React.useLayoutEffect(() => {
    if (!importRoot) return;
    onImportState?.({ root: importRoot, editing, refreshing });
    return () => onImportState?.(null);
  }, [onImportState, importRoot, editing, refreshing]);

  // 이전 개정에 저장이 끝나 남은 입력이 없으면 잃을 것도 없으므로 이미 받은 새 개정을 그대로 받는다.
  const adoptMoved = otherOrigin && !draft.dirty && draft.remote !== null && !save.pending;
  const { discard: adoptRemote } = draft;
  React.useLayoutEffect(() => {
    if (adoptMoved) adoptRemote();
  }, [adoptMoved, adoptRemote]);

  // 일괄 반영의 결과가 정해지기 전에 시작한 조회는 믿지 않고 다시 받는다. 편집 중인 초안은 그대로다.
  useEffect(() => {
    if (loadStartedAtRef.current >= importSettledAt) return;
    void dataQuery.reload();
    void revisionsQuery.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importSettledAt]);

  const rootImports = importRoot ? sentImports.filter((item) => item.state !== 'rejected' && item.roots.has(importRoot)) : [];
  // 반영 전일 수 있는 행이다. 버전이 올랐거나, 결과를 모르게 된 뒤 시작한 조회가 끝나야 편집을 연다.
  const unverified = rootImports.find(
    (item) =>
      data &&
      data.detailScopeVersion <= item.base &&
      (item.state !== 'unknown' || data.importSequence < item.settledAt),
  );
  // 다시 조회했을 때 저장 전이었어도 반영이 뒤늦게 끝날 수 있다. 그 전 행으로 쓴 초안은 새 행 위에 통째로 덮어쓰지 못하게 한다.
  const cleanRef = useRef<{ version: number; rows: string } | null>(null);
  useEffect(() => {
    if (importRoot && !draft.dirty && draft.value && draft.baseVersion !== null) {
      cleanRef.current = { version: draft.baseVersion, rows: JSON.stringify(toBomPut(draft.value)) };
    }
  }, [importRoot, draft.dirty, draft.value, draft.baseVersion]);
  const { baseVersion: draftBase, remote: draftRemote } = draft;
  const overtaken =
    permission.mode === 'edit' &&
    draft.dirty &&
    draftBase !== null &&
    draftRemote !== null &&
    rootImports.some((item) => draftBase <= item.base && item.base < draftRemote.version) &&
    // 라인이 그대로면 반영되지 않은 것이므로 평소의 충돌 안내를 따른다.
    !(cleanRef.current?.version === draftBase && cleanRef.current.rows === JSON.stringify(toBomPut(draftRemote.value)));

  // 누른 버튼이나 편집하던 칸이 사라지면 키보드 초점을 이어 줄 곳으로 옮긴다.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const overtakenRef = useRef<HTMLElement | null>(null);
  const recheckedRef = useRef(false);
  useEffect(() => {
    if (unverified || !recheckedRef.current) return;
    recheckedRef.current = false;
    if (document.activeElement === document.body) containerRef.current?.focus();
  }, [unverified]);
  useEffect(() => {
    const active = document.activeElement;
    if ((overtaken || movedDraft) && (active === document.body || viewRef.current?.contains(active))) overtakenRef.current?.focus();
  }, [overtaken, movedDraft]);
  const mismatchRetried = useRef(false);
  useEffect(() => {
    if (mismatched || !mismatchRetried.current) return;
    mismatchRetried.current = false;
    if (document.activeElement === document.body) containerRef.current?.focus();
  }, [mismatched]);
  const refreshRemounted = useBomRevisionRefresh(scoped.id, onLateScopeChange);
  const locale = useCurrentLocale();
  const switchStatus = useRef<HTMLDivElement>(null);
  const [switched, setSwitched] = useState<{ id: string; epoch: number; version: number } | null>(null);
  // The switch is stored, but no read has returned its version yet. Clearing a pinned revision leaves no detail,
  // while the Latest view keeps the earlier revision on screen after a failed read. Report the new draft in both.
  const awaitingSwitchedDraft = switched?.epoch === sessionEpoch && !revisionId && !readDenied &&
    (!data || data.detailScopeVersion < switched.version);
  const switchReported = awaitingSwitchedDraft ||
    (switched?.epoch === sessionEpoch && switched.id === detail?.revision.revisionId);
  useEffect(() => {
    if (revisionId) setSwitched(null);
  }, [revisionId]);
  const switchMutation = useScopedMutation<
    { correct: false; body: MbomSourceRevisionCreate } | { correct: true; body: MbomDraftSourceCorrection },
    PdmWriteResponse<BomDetail>
  >({
    scopeId: scoped.id,
    targetId: `source-revision:${targetId}`,
    onLateScopeChange,
    send: async (input, version, ctx) => {
      const response = input.correct
        ? await pdmApi.correctMbomDraftSource(scoped.id, bomId, input.body, version, ctx)
        : await pdmApi.createMbomSourceRevision(scoped.id, bomId, input.body, version, ctx);
      refreshRemounted();
      return response;
    },
  });
  const revisionMutation = useScopedMutation<BomRevisionCreate, PdmWriteResponse<BomDetail>>({
    scopeId: scoped.id,
    targetId: `bom-revision:${targetId}`,
    onLateScopeChange,
    send: async (payload, version, ctx) => {
      const result = await pdmApi.createBomRevision(scoped.id, bomId, payload, version, ctx);
      refreshRemounted();
      return result;
    },
  });

  // 화면에 보이는 개정이 바뀌면 대상 키도 바뀌어 늦게 온 파일은 저장하지 않는다.
  const shownRevisionId = detail?.revision.revisionId ?? '';
  const exportMutation = useScopedMutation<string, DocumentDownload>({
    scopeId: scoped.id,
    targetId: `bom-export:${bomId}:${revisionId ?? 'latest'}:${shownRevisionId}`,
    send: (exportRevisionId, _version, ctx) => pdmApi.exportBom(scoped.id, bomId, exportRevisionId, ctx),
  });
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  useEffect(() => setExportMessage(null), [contextKey, sessionEpoch, shownRevisionId]);

  // 사용자·역할·범위·BOM·개정 중 하나라도 바뀌면 열어 둔 비교와 고른 파일을 함께 버린다.
  const cadKey = JSON.stringify([contextKey, sessionEpoch, scoped.myRole, shownRevisionId]);
  const [cadOpenKey, setCadOpenKey] = useState<string | null>(null);
  // 떠난 대상으로 되돌아와도 창이 저절로 다시 열리지 않게 한다.
  useEffect(() => setCadOpenKey(null), [cadKey]);

  const clientFieldErrors = useMemo(() => validateDraft(draft.value), [draft.value]);
  const fieldErrors = useMemo(() => {
    const result: Record<string, BomFieldErrors> = {};
    for (const [key, value] of Object.entries(clientFieldErrors)) result[key] = { ...value };
    for (const [key, value] of Object.entries(serverFieldErrors)) {
      result[key] = { ...(result[key] ?? {}), ...value };
    }
    return result;
  }, [clientFieldErrors, serverFieldErrors]);

  const discardDraft = () => {
    if (unresolved) setUncertain(null);
    draft.discard();
    save.clearError();
    setServerFieldErrors({});
    setClientSaveError(null);
    setDiscardOpen(false);
  };
  const { hasUnsaved } = useUnsavedChanges();
  const pastDraft = permission.mode === 'readonly' && permission.reason === 'NOT_LATEST' && draft.dirty;
  // 조회된 범위의 비멤버 관리자도 같은 방문에서 직접 편집한 초안을 복사할 수 있다.
  const adminReader = currentUser?.systemRole === 'ADMIN' && scoped.myRole === null &&
    !!scoped.id && detail?.id === bomId;
  const readonlyDraft = permission.mode === 'readonly' && !!detail &&
    (permissions.isMember || adminReader) && permission.reason !== 'NOT_LATEST' && draft.dirty;
  /** 저장할 수 없어 복사하거나 버리기만 하는 초안. */
  const copyOnlyDraft = pastDraft || readonlyDraft || (protectedDraft && draft.dirty);
  // 편집 중 열린 이동 확인은 읽기 전용 전환 시 자동 이동 없이 닫는다.
  // 이후의 이탈은 복사 가능한 초안에 대해 새로 확인한다.
  useUnsavedGuard(!readDenied && permission.mode === 'edit' && draft.dirty,
    discardDraft, permission.mode === 'edit' && !save.error && !followUp);
  useUnsavedGuard(!readDenied && copyOnlyDraft, discardDraft, false);

  const stale = isStaleVersion(save.error);
  useEffect(() => {
    // 저장 중 되돌려 초안이 깨끗해지면 재조회한 최신본이 바로 기준이 된다. 거절된 버전보다 기준이 새로우면
    // 고를 충돌이 없으므로 이전 409를 지운다. 초안이 남은 실제 충돌은 기준이 그대로라 여기서 풀리지 않는다.
    if (stale && sentBaseRef.current !== null && draft.baseVersion !== null && draft.baseVersion > sentBaseRef.current) {
      save.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale, draft.baseVersion]);
  const editingEbom = permission.mode === 'edit' && detail?.usage === 'EBOM';
  const awaitingLatest = editingEbom && stale && dataQuery.status !== 'ready';
  const failedRead = awaitingLatest && dataQuery.status === 'error';
  const conflict = unresolved
    ? { kind: 'unconfirmed' as const, remoteVersion: draft.remote?.version ?? null }
    : draftConflict(stale, awaitingLatest ? null : draft.remote);
  const en = (conflict || pastDraft || readonlyDraft || unavailable) && readStoredLocale() === 'en';
  const comparing = editingEbom && !awaitingLatest && !!draft.remote;
  const merged = comparing && draft.remote && draft.value && base?.version === draft.baseVersion
    ? mergeEbom(base.value, draft.value, draft.remote.value, unresolved?.value)
    : null;
  const blocked = comparing && !merged;
  const saveError = conflict
    ? null
    : clientSaveError
      ? { message: clientSaveError, traceId: null }
      : save.error
        ? toViewError(save.error)
        : null;

  const displayValue = useMemo(
    () => (permission.mode === 'edit' ? draft.value : data ? toDraftValue(data.detail) : null),
    [permission.mode, draft.value, data],
  );
  const rows: BomViewRow[] = data && displayValue ? buildBomRows(displayValue, data.detail, data.tree, permission) : [];
  const selectedKey: BomPathKey | null =
    selection && selection.contextKey === contextKey && rows.some((row) => row.pathKey === selection.key)
      ? selection.key
      : null;

  const root: BomViewRoot | null =
    data && detail && rootPart
      ? {
          partId: detail.rootPartId,
          partRevisionId: detail.rootPartRevisionId,
          number: detail.rootPartNumber,
          name: detail.rootPartName,
          partRevision: formatPdmRevisionLabel(rootPart.revision.revisionLabel, rootPart.revision.iteration),
          bomRevision: formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration),
          state: detail.revision.state,
        }
      : null;

  const load: BomLoadState = data
    ? {
        kind: 'ready',
        refreshing: dataQuery.status === 'refreshing',
        // 어긋난 조회는 위의 안내가 이유와 다시 조회를 함께 보여 준다.
        refreshError: dataQuery.error && !mismatchError ? toViewError(dataQuery.error) : null,
      }
    : dataQuery.status === 'error'
      ? {
          kind: 'error',
          error: mismatchError
            ? { message: translate(locale, 'pdmBom.mismatch.first'), traceId: null }
            : toViewError(dataQuery.error),
        }
      : { kind: 'loading' };

  const draftState: BomDraftState | null =
    permission.mode === 'edit' && !unavailable && !blocked && draft.baseVersion !== null
      ? {
          dirty: draft.dirty,
          baseVersion: draft.baseVersion,
          pendingVersionLabel: pending && snapshot && snapshot.version > draft.baseVersion
            ? readStoredLocale() === 'en'
              ? `Edit base v${draft.baseVersion} · Server v${snapshot.version}`
              : `편집 기준 v${draft.baseVersion} · 조회 기준 v${snapshot.version}`
            : undefined,
          saving: save.pending,
          saveError,
          conflict,
          fieldErrors,
        }
      : null;

  const createTempKey = (): string => {
    let key = `tmp-${tempSeqRef.current++}`;
    while (draft.value?.lines.some((line) => line.lineKey === key)) {
      key = `tmp-${tempSeqRef.current++}`;
    }
    return key;
  };

  const onSave = async () => {
    setClientSaveError(null);
    if (!detail || unavailable || !draft.value || permission.mode !== 'edit' || conflict || save.pending) return;
    const errors = validateDraft(draft.value);
    if (hasFieldErrors(errors)) {
      setClientSaveError('입력 오류를 수정한 뒤 다시 저장하세요.');
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const input: BomSaveInput = detail.usage === 'MBOM'
      ? { usage: 'MBOM', body: toMbomPut(submitted.value) }
      : { usage: 'EBOM', body: toBomPut(submitted.value) };
    const request = input.usage === 'EBOM' ? { key: submitted.key, revision: submitted.revision } : null;
    pendingEdit.current = request;
    const outcome = await save.run(input, submitted.baseVersion);
    if (pendingEdit.current === request) pendingEdit.current = null;
    if (outcome.kind === 'applied') {
      const { detail: resultDetail, createdLines } = outcome.result;
      const map = createdLines
        ? new Map(createdLines.map((created) => [created.clientLineId, created.lineKey]))
        : mapTempLineKeys(submitted.value.lines, resultDetail.lines);
      for (const [tempKey, lineKey] of map) rowIdsRef.current.set(lineKey, tempKey);
      setSelection((prev) => {
        if (!prev || prev.contextKey !== contextKey) return prev;
        const nextKey = remapSelectedKey(prev.key, map);
        return nextKey ? { contextKey: prev.contextKey, key: nextKey } : prev;
      });
      // 저장 중 열어 둔 교체 창도 같은 행을 계속 가리키게 한다.
      setPicker((prev) => {
        const nextKey = prev?.lineKey ? map.get(prev.lineKey) : undefined;
        return prev && nextKey ? { ...prev, lineKey: nextKey } : prev;
      });
      const saved = {
        value: toDraftValue(resultDetail),
        version: outcome.result.scopeVersion,
      };
      draft.markSaved(submitted, saved);
      // 응답을 기다리며 더 입력한 경우에도 다음 비교 기준은 저장에 성공한 값이다.
      setBase(saved);
      const currentAfterSave = draft.submission();
      if (
        currentAfterSave &&
        currentAfterSave.key === submitted.key &&
        currentAfterSave.value.lines.some((line) => line.temp && map.has(line.lineKey))
      ) {
        // 저장 중 편집된 새 행은 현재 초안에 서버 키와 temp=false를 반영해 다음 저장이 같은 영속 행을 갱신하게 한다.
        draft.edit((current) => remapDraftKeys(current, map));
      }
      setServerFieldErrors({});
      await dataQuery.reload();
      await revisionsQuery.reload();
      onListChanged();
    } else if (outcome.kind === 'failed') {
      const apiError = asApiError(outcome.error);
      setServerFieldErrors(mapViolationsToFieldErrors(locateMappingViolations(apiError?.violations, submitted.value), submitted.value.lines));
      if (input.usage === 'EBOM' && (!apiError?.status || apiError.status >= 500 || apiError.status === 408)) {
        setUncertain({ key: submitted.key, value: submitted.value });
        onLateScopeChange();
      } else if (input.usage === 'EBOM' && apiError?.status === 403) {
        setOwnerUnconfirmed(true);
        onLateScopeChange();
      } else if (apiError?.isStaleVersion) {
        if (input.usage === 'EBOM') onLateScopeChange();
        else await dataQuery.reload();
      }
    }
  };

  const onEditLine = (lineKey: string, edit: BomLineEdit) => {
    if (permission.mode !== 'edit') return;
    setClientSaveError(null);
    draft.edit((current) => ({
      ...current,
      lines: current.lines.map((line) => {
        if (line.lineKey !== lineKey) return line;
        const next = { ...line };
        for (const field of ['quantity', 'unit', 'note', 'sortNo'] as BomEditableField[]) {
          const value = edit[field];
          if (value !== undefined) next[field] = value;
        }
        return next;
      }),
    }));
  };

  const onRemoveLine = (lineKey: string) => {
    if (permission.mode !== 'edit') return;
    setClientSaveError(null);
    draft.edit((current) => removeDraftLine(current, lineKey));
    setSelection((prev) => {
      if (!prev || prev.contextKey !== contextKey) return prev;
      const directPath = bomPathKey([lineKey]);
      if (prev.key === directPath || prev.key.startsWith(`${directPath}/`)) return null;
      return prev;
    });
    setServerFieldErrors((prev) => {
      if (!(lineKey in prev)) return prev;
      const next = { ...prev };
      delete next[lineKey];
      return next;
    });
  };

  const onLinkSource = (lineKey: string, sourceLineKey: string, linked: boolean) => {
    if (permission.mode !== 'edit') return;
    setClientSaveError(null);
    draft.edit((current) => setMapping(current, lineKey, sourceLineKey, linked));
  };

  const onSplitLine = (lineKey: string): string => {
    const key = createTempKey();
    if (permission.mode !== 'edit') return key;
    setClientSaveError(null);
    draft.edit((current) => splitDraftLine(current, lineKey, key));
    setSelection({ contextKey, key: bomPathKey([key]) });
    return key;
  };

  const applyPicker = (choice: BomDraftLine) => {
    if (permission.mode !== 'edit') {
      setPicker(null);
      return;
    }
    setClientSaveError(null);
    if (picker?.mode === 'replace' && picker.lineKey) {
      const target = picker.lineKey;
      draft.edit((current) => ({
        ...current,
        lines: current.lines.map((line) =>
          line.lineKey === target
            ? {
                ...line,
                ...choice,
                lineKey: line.lineKey,
                temp: line.temp,
              }
            : line,
        ),
      }));
    } else {
      const key = createTempKey();
      draft.edit((current) => ({
        ...current,
        lines: [...current.lines, { ...choice, lineKey: key, temp: true }],
      }));
      setSelection({ contextKey, key: bomPathKey([key]) });
    }
    setPicker(null);
  };

  const initialLineForPicker =
    picker?.mode === 'replace' && picker.lineKey
      ? draft.value?.lines.find((line) => line.lineKey === picker.lineKey)
      : undefined;
  const defaultSortNo = (() => {
    if (!draft.value || draft.value.lines.length === 0) return 10;
    const numbers = draft.value.lines
      .map((line) => Number(line.sortNo))
      .filter((value) => Number.isFinite(value));
    return numbers.length > 0 ? Math.max(...numbers) + 10 : 10;
  })();

  const retryFocus = useRef<string | null>(null);
  const reloadAll = () => {
    const pressed = document.activeElement?.getAttribute('data-testid');
    const keepsConflict = editingEbom && conflict && pressed === 'bom-refresh-retry-btn';
    retryFocus.current = keepsConflict ? current?.key ?? null : null;
    // The read retry disappears immediately. Move focus only from that action, never on completion.
    if (!keepsConflict && (pressed === 'bom-error-reload-btn' || pressed === 'bom-refresh-retry-btn')) {
      (switchReported ? switchStatus : containerRef).current?.focus();
    }
    setReloadSeq((seq) => seq + 1);
    void dataQuery.reload();
    void revisionsQuery.reload();
    if (detail?.usage === 'EBOM') onListChanged();
  };

  // 재시도 버튼이 사라진 경우에만 같은 방문의 다음 작업으로 초점을 옮긴다.
  useEffect(() => {
    if (!retryFocus.current || dataQuery.status === 'refreshing') return;
    const sameVisit = retryFocus.current === current?.key;
    retryFocus.current = null;
    if (!sameVisit || readDenied || document.activeElement !== document.body) return;
    const container = document.querySelector<HTMLElement>('[data-testid="pdm-bom-container"]');
    const target = container?.querySelector<HTMLElement>('[data-testid="bom-conflict-rebase-btn"]:not(:disabled)') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-past-draft"]') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-refresh-retry-btn"]') ??
      container?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-reload-btn"]:not(:disabled)');
    target?.focus();
  }, [current?.key, dataQuery.status, readDenied]);

  const kept = useRef(false);
  useEffect(() => {
    if (!kept.current || conflict) return;
    kept.current = false;
    const active = document.activeElement;
    if (permission.mode !== 'edit' || (active && active !== document.body && !active.matches(':disabled'))) return;
    const container = document.querySelector<HTMLElement>('[data-testid="pdm-bom-container"]');
    const target = container?.querySelector<HTMLElement>('[data-testid="bom-detail-pane"] input:not(:disabled)') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-save-btn"]:not(:disabled)') ??
      container?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-add-line-btn"]:not(:disabled)') ??
      container?.querySelector<HTMLElement>('[data-testid="bom-reload-btn"]:not(:disabled)');
    target?.focus();
  }, [conflict, permission.mode]);

  const callbacks: BomViewCallbacks = {
    onSelect: (pathKey) => setSelection({ contextKey, key: pathKey }),
    onEditLine,
    onAddLine: () => {
      if (permission.mode === 'edit') setPicker({ mode: 'add' });
    },
    onReplaceComponent: (lineKey) => {
      if (permission.mode === 'edit') setPicker({ mode: 'replace', lineKey });
    },
    onRemoveLine,
    onSave: () => void onSave(),
    onDiscard: () => setDiscardOpen(true),
    onRebase: () => {
      // 행 편집은 루트를 변경하지 않는다. 사용자가 유지하기로 한 시점에만 새 기준의 루트를 따른다.
      const remote = draft.remote;
      if (!remote || unavailable || overtaken || permission.mode !== 'edit' || save.pending || blocked || awaitingLatest) return;
      kept.current = !!merged;
      if (unresolved && current) {
        // 확인한 최신본을 비교 기준으로 채택하고, 실제 저장은 다음 직접 저장에 맡긴다.
        draft.markSaved(current, remote);
        setUncertain(null);
      } else draft.rebase();
      setBase(remote);
      draft.edit((value) => merged?.value ?? { ...value, rootPartRevisionId: remote.value.rootPartRevisionId });
      save.clearError();
      setServerFieldErrors({});
      setClientSaveError(null);
    },
    onReload: reloadAll,
    onOpenPart,
  };

  const revisions = revisionsQuery.data?.items ?? [];

  const latestRevision = dataQuery.status !== 'ready' || !detail
    ? null
    : detail.revision.revisionId === detail.latestRevisionId
      ? detail.revision
      : revisions.find((rev) => rev.revisionId === detail.latestRevisionId);

  const fixedNotFound =
    !!revisionId &&
    dataQuery.status === 'error' &&
    dataQuery.error instanceof ApiError &&
    dataQuery.error.status === 404;
  const latestState = detail?.revision.state;
  const isLatestRevision = !!detail && detail.revision.revisionId === detail.latestRevisionId;
  const canCreateRevision =
    !!detail && !unavailable &&
    !checkingOwner && permissions.canEditDraft(detail.ownerId) &&
    isLatestRevision &&
    (latestState === 'IN_WORK' || latestState === 'RELEASED');
  const canIterate = canCreateRevision && latestState === 'IN_WORK' && !switchMutation.pending;
  const canRevise = canCreateRevision && latestState === 'RELEASED' && !switchMutation.pending;
  const revisionBlocked =
    revisionModal !== null &&
    (detail?.revision.revisionId !== revisionBaseId || !(revisionModal === 'NEW_REVISION' ? canRevise : canIterate));
  const rootPartId = revisionModal && !revisionBlocked && detail ? detail.rootPartId : '';
  const rootQuery = useScopedQuery({
    scopeId: scoped.id,
    targetId: JSON.stringify(['bom-root', targetId, rootPartId, data?.detailScopeVersion]),
    enabled: !!rootPartId,
    load: (ctx) => pdmApi.listPartRevisions(scoped.id, rootPartId, ctx),
  });
  const rootRevisions = rootQuery.status === 'ready' ? rootQuery.data?.items ?? [] : [];
  const invalidRoot = !!selectedRoot && !rootRevisions.some((rev) => rev.revisionId === selectedRoot.revisionId);
  const revisionDisabled = switchMutation.pending || revisionMutation.pending || dataQuery.status === 'refreshing' || mismatched || revisionBlocked || invalidRoot;
  const openRevisionModal = (change: RevisionChange) => {
    if (isStaleVersion(revisionMutation.error)) revisionMutation.clearError();
    setRevisionBaseId(detail?.revision.revisionId ?? null);
    setRevisionBaseLabel(
      detail
        ? `${detail.rootPartNumber} · ${formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration)}`
        : null,
    );
    setRevisionNote('');
    setSelectedRoot(null);
    setRevisionModal(change);
  };
  const revisionCreateDisabledReason =
    mismatched
      ? translate(locale, 'pdmBom.mismatch.blocked')
      : draft.dirty || conflict || save.pending ? '저장하지 않은 초안을 먼저 저장하거나 충돌을 해결하세요.' : undefined;

  // The pinned source must come from the newest known scope version before a switch can be reviewed.
  // A draft uses the separate correction path, which the panel offers only when the server enables it.
  const mayChangeSource = (canRevise || canIterate) && !revisionCreateDisabledReason && !revisionModal && !revisionMutation.pending &&
    dataQuery.status === 'ready' && !stale && !unverified && !!data;
  const scopeMoved = !!data && Math.max(scoped.scopeVersion, listedOwner?.version ?? 0) > data.detailScopeVersion;
  const canReviewSwitch = mayChangeSource && !scopeMoved;
  const submitSourceSwitch = async ({ acknowledgeCorrection, ...body }: SourceReviewInput, version: number) => {
    // Focus once before the trigger unmounts. Never move focus on a late response.
    switchStatus.current?.focus();
    const outcome = await switchMutation.run(
      acknowledgeCorrection === undefined ? { correct: false, body } : { correct: true, body: { ...body, acknowledgeCorrection } },
      version,
    );
    if (outcome.kind === 'applied') {
      setSwitched({
        id: outcome.result.result.revision.revisionId, epoch: sessionEpoch, version: outcome.result.scopeVersion,
      });
      if (!hasUnsaved()) onSelectRevision(null);
      onLateScopeChange();
    } else if (outcome.kind === 'failed') {
      onLateScopeChange();
    }
  };

  // 파일은 저장된 서버 개정으로 만든다. 화면과 다를 수 있는 상태에서는 받지 않는다.
  const exportDisabledReason = treeLimit
    ? `전체 구조를 볼 수 없어 내보낼 수 없습니다(제한 ${treeLimit.maxDepth}단).`
    : draft.dirty || conflict || save.pending
      ? '저장하지 않은 초안을 먼저 저장하거나 충돌을 해결하세요.'
      : stale || dataQuery.status !== 'ready' || revisionMutation.pending
        ? '최신 데이터를 확인한 뒤 내보내세요.'
        : undefined;

  // 비교도 저장된 서버 개정을 쓴다. 초안은 그대로 두고 이유를 화면에 적는다.
  const cadUnsaved = draft.dirty || !!conflict || save.pending;
  const cadDisabledReason = cadUnsaved
    ? translate(locale, 'cadCompare.unsaved')
    : stale || dataQuery.status !== 'ready' || revisionMutation.pending
      ? translate(locale, 'cadCompare.notReady')
      : undefined;

  const onExport = async () => {
    setExportMessage(null);
    const outcome = await exportMutation.run(shownRevisionId, 0);
    if (outcome.kind !== 'applied') return;
    const { blob, contentType, fileName } = outcome.result;
    if (contentType?.split(';')[0].trim().toLowerCase() !== XLSX_TYPE) {
      setExportMessage('XLSX가 아닌 응답이라 저장하지 않았습니다.');
      return;
    }
    triggerBrowserDownload(blob, fileName ?? 'bom.xlsx');
  };

  if (readDenied) return null;

  const revisionChooser = (
    <BomRevisionChooser
      revisionId={revisionId}
      shown={detail?.revision}
      latest={latestRevision}
      history={revisionsQuery.data?.items ?? null}
      status={revisionsQuery.status}
      onSelect={onSelectRevision}
      onRetry={() => void revisionsQuery.reload()}
    />
  );

  return (
    <>
    {unverified && (
      <div role="status" className="space-y-2 text-sm" data-testid="pdm-bom-import-check">
        <p>
          {unverified.state === 'sending'
            ? '이 BOM을 바꾸는 엑셀 일괄 등록을 저장하고 있습니다. 끝나면 최신 내용을 불러옵니다.'
            : refreshing
              ? '엑셀 일괄 등록 뒤의 최신 BOM을 불러오는 중입니다.'
              : '엑셀 일괄 등록 뒤의 최신 BOM을 불러오지 못했습니다. 다시 조회하면 편집할 수 있습니다.'}
        </p>
        <Button
          variant="tertiary"
          size="sm"
          data-testid="pdm-bom-import-recheck-btn"
          onClick={() => {
            recheckedRef.current = true;
            reloadAll();
          }}
        >
          다시 조회
        </Button>
      </div>
    )}
    <div ref={containerRef} tabIndex={-1} hidden={!!unverified} className="space-y-4 focus:outline-none" data-testid="pdm-bom-container">
      {!(data && detail && root) && revisionId && (
        <div className="border border-carbon-hairline bg-carbon-surface-1 p-3">{revisionChooser}</div>
      )}
      {data && detail && root && (
        <div className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {revisionChooser}
              {detail.usage === 'MBOM' && <StatusBadge tone="info" label="MBOM" testId="pdm-bom-usage-badge" />}
              <PdmRevisionBadge revision={detail.revision} />
              {revisionId && <StatusBadge tone="neutral" label="고정 개정" />}
              <span className="text-[11px] text-carbon-ink-muted font-mono-num">
                루트 {detail.rootPartNumber} {root.partRevision}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/pdm/parts?scope=${encodeURIComponent(scoped.id)}&part=${encodeURIComponent(detail.rootPartId)}&revision=${encodeURIComponent(detail.rootPartRevisionId)}`}
                className="text-xs text-carbon-accent hover:underline"
                data-testid="pdm-bom-root-part-link"
              >
                루트 품목 상세·역조회
              </Link>
              <PdmOwnerChange
                scoped={scoped}
                entityType="BOM"
                entityId={bomId}
                ownerId={detail.ownerId}
                version={data.detailScopeVersion}
                disabledReason={revisionCreateDisabledReason}
                // 다른 BOM으로 옮기면 이 작업 화면도 사라진다. 그때는 지금 열린 화면을 새로 읽는다.
                onLateScopeChange={() => (containerRef.current ? onLateScopeChange() : refreshRemounted())}
                onChanged={async () => {
                  await dataQuery.reload();
                  onListChanged();
                }}
              />
              {canIterate && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-bom-new-iteration-btn"
                  disabled={!!revisionCreateDisabledReason || revisionMutation.pending}
                  disabledReason={revisionCreateDisabledReason}
                  onClick={() => openRevisionModal('NEW_ITERATION')}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 반복
                </Button>
              )}
              {canRevise && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-bom-new-revision-btn"
                  disabled={!!revisionCreateDisabledReason || revisionMutation.pending}
                  disabledReason={revisionCreateDisabledReason}
                  onClick={() => openRevisionModal('NEW_REVISION')}
                >
                  <History className="w-3.5 h-3.5" aria-hidden="true" />
                  새 개정
                </Button>
              )}
              <Button
                variant="tertiary"
                size="sm"
                data-testid="pdm-bom-export-btn"
                disabled={!!exportDisabledReason || exportMutation.pending}
                disabledReason={exportDisabledReason}
                onClick={() => void onExport()}
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                {exportMutation.pending ? '내보내는 중...' : 'XLSX 내보내기'}
              </Button>
              {detail.usage === 'EBOM' && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-bom-cad-compare-btn"
                  aria-haspopup="dialog"
                  aria-describedby={cadUnsaved ? 'pdm-bom-cad-compare-note' : undefined}
                  disabled={!!cadDisabledReason}
                  disabledReason={cadDisabledReason}
                  onClick={() => setCadOpenKey(cadKey)}
                >
                  <GitCompare className="w-3.5 h-3.5" aria-hidden="true" />
                  {translate(locale, 'cadCompare.open')}
                </Button>
              )}
              <Button
                variant="tertiary"
                size="sm"
                data-testid="pdm-bom-reload-btn"
                onClick={reloadAll}
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
            </div>
          </div>
          {detail.usage === 'EBOM' && cadUnsaved && (
            <p id="pdm-bom-cad-compare-note" className="text-xs text-carbon-ink-muted" data-testid="pdm-bom-cad-compare-note">
              {translate(locale, 'cadCompare.unsaved')}
            </p>
          )}
          {mismatched && (
            <div
              role="alert"
              data-testid="pdm-bom-snapshot-mismatch"
              className="space-y-2 border-l-4 border-carbon-caution bg-carbon-canvas p-3 text-sm text-carbon-ink"
            >
              <p>{translate(locale, 'pdmBom.mismatch.refresh')}</p>
              <Button
                variant="tertiary"
                size="sm"
                data-testid="pdm-bom-snapshot-reload"
                onClick={() => {
                  mismatchRetried.current = true;
                  reloadAll();
                }}
              >
                {translate(locale, 'pdmBom.reload')}
              </Button>
            </div>
          )}
          {dataQuery.error && !mismatchError ? (
            <ErrorBanner error={toDisplayError(dataQuery.error)} onReload={reloadAll} />
          ) : null}
          {treeLimit && (
            <div className="space-y-1" data-testid="pdm-bom-tree-limit">
              <ErrorBanner error={treeLimit.error} />
              <p className="text-xs text-carbon-ink">
                이 BOM은 {treeLimit.maxDepth}단보다 깊어서 전체 구조 대신 직속 행만 보여 줍니다.
                {permission.mode === 'edit' && ' 직속 행은 고치고 저장할 수 있습니다.'}
              </p>
            </div>
          )}
          <ErrorBanner error={toDisplayError(exportMutation.error)} onDismiss={exportMutation.clearError} />
          {exportMessage && (
            <p role="alert" className="text-xs text-carbon-error">
              {exportMessage}
            </p>
          )}
        </div>
      )}

      {fixedNotFound && (
        <p
          role="alert"
          data-testid="pdm-bom-fixed-revision-error"
          className="border border-carbon-error bg-carbon-canvas p-3 text-sm text-carbon-ink"
        >
          요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.
          {revisionId && <span className="block text-xs text-carbon-ink-muted mt-1 font-mono-num">revisionId: {revisionId}</span>}
        </p>
      )}

      {!overtaken && merged && merged.overlaps.length > 0 && (
        <section role="alert" className="space-y-1 border-l-4 border-carbon-caution p-3 text-sm [overflow-wrap:anywhere]" data-testid="bom-overlaps">
          <p>{en ? 'Keep my changes will replace these server values when you save.' : '내 변경 유지를 선택한 뒤 저장하면 다음 서버 값이 바뀝니다.'}</p>
          <ul>
            {merged.overlaps.map(({ line, field, latest, mine }) => (
              <li key={line.lineKey + field} className="whitespace-pre-wrap">
                {line.childPartNumber} · {line.childPartName} · #{line.sortNo} · {en
                  ? { quantity: 'Quantity', unit: 'Unit', note: 'Note', sortNo: 'Order' }[field]
                  : { quantity: '수량', unit: '단위', note: '비고', sortNo: '순서' }[field]}
                {' · '}{en ? 'Server' : '서버'} “{latest}” → {en ? 'Mine' : '내 값'} “{mine}”
              </li>
            ))}
          </ul>
        </section>
      )}

      {protectedDraft && (
        <p role="alert" data-testid="mbom-source-unavailable" className="border-l-4 border-carbon-caution p-3 text-sm">
          {en
            ? 'The source EBOM or its mappings are unavailable. You cannot save this MBOM. Copy your changes and reload.'
            : '원본 EBOM 또는 대응 정보를 확인할 수 없어 이 MBOM을 저장할 수 없습니다. 변경 내용을 복사한 뒤 다시 조회하세요.'}
        </p>
      )}
      {(overtaken || copyOnlyDraft || blocked || failedRead || unresolved) && draft.value && (
        <section
          ref={overtakenRef}
          tabIndex={-1}
          aria-label="저장하지 않은 초안"
          data-testid={overtaken ? 'pdm-bom-import-overtaken' : undefined}
          className="space-y-2 border-l-4 border-carbon-caution p-3 text-sm"
        >
          {overtaken ? (
            <p role="alert">{`엑셀 일괄 등록을 보낸 뒤 이 BOM의 라인이 바뀌었습니다. 초안(기준 v${draft.baseVersion})은 바뀌기 전 라인으로 만들어 그대로 저장하면 새 내용이 사라집니다. 필요한 값을 아래에서 복사하고 초안을 버린 뒤, 최신 라인에서 다시 고치세요.`}</p>
          ) : protectedDraft ? null : movedDraft ? (
            <p role="alert" lang={locale} data-testid="mbom-draft-moved">
              {translate(locale, 'pdmBom.draftMoved', { version: draft.baseVersion ?? '—' })}
            </p>
          ) : readonlyDraft ? (
            <p role="alert" data-testid="bom-readonly-draft">
              {en
                ? 'This BOM is read-only. Copy your unsaved draft below or discard it. Reload when editing is available again.'
                : '현재 이 BOM은 읽기 전용입니다. 아래에서 미저장 초안을 복사하거나 버릴 수 있습니다. 다시 편집할 수 있게 되면 새로 조회하세요.'}
              {' '}(v{draft.baseVersion})
            </p>
          ) : failedRead ? (
            <p>{en ? 'Copy your draft or retry loading the latest BOM.' : '초안을 복사하거나 최신 BOM을 다시 조회하세요.'}</p>
          ) : blocked ? (
            <p role="alert" data-testid="bom-merge-blocked">
              {en
                ? 'Unable to match the draft safely. Copy it before discarding, then re-enter your changes on the latest BOM.'
                : '행이나 고정 개정의 변경을 안전하게 합칠 수 없습니다. 초안을 복사한 뒤 버리고 최신 BOM에 다시 입력하세요.'}
              {' '}v{draft.baseVersion} → v{draft.remote?.version}
            </p>
          ) : unresolved && !pastDraft ? (
            <p role="alert">{en
              ? 'Save result unknown. Copy your draft or compare it with the server before saving again.'
              : '저장 결과를 확인하지 못했습니다. 초안을 복사하거나 서버와 비교한 뒤 다시 저장하세요.'}</p>
          ) : <p role="alert">이 개정은 과거판이 되어 서버 값만 표시됩니다. 저장하지 않은 초안(기준 v{draft.baseVersion})은 아래에서 복사할 수 있습니다.</p>}
          <ul className="break-words">
            {draft.value.lines.map((line) => (
              <li key={line.lineKey}>{line.childPartNumber} · {line.childPartName} · {en ? 'Quantity' : '수량'} {line.quantity} {line.unit}</li>
            ))}
          </ul>
          <textarea
            aria-label={en ? 'Unsaved BOM draft' : '저장하지 않은 BOM 초안'}
            data-testid="bom-past-draft"
            className="carbon-input w-full"
            rows={6}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            value={JSON.stringify(draft.value, null, 2)}
          />
          <Button variant="tertiary" size="sm" data-testid="bom-past-discard" disabled={save.pending} onClick={() => setDiscardOpen(true)}>
            {en ? 'Discard draft' : '초안 버리기'}
          </Button>
        </section>
      )}

      <div ref={viewRef} hidden={overtaken}>
        <View
          contextKey={contextKey}
          load={load}
          root={root}
          rows={rows}
          selectedKey={selectedKey}
          permission={permission}
          draft={draftState}
          {...callbacks}
        />
      </div>

      {data && detail?.usage === 'MBOM' && missingSource !== visit && detail.source && displayValue?.mappings && (
        <MbomLineMapEditor
          key={`map:${contextKey}:${sessionEpoch}`}
          scopeId={scoped.id}
          source={detail.source}
          rootPartRevisionId={detail.rootPartRevisionId}
          lines={displayValue.lines}
          mappings={displayValue.mappings}
          editing={
            draftState && {
              openKey: rows.find((row) => row.pathKey === selectedKey && row.depth === 1)?.lineKey ?? null,
              saving: save.pending,
              fieldErrors,
              rowId: (lineKey) => rowIdsRef.current.get(lineKey) ?? lineKey,
              onOpen: (lineKey) => setSelection(lineKey === null ? null : { contextKey, key: bomPathKey([lineKey]) }),
              onQuantity: (lineKey, quantity) => onEditLine(lineKey, { quantity }),
              onLink: onLinkSource,
              onSplit: onSplitLine,
              onRemove: onRemoveLine,
            }
          }
        />
      )}

      {data && detail && (
        <BomDiffPanel
          key={`${contextKey}:${sessionEpoch}`}
          scopeId={scoped.id}
          bomId={bomId}
          revisions={revisions}
          version={Math.max(data.detailScopeVersion, savedVersion)}
          onReadDenied={onReadDenied}
        />
      )}

      {(detail?.usage === 'MBOM' || awaitingSwitchedDraft) && (
        <div ref={switchStatus} role="status" tabIndex={-1} aria-live="polite" data-testid="mbom-switch-status"
          className="focus-visible:outline-2 focus-visible:outline-carbon-focus">
          {switchMutation.pending && translate(locale, 'mbomSwitch.pending')}
          {switchReported &&
            translate(locale, 'mbomSwitch.success')}
          {switchMutation.error != null && (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <p>{translate(locale, isStaleVersion(switchMutation.error) ? 'mbomSwitch.stale' : 'mbomSwitch.failure')}</p>
              <Button
                variant="tertiary"
                size="sm"
                data-testid="mbom-switch-reload"
                onClick={() => {
                  // Reads only. The rejected request is never sent again.
                  switchStatus.current?.focus();
                  switchMutation.clearError();
                  reloadAll();
                }}
              >
                {translate(locale, 'mbomSwitch.reloadBom')}
              </Button>
            </div>
          )}
        </div>
      )}
      {data && detail?.usage === 'MBOM' && missingSource !== visit && detail.source && (
        <MbomSourceDiffPanel
          key={`${contextKey}:${sessionEpoch}:${detail.revision.revisionId}`}
          scopeId={scoped.id}
          bomId={bomId}
          mbomRevisionId={detail.revision.revisionId}
          source={detail.source}
          scopeVersion={data.detailScopeVersion}
          reloadSeq={reloadSeq}
          lines={detail.lines}
          pending={switchMutation.pending}
          onReadDenied={onReadDenied}
          onReloadBom={reloadAll}
          scopeMoved={mayChangeSource && scopeMoved}
          draft={canIterate}
          draftUnsaved={canIterate && !!revisionCreateDisabledReason}
          review={canReviewSwitch ? {
            sourceId: detail.source.ebomRevisionId,
            rootId: detail.rootPartRevisionId,
            submit: submitSourceSwitch,
          } : undefined}
        />
      )}

      {permission.mode === 'edit' && !unavailable && draft.value && detail && (
        <p className="text-[11px] text-carbon-ink-muted" data-testid="pdm-bom-edit-hint">
          직접 하위 라인만 편집할 수 있으며 하위 BOM 안의 행은 그 BOM에서 고칩니다. 편집 시작 버전은 기준 v
          {draft.baseVersion ?? '—'}이며 저장은 If-Match로 그 버전을 보냅니다.
        </p>
      )}

      {permission.mode === 'edit' && picker && (
        <BomPartPickerModal
          scoped={scoped}
          usage={detail?.usage ?? 'EBOM'}
          mode={picker.mode}
          initialLine={initialLineForPicker}
          defaultSortNo={defaultSortNo}
          onClose={() => setPicker(null)}
          onSubmit={applyPicker}
        />
      )}

      {data && detail?.usage === 'EBOM' && cadOpenKey === cadKey && !cadUnsaved && !unverified && (
        <CadComparisonModal
          key={cadKey}
          scopeId={scoped.id}
          detail={detail}
          scopeVersion={data.detailScopeVersion}
          bomStatus={dataQuery.status}
          onReload={reloadAll}
          onClose={() => setCadOpenKey(null)}
          onReadDenied={onReadDenied}
        />
      )}

      <Modal open={discardOpen} title="BOM 변경 내용을 버릴까요?" onClose={() => setDiscardOpen(false)} testId="pdm-bom-discard-modal">
        <p className="text-sm text-carbon-ink">
          {failedRead
            ? '저장하지 않은 라인 변경을 모두 버리고 최신 서버 내용을 다시 조회합니다.'
            : '저장하지 않은 라인 변경을 모두 버리고 최신 서버 내용으로 되돌립니다.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={() => setDiscardOpen(false)}>
            취소
          </Button>
          <Button
            variant="danger"
            size="md"
            data-testid="pdm-bom-discard-confirm"
            onClick={() => {
              discardConfirmedRef.current = true;
              discardDraft();
              if (failedRead) onLateScopeChange();
            }}
          >
            버리기
          </Button>
        </div>
      </Modal>

      <Modal
        open={revisionModal !== null}
        title={revisionModal === 'NEW_REVISION' ? 'BOM 새 개정 만들기' : 'BOM 새 반복 만들기'}
        subtitle={revisionBaseLabel ?? undefined}
        onClose={() => setRevisionModal(null)}
        testId="pdm-bom-revision-modal"
      >
        {revisionModal && detail && root && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (revisionDisabled) return;
              void (async () => {
                const outcome = await revisionMutation.run(
                  {
                    change: revisionModal,
                    rootPartRevisionId: selectedRoot?.revisionId ?? detail.rootPartRevisionId,
                    note: revisionNote.trim() || null,
                  },
                  dataQuery.data?.detailScopeVersion ?? 0,
                );
                if (outcome.kind === 'applied') {
                  setRevisionModal(null);
                  setRevisionNote('');
                  if (!hasUnsaved()) onSelectRevision(null);
                  await dataQuery.reload();
                  await revisionsQuery.reload();
                  onListChanged();
                } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
                  await dataQuery.reload();
                  await revisionsQuery.reload();
                  onListChanged();
                }
              })();
            }}
          >
            <ErrorBanner error={toDisplayError(revisionMutation.error)} />
            {revisionBlocked && (
              <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-bom-revision-blocked">
                그 사이 BOM의 개정이나 상태가 바뀌어(현재{' '}
                {formatPdmRevisionLabel(detail.revision.revisionLabel, detail.revision.iteration)}) 이 창에서는 만들 수
                없습니다. 창을 닫고 지금 상태를 확인하세요.
              </p>
            )}
            <p className="text-xs text-carbon-ink-muted">
              {revisionModal === 'NEW_REVISION'
                ? '발행된 BOM 다음 개정(B.1 등)을 만들고 라인과 lineKey를 복사합니다.'
                : '작성 중인 최신 BOM의 다음 반복(A.2 등)을 만들고 라인과 lineKey를 복사합니다.'}
              {detail.usage === 'MBOM' && ' 고정한 원본과 원본 대응도 복사합니다.'}
            </p>
            {!revisionBlocked && (
              <BomRootRevisionSelect
                currentId={detail.rootPartRevisionId}
                currentLabel={root.partRevision}
                selected={selectedRoot}
                revisions={rootRevisions}
                status={rootQuery.status}
                invalid={invalidRoot}
                disabled={revisionMutation.pending || dataQuery.status === 'refreshing'}
                onSelect={setSelectedRoot}
                onRetry={() => void rootQuery.reload()}
              />
            )}
            <div>
              <label htmlFor="pdm-bom-revision-note" className="block text-xs font-semibold text-carbon-ink mb-1">
                메모 (선택)
              </label>
              <textarea
                id="pdm-bom-revision-note"
                data-testid="pdm-bom-revision-note"
                rows={2}
                className="carbon-input"
                value={revisionNote}
                onChange={(e) => setRevisionNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="tertiary" size="md" onClick={() => setRevisionModal(null)}>
                취소
              </Button>
              <Button
                variant="primary"
                size="md"
                type="submit"
                disabled={revisionDisabled}
                data-testid="pdm-bom-revision-confirm"
              >
                {revisionMutation.pending ? '만드는 중...' : '만들기'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
    </>
  );
};

export default BomContainer;
