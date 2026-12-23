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
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../../hooks';
import { PdmDraftConflictNotice } from '../common/PdmDraftConflictNotice';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmScopeHeader, useReloadListBehindScope } from '../common/PdmScopeHeader';
import {
  formatFileSize,
  formatPdmRevisionLabel,
  isStaleVersion,
  toDisplayError,
  triggerBrowserDownload,
  validateRequiredText,
} from '../common/pdmHelpers';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

function lifecycleTone(state: DocumentVersion['revision']['state']): BadgeTone {
  switch (state) {
    case 'IN_WORK':
      return 'info';
    case 'IN_REVIEW':
      return 'warning';
    case 'RELEASED':
      return 'success';
    case 'REJECTED':
      return 'error';
    case 'OBSOLETE':
      return 'neutral';
  }
}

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

  const docParam = searchParams.get('doc');
  const docRevParam = searchParams.get('docRev');
  const q = searchParams.get('q') ?? '';
  const [searchText, setSearchText] = useState(q);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => setSearchText(q), [q]);
  useEffect(() => setCreateOpen(false), [sessionEpoch]);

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
      <section className="xl:col-span-4 border border-[#e0e0e0] bg-white min-w-0" aria-label="문서 목록">
        <div className="p-3 border-b border-[#e0e0e0] bg-[#f4f4f4] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#161616]">문서 목록</h2>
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
              onClick={() => setCreateOpen(true)}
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
              <Search className="w-3.5 h-3.5 text-[#525252] absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <label htmlFor="pdm-doc-search" className="sr-only">
                문서번호·제목 검색
              </label>
              <input
                id="pdm-doc-search"
                data-testid="pdm-doc-search-input"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                className="w-full bg-white border border-[#e0e0e0] pl-8 pr-2 py-1.5 text-xs text-[#161616]"
                placeholder="문서번호·제목 검색"
              />
            </div>
            <Button variant="tertiary" size="sm" type="submit" data-testid="pdm-doc-search-btn">
              검색
            </Button>
          </form>
          {!permissions.canEdit && (
            <p className="text-[11px] text-[#525252]" data-testid="pdm-doc-readonly-note">
              현재 역할({permissions.role ?? '비멤버'})은 읽기만 가능합니다. 문서 생성·체크아웃은 EDITOR·MANAGER만 할 수 있습니다.
            </p>
          )}
        </div>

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
          <ul className="divide-y divide-[#e0e0e0]" data-testid="pdm-doc-list">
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
                      selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{doc.number}</span>
                      <StatusBadge
                        tone={lifecycleTone(doc.revision.state)}
                        label={`${formatPdmRevisionLabel(doc.revision.revisionLabel, doc.revision.iteration)} · ${LIFECYCLE_LABELS[doc.revision.state]}`}
                      />
                    </div>
                    <p className="text-xs text-[#161616]">{doc.title}</p>
                    <p className="text-[11px] text-[#525252]">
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

      <section className="xl:col-span-8 border border-[#e0e0e0] bg-white p-4 min-w-0" aria-label="문서 상세">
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
          updateParams((next) => {
            next.set('doc', doc.id);
            next.delete('docRev');
            next.delete('q');
          });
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
          <p role="alert" className="text-xs text-[#da1e28]" data-testid="pdm-create-doc-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-doc-number-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
        </div>
        <div>
          <label htmlFor="pdm-doc-title-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
        <p className="text-xs text-[#525252]">파일 없는 A.1 IN_WORK 개정으로 시작하며 첫 체크인에서 파일을 붙입니다.</p>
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
  const targetId = `doc:${documentId}:${revisionParam ?? 'latest'}`;
  const fileInputId = useId();

  const [validationError, setValidationError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [checkinFile, setCheckinFile] = useState<File | null>(null);
  const [checkinNote, setCheckinNote] = useState('');
  const [fileInputKey, setFileInputKey] = useState(0);
  const [downloadMessage, setDownloadMessage] = useState<string | null>(null);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionNote, setRevisionNote] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setValidationError(null);
    setDiscardOpen(false);
    setCheckinFile(null);
    setCheckinNote('');
    setDownloadMessage(null);
    setRevisionOpen(false);
    setRevisionNote('');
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
  const isOwner = item ? permissions.isOwner(item.ownerId) : false;
  const lockedReason = !permissions.canEdit
    ? 'ROLE'
    : item && !isOwner
      ? 'NOT_OWNER'
      : item && !isLatest
        ? 'NOT_LATEST'
        : item && item.revision.state !== 'IN_WORK'
          ? item.revision.state === 'IN_REVIEW'
            ? 'IN_REVIEW'
            : item.revision.state === 'RELEASED'
              ? 'RELEASED'
              : 'NOT_LATEST'
          : null;
  const editable = lockedReason === null;
  const checkoutByMe = !!item && item.checkout?.userId === currentUser?.id;
  const canCheckin =
    !!item &&
    checkoutByMe &&
    isLatest &&
    item.revision.state === 'IN_WORK' &&
    item.checkout?.baseRevisionId === item.revision.revisionId;

  const snapshot =
    editable && detailQuery.data
      ? { value: { title: detailQuery.data.item.title }, version: detailQuery.data.scopeVersion }
      : null;
  const draft = useVersionedDraft<{ title: string }>({ scopeId: scoped.id, targetId, snapshot });
  const save = useScopedMutation<DocumentPut, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId,
    send: (payload, version, ctx) => pdmApi.putDocument(scoped.id, documentId, payload, version, ctx),
    onLateScopeChange: () => {
      void detailQuery.reload();
      void listQuery.reload();
    },
  });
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

  const stale = isStaleVersion(save.error);
  const conflict = stale
    ? ({ kind: 'save-rejected', remoteVersion: draft.remote?.version ?? null } as const)
    : draft.remote
      ? ({ kind: 'remote-changed', remoteVersion: draft.remote.version } as const)
      : null;
  const actionError =
    save.error && !stale
      ? save.error
      : checkoutMutation.error ??
        cancelMutation.error ??
        checkinMutation.error ??
        revisionMutation.error ??
        downloadMutation.error;
  const validationSummary = validationError ?? (save.error && !stale ? toDisplayError(save.error) : null);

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

  const submitTitle = async () => {
    setValidationError(null);
    if (!draft.value) return;
    const titleError = validateRequiredText(draft.value.title, '제목', 200);
    if (titleError) {
      setValidationError(titleError);
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run({ title: submitted.value.title.trim() }, submitted.baseVersion);
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, {
        value: { title: outcome.result.result.title },
        version: outcome.result.scopeVersion,
      });
      await detailQuery.reload();
      await listQuery.reload();
    } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      await detailQuery.reload();
    }
  };

  const submitCheckin = async () => {
    setValidationError(null);
    setDownloadMessage(null);
    if (!item || !canCheckin) {
      setValidationError('최신 작성 중 개정에서 본인 체크아웃 기준 개정이 일치할 때만 체크인할 수 있습니다.');
      return;
    }
    if (!checkinFile) {
      setValidationError('체크인할 파일을 선택하세요.');
      return;
    }
    if (checkinFile.size > MAX_FILE_BYTES) {
      setValidationError('파일 크기는 20MB를 초과할 수 없습니다. (FILE_TOO_LARGE)');
      return;
    }
    if (checkinNote.length > 1000) {
      setValidationError('메모는 1000자 이하여야 합니다.');
      return;
    }
    const outcome = await checkinMutation.run(
      { file: checkinFile, note: checkinNote },
      detailQuery.data?.scopeVersion ?? 0,
    );
    if (outcome.kind === 'applied') {
      setCheckinFile(null);
      setCheckinNote('');
      setFileInputKey((n) => n + 1);
      if (fileInputRef.current) fileInputRef.current.value = '';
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
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e0e0e0] pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-[#161616] break-all">{item.number}</span>
                <StatusBadge
                  tone={lifecycleTone(item.revision.state)}
                  label={`${formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)} · ${LIFECYCLE_LABELS[item.revision.state]}`}
                />
                {!isLatest && <StatusBadge tone="neutral" label="과거 개정" />}
                {item.checkout && <StatusBadge tone="warning" label="체크아웃됨" />}
              </div>
              <h2 className="text-lg font-semibold text-[#161616] mt-1">{item.title}</h2>
              <p className="text-xs text-[#525252] mt-1">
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
              {permissions.canEditDraft(item.ownerId) && isLatest && item.revision.state === 'RELEASED' && (
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-doc-new-revision-btn"
                  onClick={() => {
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
              className="border border-[#e0e0e0] border-l-4 border-l-[#8d8d8d] bg-[#f4f4f4] px-3 py-2 text-xs text-[#161616]"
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
                checkoutMutation.clearError();
                cancelMutation.clearError();
                checkinMutation.clearError();
                revisionMutation.clearError();
                downloadMutation.clearError();
                void detailQuery.reload();
                void versionsQuery.reload();
                void listQuery.reload();
              }}
              onDismiss={() => {
                checkoutMutation.clearError();
                cancelMutation.clearError();
                checkinMutation.clearError();
                revisionMutation.clearError();
                downloadMutation.clearError();
              }}
            />
          )}
          {downloadMessage && (
            <p role="status" data-testid="pdm-doc-download-status" className="text-xs text-[#161616] bg-[#f4f4f4] border border-[#e0e0e0] px-3 py-2">
              {downloadMessage}
            </p>
          )}

          {editable && draft.value && draft.baseVersion !== null && (
            <form
              className="border border-[#e0e0e0] p-3 space-y-3 bg-[#fcfcfc]"
              onSubmit={(e) => {
                e.preventDefault();
                void submitTitle();
              }}
              data-testid="pdm-doc-edit-form"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[#161616]">문서 정보 편집</h3>
                <div className="flex items-center gap-2 text-xs text-[#525252]" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-doc-dirty-indicator">수정됨</span>}
                  {save.pending && <span>저장 중...</span>}
                  <span className="font-mono-num">기준 v{draft.baseVersion}</span>
                </div>
              </div>
              {conflict && (
                <PdmDraftConflictNotice
                  kind={conflict.kind}
                  remoteVersion={conflict.remoteVersion}
                  reloading={detailQuery.status === 'refreshing'}
                  onReload={() => void detailQuery.reload()}
                  onRebase={() => {
                    draft.rebase();
                    save.clearError();
                    setValidationError(null);
                  }}
                  onDiscard={() => setDiscardOpen(true)}
                />
              )}
              {validationSummary && !conflict && (
                <ErrorBanner
                  error={validationSummary}
                  onDismiss={() => {
                    setValidationError(null);
                    save.clearError();
                  }}
                />
              )}
              <div>
                <label htmlFor="pdm-doc-edit-title" className="block text-xs font-semibold text-[#161616] mb-1">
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
                  disabled={!draft.dirty || save.pending || !!conflict}
                  disabledReason={conflict ? '충돌을 먼저 해결하세요.' : !draft.dirty ? '변경된 내용이 없습니다.' : undefined}
                >
                  {save.pending ? '저장 중...' : '저장'}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-doc-discard-btn"
                  disabled={!draft.dirty || save.pending}
                  onClick={() => setDiscardOpen(true)}
                >
                  변경 버리기
                </Button>
              </div>
            </form>
          )}

          {/* Checkout & Checkin */}
          <section className="border border-[#e0e0e0] p-3 space-y-3" aria-label="체크아웃과 체크인">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[#161616]">체크아웃 · 체크인</h3>
              {item.checkout ? (
                <div className="flex flex-wrap items-center gap-2" data-testid="pdm-doc-checkout-info">
                  <span className="text-xs text-[#161616]">
                    체크아웃 사용자: {userDisplayName(item.checkout.userId)}
                  </span>
                  <span className="text-xs text-[#525252] font-mono-num">
                    {formatUtcDateTime(item.checkout.checkedOutAt)}
                  </span>
                  <span className="text-xs text-[#525252] font-mono-num">
                    기준 개정 {item.checkout.baseRevisionId}
                  </span>
                </div>
              ) : (
                <span className="text-xs text-[#525252]">현재 체크아웃 없음</span>
              )}
            </div>

            {permissions.canEdit && isLatest && item.revision.state === 'IN_WORK' && !item.checkout && (
              <div className="space-y-2">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="pdm-doc-checkout-btn"
                  disabled={checkoutMutation.pending || detailQuery.status !== 'ready'}
                  onClick={async () => {
                    setValidationError(null);
                    const outcome = await checkoutMutation.run(undefined, detailQuery.data?.scopeVersion ?? 0);
                    if (outcome.kind === 'applied') {
                      await reloadAfterChange();
                    } else if (outcome.kind === 'failed') {
                      // 다른 사용자의 체크아웃·범위 버전 상승을 반영하도록 최신 상태를 다시 읽는다.
                      await detailQuery.reload();
                      await listQuery.reload();
                    }
                  }}
                >
                  {checkoutMutation.pending ? '체크아웃 중...' : '체크아웃'}
                </Button>
                <p className="text-[11px] text-[#525252]">
                  편집 역할이면 누구나 체크아웃할 수 있으며, 동시에 다른 사용자가 체크아웃하면 409 CHECKOUT_CONFLICT로 거절됩니다.
                </p>
              </div>
            )}

            {checkoutByMe && (
              <div className="space-y-3 border-t border-[#e0e0e0] pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="pdm-doc-cancel-checkout-btn"
                    disabled={cancelMutation.pending}
                    onClick={async () => {
                      setValidationError(null);
                      const outcome = await cancelMutation.run(undefined, detailQuery.data?.scopeVersion ?? 0);
                      if (outcome.kind === 'applied') {
                        await reloadAfterChange();
                      } else if (outcome.kind === 'failed') {
                        await detailQuery.reload();
                        await listQuery.reload();
                      }
                    }}
                  >
                    {cancelMutation.pending ? '취소 중...' : '체크아웃 취소'}
                  </Button>
                  <span className="text-[11px] text-[#525252]">체크아웃 본인만 취소·체크인할 수 있습니다.</span>
                </div>
                {canCheckin ? (
                  <form
                    className="space-y-3 border border-[#e0e0e0] bg-[#f4f4f4] p-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitCheckin();
                    }}
                    data-testid="pdm-doc-checkin-form"
                  >
                    <p className="text-xs font-semibold text-[#161616]">체크인 파일 업로드</p>
                    <div>
                      <label htmlFor={fileInputId} className="block text-xs text-[#525252] mb-1">
                        파일 (최대 20MB)
                      </label>
                      <input
                        key={fileInputKey}
                        ref={fileInputRef}
                        id={fileInputId}
                        type="file"
                        data-testid="pdm-doc-checkin-file"
                        onChange={(e) => setCheckinFile(e.target.files?.[0] ?? null)}
                        className="block w-full text-xs text-[#161616]"
                      />
                      {checkinFile && (
                        <p className="text-[11px] text-[#525252] mt-1">
                          선택: {checkinFile.name} ({formatFileSize(checkinFile.size)})
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="pdm-doc-checkin-note" className="block text-xs text-[#525252] mb-1">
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
                    {validationError && (
                      <p role="alert" data-testid="pdm-doc-validation-error" className="text-xs text-[#da1e28]">
                        {validationError}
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
                    className="text-xs text-[#161616] bg-[#f4f4f4] border border-[#e0e0e0] px-3 py-2"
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
              <p className="text-xs text-[#161616] bg-[#f4f4f4] border border-[#e0e0e0] px-3 py-2" data-testid="pdm-doc-other-checkout">
                {userDisplayName(item.checkout.userId)}님이 체크아웃했습니다. 그 사용자가 취소하거나 체크인할 때까지 다른 사용자는 체크아웃·체크인할 수 없습니다.
              </p>
            )}
            {!item.checkout && permissions.canEdit && isLatest && item.revision.state !== 'IN_WORK' && (
              <p className="text-xs text-[#525252]">최신 개정이 작성 중(IN_WORK)일 때만 체크아웃할 수 있습니다.</p>
            )}
            {!permissions.canEdit && (
              <p className="text-xs text-[#525252]">현재 역할({permissions.role ?? '비멤버'})은 체크아웃·체크인을 할 수 없습니다.</p>
            )}
          </section>

          <section className="space-y-2" aria-label="문서 파일과 체크인 이력">
            <h3 className="text-sm font-semibold text-[#161616]">현재 개정 파일</h3>
            {item.file ? (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs border border-[#e0e0e0] p-3 bg-[#fcfcfc]" data-testid="pdm-doc-current-file">
                <div>
                  <dt className="text-[#525252]">파일명</dt>
                  <dd className="text-[#161616] break-all">{item.file.fileName}</dd>
                </div>
                <div>
                  <dt className="text-[#525252]">크기</dt>
                  <dd className="text-[#161616] font-mono-num">{formatFileSize(item.file.sizeBytes)} ({item.file.sizeBytes.toLocaleString()} bytes)</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-[#525252]">SHA-256</dt>
                  <dd className="text-[#161616] font-mono-num break-all">{item.file.sha256}</dd>
                </div>
                <div>
                  <dt className="text-[#525252]">MIME</dt>
                  <dd className="text-[#161616]">{item.file.mimeType ?? '—'}</dd>
                </div>
              </dl>
            ) : (
              <p className="text-xs text-[#525252] border border-[#e0e0e0] p-3 bg-[#f4f4f4]">
                이 개정에는 아직 파일이 없습니다. 체크아웃 후 체크인하면 첨부됩니다.
              </p>
            )}
            <p className="text-[11px] text-[#525252]">
              이전 개정의 내용과 SHA-256은 체크인 뒤에도 그대로 보존됩니다. 저장소 내부 경로(storageKey)는 응답·화면에 표시하지 않습니다.
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <h3 className="text-sm font-semibold text-[#161616]">체크인 이력</h3>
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
              <ul className="divide-y divide-[#e0e0e0] border border-[#e0e0e0]" data-testid="pdm-doc-versions-list">
                {versionsQuery.data?.items.map((version) => {
                  const rev = version.revision;
                  const isCurrent = rev.revisionId === item.revision.revisionId;
                  const isLatestRev = rev.revisionId === item.latestRevisionId;
                  return (
                    <li key={rev.revisionId} className={`p-2.5 space-y-1.5 ${isCurrent ? 'bg-[#edf5ff]' : ''}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-xs font-semibold">
                            {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                          </span>
                          <StatusBadge tone={lifecycleTone(rev.state)} label={LIFECYCLE_LABELS[rev.state]} />
                          {isLatestRev && <span className="text-[11px] text-[#525252]">최신</span>}
                          {isCurrent && <span className="text-[11px] text-[#525252]">현재 보는 개정</span>}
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
                                    `${formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} 이전 버전 다운로드를 시작했습니다: ${name}`,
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
                      <p className="text-[11px] text-[#525252]">
                        {formatUtcDateTime(rev.createdAt)}
                        {rev.note ? ` · ${rev.note}` : ''}
                      </p>
                      {version.file ? (
                        <div className="text-[11px] text-[#161616] space-y-0.5">
                          <p>
                            {version.file.fileName} · {formatFileSize(version.file.sizeBytes)} ({version.file.sizeBytes.toLocaleString()} bytes) ·{' '}
                            {version.file.mimeType ?? '—'}
                          </p>
                          <p className="font-mono-num break-all text-[#525252]">SHA-256 {version.file.sha256}</p>
                        </div>
                      ) : (
                        <p className="text-[11px] text-[#525252]">파일 없음</p>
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
              className="border border-[#da1e28] bg-white p-3 text-sm text-[#161616]"
            >
              요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.
              {revisionParam && <span className="block text-xs text-[#525252] mt-1 font-mono-num">revisionId: {revisionParam}</span>}
            </p>
          )}
          {revisionParam && (
            <Button variant="tertiary" size="sm" data-testid="pdm-doc-show-latest-action" onClick={() => showRevision(null)}>
              최신 개정 보기
            </Button>
          )}
        </div>
      )}

      <Modal open={discardOpen} title="변경 내용을 버릴까요?" onClose={() => setDiscardOpen(false)} testId="pdm-doc-discard-modal">
        <p className="text-sm text-[#161616]">저장하지 않은 제목 변경을 버리고 최신 서버 내용으로 되돌립니다.</p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={() => setDiscardOpen(false)}>
            취소
          </Button>
          <Button
            variant="danger"
            size="md"
            data-testid="pdm-doc-discard-confirm"
            onClick={() => {
              draft.discard();
              save.clearError();
              setValidationError(null);
              setDiscardOpen(false);
            }}
          >
            버리기
          </Button>
        </div>
      </Modal>

      <Modal
        open={revisionOpen}
        title="새 개정 만들기"
        subtitle={
          item
            ? `${item.number} ${formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)}`
            : undefined
        }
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
                if (revisionParam) showRevision(null);
                await reloadAfterChange();
              }
            })();
          }}
        >
          <ErrorBanner error={toDisplayError(revisionMutation.error)} />
          <p className="text-xs text-[#525252]">
            발행된 최신 개정 다음 번호(B.1 등)를 만들고, 반복은 체크인으로만 만듭니다.
          </p>
          <div>
            <label htmlFor="pdm-doc-revision-note" className="block text-xs font-semibold text-[#161616] mb-1">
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
              disabled={revisionMutation.pending}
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
