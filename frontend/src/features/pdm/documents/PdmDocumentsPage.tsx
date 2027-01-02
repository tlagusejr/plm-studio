import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, Plus, RefreshCw, Search, Upload } from 'lucide-react';
import { ApiError } from '../../../api/client';
import {
  formatUtcDateTime,
  LIFECYCLE_LABELS,
  PDM_READONLY_REASON_LABELS,
} from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  DocumentCreate,
  DocumentDownload,
  DocumentPut,
  DocumentVersion,
  PdmDocument,
  PdmItemResponse,
  PdmItemsResponse,
  PdmRevisionCreate,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { usePublicSettings } from '../../../context/PublicSettingsContext';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges, useUnsavedGuard } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import { AutoNumberButton } from '../common/AutoNumberButton';
import { PdmDiscardDraftModal, PdmDraftAlerts } from '../common/PdmDraftFeedback';
import { revisionLockedReason } from '../common/pdmDraftState';
import { PdmNoScope } from '../common/PdmNoScope';
import { lifecycleTone, PdmRevisionBadge } from '../common/PdmRevisionBadge';
import { PdmScopeHeader, useReloadListBehindScope } from '../common/PdmScopeHeader';
import {
  formatFileSize,
  formatPdmRevisionLabel,
  isStaleVersion,
  toDisplayError,
  triggerBrowserDownload,
  validateRequiredText,
} from '../common/pdmHelpers';
import { usePdmDraftSave } from '../common/usePdmDraftSave';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { PdmOwnerChange } from '../common/PdmOwnerChange';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

const DOC_SELECTION_KEYS = ['doc', 'docRev', 'q'] as const;

export const PdmDocumentsPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(DOC_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-documents-page">
      <PdmScopeHeader
        scopeState={scopeState}
        title="문서 (Document)"
        description="문서 마스터와 체크아웃·체크인 이력을 관리합니다. 파일은 버전별로 불변이며 20MB까지 업로드할 수 있습니다."
      />
      {scopeState.scope ? (
        <DocumentsWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const DocumentsWorkspace: React.FC<{ scope: PdmScope }> = ({ scope }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scope, currentUser?.id), [scope, currentUser?.id]);

  const { hasUnsaved } = useUnsavedChanges();
  const docParam = searchParams.get('doc');
  const docRevParam = searchParams.get('docRev');
  const q = searchParams.get('q') ?? '';
  const [searchText, setSearchText] = useState(q);
  const [createOpen, setCreateOpen] = useState(false);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);

  useEffect(() => setSearchText(q), [q]);
  useEffect(() => setCreateOpen(false), [sessionEpoch]);
  useEffect(() => setCreatedNotice(null), [sessionEpoch, docParam, docRevParam, q]);

  const listQuery = useScopedQuery<PdmItemsResponse<PdmDocument>>({
    scopeId: scope.id,
    targetId: `documents:${q}`,
    load: (ctx) => pdmApi.listDocuments(scope.id, q, ctx),
  });
  useReloadListBehindScope(scope, listQuery);
  const documents = listQuery.data?.items ?? [];

  const updateParams = (change: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(searchParams);
    change(next);
    setSearchParams(next);
  };

  const selectDoc = (docId: string) => {
    updateParams((next) => {
      next.set('doc', docId);
      next.delete('docRev');
    });
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0" aria-label="문서 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-carbon-ink">문서 목록</h2>
            <Button
              variant="primary"
              size="sm"
              data-testid="pdm-open-create-doc-btn"
              disabled={!permissions.canEdit || listQuery.status !== 'ready'}
              disabledReason={
                !permissions.canEdit
                  ? 'EDITOR 또는 MANAGER만 문서를 만들 수 있습니다.'
                  : '목록을 불러온 뒤 만들 수 있습니다.'
              }
              onClick={() => {
                setCreatedNotice(null);
                setCreateOpen(true);
              }}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              새 문서
            </Button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateParams((next) => {
                const value = searchText.trim();
                if (value) next.set('q', value);
                else next.delete('q');
              });
            }}
            className="flex items-center gap-2"
          >
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-carbon-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <label htmlFor="pdm-doc-search" className="sr-only">
                문서번호·제목 검색
              </label>
              <input
                id="pdm-doc-search"
                data-testid="pdm-doc-search-input"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                className="w-full bg-carbon-canvas border border-carbon-hairline pl-8 pr-2 py-1.5 text-xs text-carbon-ink"
                placeholder="문서번호·제목 검색"
              />
            </div>
            <Button variant="tertiary" size="sm" type="submit" data-testid="pdm-doc-search-btn">
              검색
            </Button>
          </form>
          {!permissions.canEdit && (
            <p className="text-[11px] text-carbon-ink-muted" data-testid="pdm-doc-readonly-note">
              현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. 문서 생성·체크아웃은 EDITOR·MANAGER만 할 수 있습니다.
            </p>
          )}
        </div>

        {createdNotice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="pdm-doc-created-notice"
            className="mx-3 mt-3 flex items-start justify-between gap-2 border border-carbon-hairline border-l-4 border-l-carbon-accent bg-carbon-selected px-3 py-2 text-xs text-carbon-ink"
          >
            <span>{createdNotice}</span>
            <button
              type="button"
              onClick={() => setCreatedNotice(null)}
              className="shrink-0 text-carbon-accent hover:underline"
              aria-label="생성 안내 닫기"
            >
              닫기
            </button>
          </div>
        )}

        <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />

        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="문서 목록을 불러오는 중입니다..." />
          </div>
        ) : documents.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title={q ? '검색 결과가 없습니다.' : '등록된 문서가 없습니다.'}
              description={q ? '다른 검색어로 다시 찾아보세요.' : '새 문서로 파일 없는 A.1 초안을 만드세요.'}
            />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-doc-list">
            {documents.map((doc) => {
              const selected = doc.id === docParam;
              return (
                <li key={doc.id}>
                  <button
                    type="button"
                    data-testid={`pdm-doc-row-${doc.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectDoc(doc.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{doc.number}</span>
                      <PdmRevisionBadge revision={doc.revision} />
                    </div>
                    <p className="text-xs text-carbon-ink">{doc.title}</p>
                    <p className="text-[11px] text-carbon-ink-muted">
                      소유자 {userDisplayName(doc.ownerId)}
                      {doc.checkout ? ` · 체크아웃: ${userDisplayName(doc.checkout.userId)}` : ' · 체크아웃 없음'}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="문서 상세">
        {docParam ? (
          <DocumentDetailPanel
            scoped={scope}
            documentId={docParam}
            revisionParam={docRevParam}
            listQuery={listQuery}
          />
        ) : (
          <EmptyState
            title="문서를 선택하세요."
            description="왼쪽 목록에서 문서를 선택하면 버전 이력·체크아웃·체크인·다운로드를 사용할 수 있습니다."
          />
        )}
      </section>

      <CreateDocumentModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        scope={scope}
        listQuery={listQuery}
        onCreated={(doc) => {
          setCreateOpen(false);
          if (!hasUnsaved()) {
            setCreatedNotice(null);
            updateParams((next) => {
              next.set('doc', doc.id);
              next.delete('docRev');
              next.delete('q');
            });
          } else {
            setCreatedNotice('새 문서를 만들었습니다. 저장하지 않은 초안이 있어 현재 화면을 유지합니다.');
          }
          void listQuery.reload();
        }}
      />
    </div>
  );
};

const CreateDocumentModal: React.FC<{
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<PdmDocument>>>;
  onCreated: (doc: PdmDocument) => void;
}> = ({ open, onClose, scope, listQuery, onCreated }) => {
  const baseVersion = listQuery.data?.scopeVersion ?? null;
  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const create = useScopedMutation<DocumentCreate, PdmWriteResponse<PdmDocument>>({
    scopeId: scope.id,
    targetId: 'document-create',
    send: (payload, version, ctx) => pdmApi.createDocument(scope.id, payload, version, ctx),
  });

  useEffect(() => {
    if (!open) {
      setFormError(null);
      create.clearError();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 입력은 그대로 두고 오류를 지운 뒤 If-Match로 보낼 목록 버전을 새로 받는다. 만들기는 다시 보내지 않는다. */
  const reloadLatest = () => {
    create.clearError();
    void listQuery.reload();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (baseVersion === null) {
      setFormError('목록을 불러온 뒤 다시 시도하세요.');
      return;
    }
    const numberError = validateRequiredText(number, '문서번호', 64);
    const titleError = validateRequiredText(title, '제목', 200);
    if (numberError || titleError) {
      setFormError(numberError ?? titleError);
      return;
    }
    const outcome = await create.run(
      { number: number.trim(), title: title.trim() },
      baseVersion,
    );
    if (outcome.kind === 'applied') {
      setNumber('');
      setTitle('');
      onCreated(outcome.result.result);
    }
  };

  return (
    <Modal open={open} title="새 문서" subtitle={scope.name} onClose={onClose} testId="pdm-create-doc-modal">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <ErrorBanner error={toDisplayError(create.error || listQuery.error)} onReload={reloadLatest} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-create-doc-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-doc-number-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            문서번호
          </label>
          <input
            id="pdm-doc-number-input"
            data-testid="pdm-doc-number-input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            className="carbon-input font-mono-num"
            placeholder="예: DOC-1001"
            autoComplete="off"
          />
          <AutoNumberButton
            target="DOCUMENT"
            scopeId={scope.id}
            value={number}
            onNumber={setNumber}
            testId="pdm-doc-auto-number"
          />
        </div>
        <div>
          <label htmlFor="pdm-doc-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
            제목
          </label>
          <input
            id="pdm-doc-title-input"
            data-testid="pdm-doc-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="carbon-input"
            placeholder="예: 조립 도면"
            autoComplete="off"
          />
        </div>
        <p className="text-xs text-carbon-ink-muted">파일 없는 A.1 IN_WORK 개정으로 시작하며 첫 체크인에서 파일을 붙입니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={create.pending || listQuery.status === 'refreshing'}
            data-testid="pdm-create-doc-submit"
          >
            {create.pending ? '만드는 중...' : '문서 만들기'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};

const DocumentDetailPanel: React.FC<{
  scoped: PdmScope;
  documentId: string;
  revisionParam: string | null;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<PdmDocument>>>;
}> = ({ scoped, documentId, revisionParam, listQuery }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const { hasUnsaved } = useUnsavedChanges();
  const targetId = `doc:${documentId}:${revisionParam ?? 'latest'}`;
  const { uploadNotice } = usePublicSettings();
  const fileInputId = useId();

  const [checkinFile, setCheckinFile] = useState<File | null>(null);
  const [checkinNote, setCheckinNote] = useState('');
  const [checkinValidationError, setCheckinValidationError] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [downloadMessage, setDownloadMessage] = useState<string | null>(null);
  const [revisionOpen, setRevisionOpen] = useState(false);
  /** 개정 창을 열 때의 최신 개정. 다시 읽은 뒤 달라졌으면 이미 다른 개정이 생긴 것이다. */
  const [revisionBaseId, setRevisionBaseId] = useState<string | null>(null);
  /** 개정 창을 열 때의 기준 개정 라벨. 충돌 재조회로 최신 개정이 바뀌어도 부제목이 덮이지 않게 고정한다. */
  const [revisionBaseLabel, setRevisionBaseLabel] = useState<string | null>(null);
  const [revisionNote, setRevisionNote] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setCheckinFile(null);
    setCheckinNote('');
    setCheckinValidationError(null);
    setDownloadMessage(null);
    setRevisionOpen(false);
    setRevisionBaseLabel(null);
    setRevisionNote('');
    setFileInputKey((n) => n + 1);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [scoped.id, documentId, revisionParam, sessionEpoch]);

  const detailQuery = useScopedQuery<PdmItemResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId,
    load: (ctx) => pdmApi.getDocument(scoped.id, documentId, revisionParam, ctx),
  });
  const versionsQuery = useScopedQuery<PdmItemsResponse<DocumentVersion>>({
    scopeId: scoped.id,
    targetId: `doc-versions:${documentId}`,
    load: (ctx) => pdmApi.listDocumentVersions(scoped.id, documentId, ctx),
  });

  const item = detailQuery.data?.item ?? null;
  const isLatest = item ? item.revision.revisionId === item.latestRevisionId : false;
  const lockedReason = revisionLockedReason(permissions, item);
  const editable = lockedReason === null;
  const checkoutByMe = !!item && item.checkout?.userId === currentUser?.id;
  const canCheckin =
    !!item &&
    checkoutByMe &&
    isLatest &&
    item.revision.state === 'IN_WORK' &&
    item.checkout?.baseRevisionId === item.revision.revisionId;

  const editor = usePdmDraftSave<PdmDocument, { title: string }, DocumentPut>({
    scopeId: scoped.id,
    targetId,
    detailQuery,
    editable,
    toValue: ({ title }) => ({ title }),
    validate: (value) => validateRequiredText(value.title, '제목', 200),
    toPayload: (value) => ({ title: value.title.trim() }),
    send: (payload, version, ctx) => pdmApi.putDocument(scoped.id, documentId, payload, version, ctx),
    reloadAfterSave: async () => {
      await detailQuery.reload();
      await listQuery.reload();
    },
    onLateScopeChange: () => {
      void detailQuery.reload();
      void listQuery.reload();
    },
  });
  const { draft, conflict } = editor;
  const checkoutMutation = useScopedMutation<void, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-checkout:${documentId}`,
    send: (_input, version, ctx) => pdmApi.checkoutDocument(scoped.id, documentId, version, ctx),
  });
  const cancelMutation = useScopedMutation<void, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-cancel:${documentId}`,
    send: (_input, version, ctx) => pdmApi.cancelCheckout(scoped.id, documentId, version, ctx),
  });
  const checkinMutation = useScopedMutation<{ file: File; note: string }, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-checkin:${documentId}`,
    send: (input, version, ctx) =>
      pdmApi.checkinDocument(scoped.id, documentId, input.file, input.note.trim() || null, version, ctx),
  });
  const revisionMutation = useScopedMutation<PdmRevisionCreate, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-revision:${documentId}`,
    send: (payload, version, ctx) => pdmApi.createDocumentRevision(scoped.id, documentId, payload, version, ctx),
  });
  const downloadMutation = useScopedMutation<{ revisionId: string; fallbackName: string }, DocumentDownload>({
    scopeId: scoped.id,
    targetId: `doc-download:${documentId}`,
    send: (input, _version, ctx) => pdmApi.downloadDocument(scoped.id, documentId, input.revisionId, ctx),
  });

  const clearCheckinInputs = () => {
    setCheckinFile(null);
    setCheckinNote('');
    setCheckinValidationError(null);
    setFileInputKey((n) => n + 1);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const checkinDirty = canCheckin && (checkinFile !== null || checkinNote.trim() !== '');
  useUnsavedGuard(
    checkinDirty,
    () => {
      clearCheckinInputs();
      checkinMutation.clearError();
    },
    canCheckin && !checkinMutation.error && !cancelMutation.error,
  );

  const canRevise = !!item && permissions.canEditDraft(item.ownerId) && isLatest && item.revision.state === 'RELEASED';
  const revisionBlocked = revisionOpen && (item?.revision.revisionId !== revisionBaseId || !canRevise);

  const checkoutBaseLabel = useMemo(() => {
    const baseId = item?.checkout?.baseRevisionId;
    if (!baseId) return null;
    if (item.revision.revisionId === baseId) {
      return formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration);
    }
    const matched = versionsQuery.data?.items.find((v) => v.revision.revisionId === baseId);
    if (matched) {
      return formatPdmRevisionLabel(matched.revision.revisionLabel, matched.revision.iteration);
    }
    return baseId.length > 8 ? baseId.slice(0, 8) : baseId;
  }, [item, versionsQuery.data]);

  const actionError =
    (!editable ? editor.saveError : null) ??
    checkoutMutation.error ??
    cancelMutation.error ??
    checkinMutation.error ??
    revisionMutation.error ??
    downloadMutation.error;

  const showRevision = (revisionId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (revisionId) next.set('docRev', revisionId);
    else next.delete('docRev');
    setSearchParams(next);
  };

  const reloadAfterChange = async () => {
    await detailQuery.reload();
    await versionsQuery.reload();
    await listQuery.reload();
  };

  const clearActionErrors = () => {
    if (!editable) editor.clearErrors();
    checkoutMutation.clearError();
    cancelMutation.clearError();
    checkinMutation.clearError();
    revisionMutation.clearError();
    downloadMutation.clearError();
  };

  /** 체크아웃과 그 취소. 실패하면 다른 사용자의 체크아웃·범위 버전 상승을 반영하도록 최신 상태를 다시 읽는다. */
  const runCheckoutChange = async (mutation: typeof checkoutMutation) => {
    setCheckinValidationError(null);
    const outcome = await mutation.run(undefined, detailQuery.data?.scopeVersion ?? 0);
    if (outcome.kind === 'applied') {
      if (mutation === cancelMutation) clearCheckinInputs();
      await reloadAfterChange();
    } else if (outcome.kind === 'failed') {
      await detailQuery.reload();
      await listQuery.reload();
    }
  };

  const submitCheckin = async () => {
    setCheckinValidationError(null);
    setDownloadMessage(null);
    if (!item || !canCheckin) {
      setCheckinValidationError('최신 작성 중 개정에서 본인 체크아웃 기준 개정이 일치할 때만 체크인할 수 있습니다.');
      return;
    }
    if (!checkinFile) {
      setCheckinValidationError('체크인할 파일을 선택하세요.');
      return;
    }
    if (checkinFile.size > MAX_FILE_BYTES) {
      setCheckinValidationError('파일 크기는 20MB를 초과할 수 없습니다. (FILE_TOO_LARGE)');
      return;
    }
    if (checkinNote.length > 1000) {
      setCheckinValidationError('메모는 1000자 이하여야 합니다.');
      return;
    }
    const outcome = await checkinMutation.run(
      { file: checkinFile, note: checkinNote },
      detailQuery.data?.scopeVersion ?? 0,
    );
    if (outcome.kind === 'applied') {
      clearCheckinInputs();
      await reloadAfterChange();
    }
  };

  const detailError = detailQuery.error;
  const fixedNotFound =
    !!revisionParam && detailError instanceof ApiError && detailError.status === 404;

  return (
    <div className="space-y-4" data-testid="pdm-doc-detail">
      {detailQuery.status === 'loading' ? (
        <LoadingState label="문서 상세를 불러오는 중입니다..." />
      ) : detailQuery.data && item ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{item.number}</span>
                <PdmRevisionBadge revision={item.revision} />
                {!isLatest && <StatusBadge tone="neutral" label="과거 개정" />}
                {item.checkout && <StatusBadge tone="warning" label="체크아웃됨" />}
              </div>
              <h2 className="text-lg font-semibold text-carbon-ink mt-1">{item.title}</h2>
              <p className="text-xs text-carbon-ink-muted mt-1">
                소유자 {userDisplayName(item.ownerId)} · 개정 시작{' '}
                <span className="font-mono-num">{formatUtcDateTime(item.revision.createdAt)}</span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="tertiary" size="sm" data-testid="pdm-doc-refresh-btn" onClick={() => void detailQuery.reload()}>
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
              {revisionParam && (
                <Button variant="tertiary" size="sm" data-testid="pdm-doc-show-latest-btn" onClick={() => showRevision(null)}>
                  최신 개정 보기
                </Button>
              )}
              <PdmOwnerChange
                scoped={scoped}
                entityType="DOCUMENT"
                entityId={documentId}
                ownerId={item.ownerId}
                version={detailQuery.data.scopeVersion}
                disabledReason={draft.dirty ? '저장하지 않은 초안을 먼저 저장하거나 버리세요.' : undefined}
                onChanged={async () => {
                  await detailQuery.reload();
                  await listQuery.reload();
                }}
              />
              {canRevise && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-doc-new-revision-btn"
                  onClick={() => {
                    if (isStaleVersion(revisionMutation.error)) revisionMutation.clearError();
                    setRevisionBaseId(item.revision.revisionId);
                    setRevisionBaseLabel(
                      `${item.number} ${formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)}`,
                    );
                    setRevisionNote('');
                    setRevisionOpen(true);
                  }}
                >
                  새 개정
                </Button>
              )}
            </div>
          </div>

          {lockedReason && (
            <p
              className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
              data-testid="pdm-doc-readonly-reason"
            >
              정보 편집 읽기 전용 — {PDM_READONLY_REASON_LABELS[lockedReason] ?? lockedReason}
              {lockedReason === 'ROLE' && ` (현재 역할: ${permissions.role ?? '비멤버'})`}
            </p>
          )}

          {actionError && (
            <ErrorBanner
              error={toDisplayError(actionError)}
              onReload={() => {
                clearActionErrors();
                void detailQuery.reload();
                void versionsQuery.reload();
                void listQuery.reload();
              }}
              onDismiss={clearActionErrors}
            />
          )}
          {downloadMessage && (
            <p role="status" data-testid="pdm-doc-download-status" className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2">
              {downloadMessage}
            </p>
          )}

          {editable && draft.value && draft.baseVersion !== null && (
            <form
              className="border border-carbon-hairline p-3 space-y-3 bg-carbon-surface-subtle"
              onSubmit={(e) => {
                e.preventDefault();
                void editor.submit();
              }}
              data-testid="pdm-doc-edit-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-carbon-ink">문서 정보 편집</h3>
                <div className="flex items-center gap-2 text-xs text-carbon-ink-muted" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-doc-dirty-indicator">수정됨</span>}
                  {editor.pending && <span>저장 중...</span>}
                  <span className="font-mono-num">기준 v{draft.baseVersion}</span>
                </div>
              </div>
              <PdmDraftAlerts editor={editor} detailQuery={detailQuery} />
              <div>
                <label htmlFor="pdm-doc-edit-title" className="block text-xs font-semibold text-carbon-ink mb-1">
                  제목
                </label>
                <input
                  id="pdm-doc-edit-title"
                  data-testid="pdm-doc-edit-title"
                  value={draft.value.title}
                  onChange={(e) => {
                    const value = e.target.value;
                    draft.edit((cur) => ({ ...cur, title: value }));
                  }}
                  className="carbon-input"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  data-testid="pdm-doc-save-btn"
                  disabled={!draft.dirty || editor.pending || !!conflict}
                  disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
                >
                  {editor.pending ? '저장 중...' : '저장'}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-doc-discard-btn"
                  disabled={!draft.dirty || editor.pending}
                  onClick={() => editor.setDiscardOpen(true)}
                >
                  변경 버리기
                </Button>
              </div>
            </form>
          )}

          {/* Checkout & Checkin */}
          <section className="border border-carbon-hairline p-3 space-y-3" aria-label="체크아웃과 체크인">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-carbon-ink">체크아웃 · 체크인</h3>
              {item.checkout ? (
                <div className="flex flex-wrap items-center gap-2" data-testid="pdm-doc-checkout-info">
                  <span className="text-xs text-carbon-ink">
                    체크아웃 사용자: {userDisplayName(item.checkout.userId)}
                  </span>
                  <span className="text-xs text-carbon-ink-muted font-mono-num">
                    {formatUtcDateTime(item.checkout.checkedOutAt)}
                  </span>
                  <span className="text-xs text-carbon-ink-muted font-mono-num">
                    기준 개정 {checkoutBaseLabel}
                  </span>
                </div>
              ) : (
                <span className="text-xs text-carbon-ink-muted">현재 체크아웃 없음</span>
              )}
            </div>

            {permissions.canEdit && isLatest && item.revision.state === 'IN_WORK' && !item.checkout && (
              <div className="space-y-2">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="pdm-doc-checkout-btn"
                  disabled={checkoutMutation.pending || detailQuery.status !== 'ready'}
                  onClick={() => void runCheckoutChange(checkoutMutation)}
                >
                  {checkoutMutation.pending ? '체크아웃 중...' : '체크아웃'}
                </Button>
                <p className="text-[11px] text-carbon-ink-muted">
                  편집 역할이면 누구나 체크아웃할 수 있으며, 다른 사용자가 먼저 체크아웃하면 요청이 거절됩니다.
                </p>
              </div>
            )}

            {checkoutByMe && (
              <div className="space-y-3 border-t border-carbon-hairline pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="pdm-doc-cancel-checkout-btn"
                    disabled={cancelMutation.pending}
                    onClick={() => void runCheckoutChange(cancelMutation)}
                  >
                    {cancelMutation.pending ? '취소 중...' : '체크아웃 취소'}
                  </Button>
                  <span className="text-[11px] text-carbon-ink-muted">체크아웃 본인만 취소·체크인할 수 있습니다.</span>
                </div>
                {canCheckin ? (
                  <form
                    className="space-y-3 border border-carbon-hairline bg-carbon-surface-1 p-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitCheckin();
                    }}
                    data-testid="pdm-doc-checkin-form"
                  >
                    <p className="text-xs font-semibold text-carbon-ink">체크인 파일 업로드</p>
                    <div>
                      <label htmlFor={fileInputId} className="block text-xs text-carbon-ink-muted mb-1">
                        파일 (최대 20MB)
                      </label>
                      <input
                        key={fileInputKey}
                        ref={fileInputRef}
                        id={fileInputId}
                        type="file"
                        aria-describedby={uploadNotice ? `${fileInputId}-notice` : undefined}
                        data-testid="pdm-doc-checkin-file"
                        onChange={(e) => setCheckinFile(e.target.files?.[0] ?? null)}
                        className="block w-full text-xs text-carbon-ink"
                      />
                      {uploadNotice && (
                        <p id={`${fileInputId}-notice`} className="mt-2 whitespace-pre-wrap text-xs leading-5 text-carbon-ink-muted [overflow-wrap:anywhere]">
                          {uploadNotice}
                        </p>
                      )}
                      {checkinFile && (
                        <p className="text-[11px] text-carbon-ink-muted mt-1">
                          선택: {checkinFile.name} ({formatFileSize(checkinFile.size)})
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="pdm-doc-checkin-note" className="block text-xs text-carbon-ink-muted mb-1">
                        메모 (선택, 1000자 이하)
                      </label>
                      <textarea
                        id="pdm-doc-checkin-note"
                        data-testid="pdm-doc-checkin-note"
                        rows={2}
                        value={checkinNote}
                        onChange={(e) => setCheckinNote(e.target.value)}
                        className="carbon-input"
                      />
                    </div>
                    {checkinValidationError && (
                      <p role="alert" data-testid="pdm-doc-validation-error" className="text-xs text-carbon-error">
                        {checkinValidationError}
                      </p>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      type="submit"
                      data-testid="pdm-doc-checkin-submit"
                      disabled={checkinMutation.pending}
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      {checkinMutation.pending ? '체크인 중...' : '체크인'}
                    </Button>
                  </form>
                ) : (
                  <p
                    role="status"
                    data-testid="pdm-doc-checkin-blocked"
                    className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2"
                  >
                    {!isLatest
                      ? '과거 개정에서는 체크인할 수 없습니다. 최신 작성 중 개정에서 체크인하세요.'
                      : item.revision.state !== 'IN_WORK'
                        ? '최신 개정이 작성 중(IN_WORK)일 때만 체크인할 수 있습니다.'
                        : '체크아웃 기준 개정이 최신 개정과 일치하지 않아 체크인할 수 없습니다.'}
                  </p>
                )}
              </div>
            )}

            {item.checkout && item.checkout.userId !== currentUser?.id && (
              <p className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2" data-testid="pdm-doc-other-checkout">
                {userDisplayName(item.checkout.userId)}님이 체크아웃했습니다. 그 사용자가 취소하거나 체크인할 때까지 다른 사용자는 체크아웃·체크인할 수 없습니다.
              </p>
            )}
            {!item.checkout && permissions.canEdit && isLatest && item.revision.state !== 'IN_WORK' && (
              <p className="text-xs text-carbon-ink-muted">최신 개정이 작성 중(IN_WORK)일 때만 체크아웃할 수 있습니다.</p>
            )}
            {!permissions.canEdit && (
              <p className="text-xs text-carbon-ink-muted">현재 역할({permissions.role ?? '비멤버'})은 체크아웃·체크인을 할 수 없습니다.</p>
            )}
          </section>

          <section className="space-y-2" aria-label="문서 파일과 체크인 이력">
            <h3 className="text-sm font-semibold text-carbon-ink">현재 개정 파일</h3>
            {item.file ? (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs border border-carbon-hairline p-3 bg-carbon-surface-subtle" data-testid="pdm-doc-current-file">
                <div>
                  <dt className="text-carbon-ink-muted">파일명</dt>
                  <dd className="text-carbon-ink break-all">{item.file.fileName}</dd>
                </div>
                <div>
                  <dt className="text-carbon-ink-muted">크기</dt>
                  <dd className="text-carbon-ink font-mono-num">{formatFileSize(item.file.sizeBytes)} ({item.file.sizeBytes.toLocaleString()} bytes)</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-carbon-ink-muted">SHA-256</dt>
                  <dd className="text-carbon-ink font-mono-num break-all">{item.file.sha256}</dd>
                </div>
                <div>
                  <dt className="text-carbon-ink-muted">MIME</dt>
                  <dd className="text-carbon-ink">{item.file.mimeType ?? '—'}</dd>
                </div>
              </dl>
            ) : (
              <p className="text-xs text-carbon-ink-muted border border-carbon-hairline p-3 bg-carbon-surface-1">
                이 개정에는 아직 파일이 없습니다. 체크아웃 후 체크인하면 첨부됩니다.
              </p>
            )}
            <p className="text-[11px] text-carbon-ink-muted">
              이전 개정의 파일과 검증 값(SHA-256)은 체크인 뒤에도 그대로 보존됩니다. 서버 내부 저장 경로는 응답·화면에 표시하지 않습니다.
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <h3 className="text-sm font-semibold text-carbon-ink">체크인 이력</h3>
              <Button variant="tertiary" size="sm" data-testid="pdm-doc-versions-refresh" onClick={() => void versionsQuery.reload()}>
                이력 새로고침
              </Button>
            </div>
            <ErrorBanner error={toDisplayError(versionsQuery.error)} onReload={() => void versionsQuery.reload()} />
            {versionsQuery.status === 'loading' ? (
              <LoadingState label="체크인 이력을 불러오는 중입니다..." />
            ) : (versionsQuery.data?.items.length ?? 0) === 0 ? (
              <EmptyState title="체크인 이력이 없습니다." />
            ) : (
              <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-doc-versions-list">
                {versionsQuery.data?.items.map((version) => {
                  const rev = version.revision;
                  const isCurrent = rev.revisionId === item.revision.revisionId;
                  const isLatestRev = rev.revisionId === item.latestRevisionId;
                  return (
                    <li key={rev.revisionId} className={`p-2.5 space-y-1.5 ${isCurrent ? 'bg-carbon-selected' : ''}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-xs font-semibold">
                            {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                          </span>
                          <StatusBadge tone={lifecycleTone(rev.state)} label={LIFECYCLE_LABELS[rev.state]} />
                          {isLatestRev && <span className="text-[11px] text-carbon-ink-muted">최신</span>}
                          {isCurrent && <span className="text-[11px] text-carbon-ink-muted">현재 보는 개정</span>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`pdm-doc-version-view-${rev.revisionId}`}
                            onClick={() => showRevision(rev.revisionId)}
                          >
                            이 버전 보기
                          </Button>
                          {version.file && (
                            <Button
                              variant="tertiary"
                              size="sm"
                              data-testid={`pdm-doc-download-${rev.revisionId}`}
                              disabled={downloadMutation.pending}
                              onClick={async () => {
                                setDownloadMessage(null);
                                const outcome = await downloadMutation.run(
                                  { revisionId: rev.revisionId, fallbackName: version.file?.fileName ?? 'document.bin' },
                                  0,
                                );
                                if (outcome.kind === 'applied') {
                                  const name = outcome.result.fileName ?? version.file?.fileName ?? 'document.bin';
                                  triggerBrowserDownload(outcome.result.blob, name);
                                  setDownloadMessage(
                                    `${formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} ${isLatestRev ? '최신' : '이전'} 버전 다운로드를 시작했습니다: ${name}`,
                                  );
                                }
                              }}
                            >
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                              다운로드
                            </Button>
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-carbon-ink-muted">
                        {formatUtcDateTime(rev.createdAt)}
                        {rev.note ? ` · ${rev.note}` : ''}
                      </p>
                      {version.file ? (
                        <div className="text-[11px] text-carbon-ink space-y-0.5">
                          <p>
                            {version.file.fileName} · {formatFileSize(version.file.sizeBytes)} ({version.file.sizeBytes.toLocaleString()} bytes) ·{' '}
                            {version.file.mimeType ?? '—'}
                          </p>
                          <p className="font-mono-num break-all text-carbon-ink-muted">SHA-256 {version.file.sha256}</p>
                        </div>
                      ) : (
                        <p className="text-[11px] text-carbon-ink-muted">파일 없음</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      ) : (
        <div className="space-y-3">
          <ErrorBanner error={toDisplayError(detailQuery.error)} onReload={() => void detailQuery.reload()} />
          {fixedNotFound && (
            <p
              role="alert"
              data-testid="pdm-doc-fixed-revision-error"
              className="border border-carbon-error bg-carbon-canvas p-3 text-sm text-carbon-ink"
            >
              요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.
              {revisionParam && <span className="block text-xs text-carbon-ink-muted mt-1 font-mono-num">revisionId: {revisionParam}</span>}
            </p>
          )}
          {revisionParam && (
            <Button variant="tertiary" size="sm" data-testid="pdm-doc-show-latest-action" onClick={() => showRevision(null)}>
              최신 개정 보기
            </Button>
          )}
        </div>
      )}

      <PdmDiscardDraftModal editor={editor} testIdPrefix="pdm-doc">
        저장하지 않은 제목 변경을 버리고 최신 서버 내용으로 되돌립니다.
      </PdmDiscardDraftModal>

      <Modal
        open={revisionOpen}
        title="새 개정 만들기"
        subtitle={revisionBaseLabel ?? undefined}
        onClose={() => setRevisionOpen(false)}
        testId="pdm-doc-revision-modal"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void (async () => {
              if (!item) return;
              const outcome = await revisionMutation.run(
                { change: 'NEW_REVISION', note: revisionNote.trim() || null },
                detailQuery.data?.scopeVersion ?? 0,
              );
              if (outcome.kind === 'applied') {
                setRevisionOpen(false);
                setRevisionNote('');
                if (revisionParam && !hasUnsaved()) showRevision(null);
                await reloadAfterChange();
              } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
                await reloadAfterChange();
              }
            })();
          }}
        >
          <ErrorBanner error={toDisplayError(revisionMutation.error)} />
          {revisionBlocked && (
            <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-doc-revision-blocked">
              그 사이 문서의 개정이나 상태가 바뀌어(
              {item ? `현재 ${formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)}` : '상태 변경'}
              ) 이 창에서는 만들 수 없습니다. 창을 닫고 지금 상태를 확인하세요.
            </p>
          )}
          <p className="text-xs text-carbon-ink-muted">
            발행된 최신 개정 다음 번호(B.1 등)를 만들고, 반복은 체크인으로만 만듭니다.
          </p>
          <div>
            <label htmlFor="pdm-doc-revision-note" className="block text-xs font-semibold text-carbon-ink mb-1">
              메모 (선택)
            </label>
            <textarea
              id="pdm-doc-revision-note"
              data-testid="pdm-doc-revision-note"
              rows={2}
              className="carbon-input"
              value={revisionNote}
              onChange={(e) => setRevisionNote(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="tertiary" size="md" onClick={() => setRevisionOpen(false)}>
              취소
            </Button>
            <Button
              variant="primary"
              size="md"
              type="submit"
              disabled={revisionMutation.pending || detailQuery.status === 'refreshing' || revisionBlocked}
              data-testid="pdm-doc-revision-confirm"
            >
              {revisionMutation.pending ? '만드는 중...' : '만들기'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export default PdmDocumentsPage;
