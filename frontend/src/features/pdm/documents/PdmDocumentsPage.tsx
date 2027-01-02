import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, Plus, RefreshCw, Search, Upload } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { formatUtcDateTime } from '../../../api/labels';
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
  PdmRevisionView,
  PdmScope,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { usePublicSettings } from '../../../context/PublicSettingsContext';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedChanges, useUnsavedGuard } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, type ScopedMutation } from '../../../hooks';
import { authMessageLang, translate, useCurrentLocale, type MessageKey, type MessageParams } from '../../../i18n/I18nContext';
import { EcnDenial, useEcnReadAccess } from '../change/ecnReadAccess';
import { AutoNumberButton } from '../common/AutoNumberButton';
import { PdmDiscardDraftModal, PdmDraftAlerts } from '../common/PdmDraftFeedback';
import { revisionLockedReason } from '../common/pdmDraftState';
import { PdmListError } from '../common/PdmListError';
import { PdmListPager } from '../common/PdmListPager';
import { PdmNoScope } from '../common/PdmNoScope';
import { lifecycleTone } from '../common/PdmRevisionBadge';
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
import { usePdmReadDenial } from '../common/usePdmReadDenial';
import { pdmPermissions, usePdmScope } from '../common/usePdmScope';
import { usePdmPagedList } from '../common/usePdmPagedList';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { PdmOutdatedNote, PdmReadError, useSavedUnread } from '../parts/PdmReadError';
import { useDocumentWrite, type DocumentWriteKind } from './documentWrites';
import { PdmOwnerChange } from '../common/PdmOwnerChange';
import { MissingFileNotice } from '../common/MissingFileNotice';
import { PdmRecoveryAction } from '../common/PdmRecoveryAction';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

const DOC_SELECTION_KEYS = ['doc', 'docRev', 'q'] as const;

function useDocumentText() {
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: MessageParams) => translate(locale, key, params);
  return { locale, t };
}

/** PdmRevisionBadge와 같은 배지. 상태 이름만 화면 언어를 따른다. */
const DocumentRevisionBadge: React.FC<{ revision: PdmRevisionView }> = ({ revision }) => {
  const { t } = useDocumentText();
  return (
    <StatusBadge
      tone={lifecycleTone(revision.state)}
      label={`${formatPdmRevisionLabel(revision.revisionLabel, revision.iteration)} · ${t(`pdmDoc.state.${revision.state}`)}`}
    />
  );
};

export const PdmDocumentsPage: React.FC = () => {
  const { locale, t } = useDocumentText();
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(DOC_SELECTION_KEYS);
  const denial = usePdmReadDenial(scopeState, DOC_SELECTION_KEYS);

  return (
    <div className="space-y-6" data-testid="pdm-documents-page">
      <PdmScopeHeader
        scopeState={{ ...scopeState, reloadScopes: denial.reloadScopes }}
        title="문서 (Document)"
        description={t('pdmDoc.pageDescription')}
        descriptionLang={locale}
      />
      {denial.hidden ? null : denial.error ? (
        <ErrorBanner error={denial.error} />
      ) : scopeState.scope ? (
        <EcnDenial.Provider value={denial.deny}>
          <DocumentsWorkspace key={scopeState.scope.id} scope={scopeState.scope} />
        </EcnDenial.Provider>
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const DocumentsWorkspace: React.FC<{ scope: PdmScope }> = ({ scope }) => {
  const { locale, t } = useDocumentText();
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

  const { query: listQuery, paging } = usePdmPagedList<PdmDocument>({
    scopeId: scope.id,
    listId: `documents:${q}`,
    load: (page, ctx) => pdmApi.listDocumentsPage(scope.id, q, page, ctx),
  });
  useReloadListBehindScope(scope, listQuery);
  useEcnReadAccess(listQuery.error);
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
      <section tabIndex={-1} className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0 focus-visible:outline-2 focus-visible:outline-carbon-focus" aria-label="문서 목록">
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
            <p lang={locale} className="text-[11px] text-carbon-ink-muted" data-testid="pdm-doc-readonly-note">
              {t('pdmDoc.listReadOnly', { role: permissions.role ?? t('pdmDoc.nonMember') })}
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

        <PdmListError query={listQuery} />
        <PdmOutdatedNote query={listQuery} locale={locale} className="px-3 pb-3" />

        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="문서 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? null : documents.length === 0 ? (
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
                    <div lang={locale} className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{doc.number}</span>
                      <DocumentRevisionBadge revision={doc.revision} />
                    </div>
                    <p className="text-xs text-carbon-ink">{doc.title}</p>
                    <p lang={locale} className="text-[11px] text-carbon-ink-muted">
                      {doc.checkout
                        ? t('pdmDoc.rowCheckedOut', { owner: userDisplayName(doc.ownerId), user: userDisplayName(doc.checkout.userId) })
                        : t('pdmDoc.rowNotCheckedOut', { owner: userDisplayName(doc.ownerId) })}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <PdmListPager paging={paging} selectedHidden={docParam !== null && !documents.some((item) => item.id === docParam)} />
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
          <div lang={locale}>
            <EmptyState title={t('pdmDoc.selectTitle')} description={t('pdmDoc.selectHint')} />
          </div>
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
  const { locale, t } = useDocumentText();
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
        <ErrorBanner error={toDisplayError(create.error)} onReload={reloadLatest} />
        <PdmReadError query={listQuery} />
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
        <p lang={locale} className="text-xs text-carbon-ink-muted">{t('pdmDoc.createNote')}</p>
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

/** 보낸 쓰기. 문서를 떠나면 훅이 결과를 버리므로 답을 여기에 남긴다. */
interface SentWrite {
  saved: boolean;
  error: unknown;
}

const recordAnswer = async <R,>(request: SentWrite, answer: Promise<R>): Promise<R> => {
  try {
    const result = await answer;
    request.saved = true;
    return result;
  } catch (error) {
    request.error = error;
    throw error;
  }
};

/** 거절된 뒤 초점이 돌아온 단추를, 누르고 있던 Enter가 다시 누르지 않게 한다. 손을 떼고 새로 누르면 그대로 보낸다. */
const ignoreHeldEnter = (e: React.KeyboardEvent) => {
  if (e.key === 'Enter' && e.repeat) e.preventDefault();
};

/** 체크아웃 단추를 누른 자리. button이 없으면 사라진 알림에서 초점을 잃은 것이다. */
interface CheckoutPress {
  key: string;
  button: HTMLElement | null;
}

/** 답을 받은 체크아웃, 취소, 체크인. answer는 그 답의 순번이고, released는 저장돼 체크아웃이 풀렸다는 뜻이다. */
interface CheckoutChange {
  key: string;
  message: MessageKey;
  released: boolean;
  answer: number;
  readFailed: boolean;
}

/** 쓰기 뒤의 상태를 읽지 못했다는 알림. 다시 읽는 동안에도 단추를 남겨 초점을 지킨다. */
const CheckoutUnread: React.FC<{
  noticeRef: React.MutableRefObject<HTMLDivElement | null>;
  message: string;
  retryLabel: string;
  busy: boolean;
  onRetry: () => void;
  /** 초점이 안에 있는 채로 알림이 사라질 때 불린다. */
  onFocusLost: () => void;
}> = ({ noticeRef, message, retryLabel, busy, onRetry, onFocusLost }) => {
  const lostRef = useRef(onFocusLost);
  lostRef.current = onFocusLost;
  useLayoutEffect(() => {
    const notice = noticeRef.current;
    return () => {
      if (notice?.contains(document.activeElement)) lostRef.current();
    };
  }, [noticeRef]);
  return (
    <div
      ref={noticeRef}
      role="alert"
      tabIndex={-1}
      data-testid="pdm-doc-checkout-unconfirmed"
      className="flex flex-wrap items-center justify-between gap-2 border border-carbon-hairline-strong border-l-4 border-l-carbon-error bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink focus-visible:outline-2 focus-visible:outline-carbon-focus"
    >
      <p>{message}</p>
      <Button
        variant="tertiary"
        size="sm"
        data-testid="pdm-doc-checkout-retry"
        aria-disabled={busy || undefined}
        className={busy ? 'opacity-60 cursor-not-allowed' : ''}
        onClick={() => {
          if (!busy) onRetry();
        }}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        {retryLabel}
      </Button>
    </div>
  );
};

const DocumentDetailPanel: React.FC<{
  scoped: PdmScope;
  documentId: string;
  revisionParam: string | null;
  listQuery: ReturnType<typeof useScopedQuery<PdmItemsResponse<PdmDocument>>>;
}> = ({ scoped, documentId, revisionParam, listQuery }) => {
  const { locale, t } = useDocumentText();
  const { currentUser, currentLogin, userDisplayName, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const permissions = useMemo(() => pdmPermissions(scoped, currentUser?.id), [scoped, currentUser?.id]);
  const { hasUnsaved } = useUnsavedChanges();
  const targetId = `doc:${documentId}:${revisionParam ?? 'latest'}`;
  const { uploadNotice } = usePublicSettings();
  const fileInputId = useId();

  const [checkinFile, setCheckinFile] = useState<File | null>(null);
  const [checkinNote, setCheckinNote] = useState('');
  const [checkinValidationError, setCheckinValidationError] = useState<MessageKey | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [downloadMessage, setDownloadMessage] = useState<{ key: MessageKey; params: MessageParams } | null>(null);
  const [revisionOpen, setRevisionOpen] = useState(false);
  /** 개정 창을 열 때의 최신 개정. 다시 읽은 뒤 달라졌으면 이미 다른 개정이 생긴 것이다. */
  const [revisionBaseId, setRevisionBaseId] = useState<string | null>(null);
  /** 개정 창을 열 때의 기준 개정 라벨. 충돌 재조회로 최신 개정이 바뀌어도 부제목이 덮이지 않게 고정한다. */
  const [revisionBaseLabel, setRevisionBaseLabel] = useState<string | null>(null);
  const [revisionNote, setRevisionNote] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const checkinFormRef = useRef<HTMLFormElement | null>(null);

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

  /** 지금까지 답을 받은 체크아웃, 취소, 체크인의 수. 상세마다 읽기 시작할 때의 수를 남겨, 답보다 먼저 읽은 상세를 가려낸다. */
  const checkoutAnswersRef = useRef(0);
  const detailQuery = useScopedQuery<PdmItemResponse<PdmDocument> & { checkoutAnswers: number }>({
    scopeId: scoped.id,
    targetId,
    load: async (ctx) => {
      const checkoutAnswers = checkoutAnswersRef.current;
      return { ...(await pdmApi.getDocument(scoped.id, documentId, revisionParam, ctx)), checkoutAnswers };
    },
  });
  const versionsQuery = useScopedQuery<PdmItemsResponse<DocumentVersion>>({
    scopeId: scoped.id,
    targetId: `doc-versions:${documentId}`,
    load: (ctx) => pdmApi.listDocumentVersions(scoped.id, documentId, ctx),
  });

  useEcnReadAccess(detailQuery.error);
  useEcnReadAccess(versionsQuery.error);

  const item = detailQuery.data?.item ?? null;
  const { savedUnread, watchSaved } = useSavedUnread(
    JSON.stringify([sessionEpoch, scoped.id, documentId]),
    detailQuery.data?.scopeVersion,
  );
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
    validate: (value) =>
      validateRequiredText(value.title, '제목', 200) &&
      (value.title.trim() ? 'pdmDoc.edit.titleTooLong' : 'pdmDoc.edit.titleRequired'),
    toPayload: (value) => ({ title: value.title.trim() }),
    send: (payload, version, ctx) => {
      clearActionErrors();
      return watchSaved(pdmApi.putDocument(scoped.id, documentId, payload, version, ctx));
    },
    reloadAfterSave: () => reloadDetailAndList(),
    onLateScopeChange: () => {
      void detailQuery.reload();
      void listQuery.reload();
    },
  });
  const { draft, conflict } = editor;
  // validate는 문구 대신 키를 남긴다. 알림이 떠 있는 동안 언어를 바꿔도 따라간다.
  const titleError = editor.validationError && t(editor.validationError as MessageKey, { max: 200 });
  const checkoutMutation = useScopedMutation<SentWrite, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-checkout:${documentId}`,
    send: (request, version, ctx) => recordAnswer(request, pdmApi.checkoutDocument(scoped.id, documentId, version, ctx)),
  });
  const cancelMutation = useScopedMutation<SentWrite, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-cancel:${documentId}`,
    send: (request, version, ctx) => recordAnswer(request, pdmApi.cancelCheckout(scoped.id, documentId, version, ctx)),
  });
  const checkinMutation = useScopedMutation<SentWrite & { file: File; note: string }, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-checkin:${documentId}`,
    send: (input, version, ctx) =>
      recordAnswer(input, pdmApi.checkinDocument(scoped.id, documentId, input.file, input.note.trim() || null, version, ctx)),
  });
  const revisionMutation = useScopedMutation<PdmRevisionCreate, PdmWriteResponse<PdmDocument>>({
    scopeId: scoped.id,
    targetId: `doc-revision:${documentId}`,
    send: (payload, version, ctx) =>
      watchWrite(pdmApi.createDocumentRevision(scoped.id, documentId, payload, version, ctx)),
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

  // 쓰기 훅의 잠금은 방문마다 새로 시작한다. 답을 받기 전에 문서나 화면을 떠났다 돌아와도 같은 세션과 문서의 쓰기를 이어서 안다.
  const documentWrite = useDocumentWrite(
    scoped.id,
    JSON.stringify([sessionEpoch, currentLogin, scoped.id, documentId]),
    ({ kind, saved, returned }) => void settleWrite(kind, saved, returned),
    () => void readAfterOtherSave(),
  );

  /** 개정과 소유자 변경처럼 위의 세 쓰기가 아닌 것의 답. 떠난 뒤의 저장과, 저장 뒤 읽지 못한 것을 함께 안다. */
  const watchWrite = <R,>(answer: Promise<R>) => watchSaved(documentWrite.watchAnswer(answer));

  const actionError =
    (!editable ? editor.saveError : null) ??
    checkoutMutation.error ??
    cancelMutation.error ??
    checkinMutation.error ??
    documentWrite.error ??
    revisionMutation.error ??
    downloadMutation.error;

  const showRevision = (revisionId: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (revisionId) next.set('docRev', revisionId);
    else next.delete('docRev');
    setSearchParams(next);
  };

  // 차례로 기다리면 그사이 사용자나 문서가 바뀐 뒤에 남은 읽기를 새 대상으로 보낸다. 쓰기의 답을 받은 지금 한꺼번에 보낸다.
  const reloadDetailAndList = async () => {
    await Promise.all([detailQuery.reload(), listQuery.reload()]);
  };
  const reloadAfterChange = async () => {
    await Promise.all([detailQuery.reload(), versionsQuery.reload(), listQuery.reload()]);
  };

  /** 새 작업을 보낼 때도 부른다. 앞선 작업의 오류가 이번 결과를 가리거나 성공한 뒤에 남지 않게 한다. */
  const clearActionErrors = () => {
    if (!editable) editor.clearErrors();
    checkoutMutation.clearError();
    cancelMutation.clearError();
    checkinMutation.clearError();
    documentWrite.clearError();
    revisionMutation.clearError();
    downloadMutation.clearError();
    // 앞서 푼 체크아웃의 알림도 새로 읽은 뒤면 지운다.
    if (recovered && !checkoutUnconfirmed) setCheckoutChange(null);
  };

  // 누른 단추는 보내는 동안 잠기고 성공하면 사라진다. 그 단추에서 초점을 잃었을 때만 같은 문서의 체크아웃 상태로
  // 옮긴다. 되돌리는 단추로 옮기지 않아 길게 누른 Enter가 새 요청을 보내지 않는다.
  const checkoutStatusRef = useRef<HTMLDivElement | null>(null);
  const checkoutSectionRef = useRef<HTMLElement | null>(null);
  const checkoutUnreadRef = useRef<HTMLDivElement | null>(null);
  const focusKey = JSON.stringify([targetId, sessionEpoch]);
  const pressedRef = useRef<CheckoutPress | null>(null);
  const [settledPress, setSettledPress] = useState<CheckoutPress | null>(null);

  // 체크아웃, 그 취소, 체크인이 답을 받은 뒤 상세를 새로 읽기 전까지 화면의 체크아웃 상태는 옛것이다.
  // 그동안 명령을 잠그고, 읽기에 실패하면 옛 상태 대신 알림과 읽기만 하는 단추를 보인다.
  const [checkoutChange, setCheckoutChange] = useState<CheckoutChange | null>(null);
  const checkoutUnconfirmed =
    checkoutChange?.key === focusKey && (detailQuery.data?.checkoutAnswers ?? -1) < checkoutChange.answer;
  const detailReading = detailQuery.status === 'loading' || detailQuery.status === 'refreshing';
  if (checkoutChange && checkoutUnconfirmed && !checkoutChange.readFailed && !detailReading) {
    setCheckoutChange({ ...checkoutChange, readFailed: true });
  }
  const checkoutUnread = checkoutChange && checkoutUnconfirmed && checkoutChange.readFailed ? checkoutChange.message : null;
  /** 취소나 체크인이 저장됐고 아직 새로 읽지 못했다. 남은 체크인 칸에 쓴 내용이 다음 체크아웃에 되살아나지 않도록 칸을 바로 없앤다. */
  const checkoutReleased = checkoutUnconfirmed && checkoutChange?.released;
  /** 관리자가 다른 사용자의 체크아웃을 풀었다. 새로 읽을 때까지 이전 사용자를 보이지 않고, 읽은 뒤에도 다음 작업까지 알림을 둔다. */
  const recovered = checkoutChange?.key === focusKey && checkoutChange.message === 'pdmDoc.checkout.releasedUnread';
  const holderGone = recovered && checkoutUnconfirmed;
  /** 체크인한 파일을 아직 읽지 못했다. 화면의 상세는 체크인 전의 것이라 파일이 없다고 말할 수 없다. */
  const checkedInFileUnread = checkoutUnconfirmed && checkoutChange?.message === 'pdmDoc.checkout.checkedInUnread';

  useEffect(() => {
    // 대상이 바뀐 뒤에는 이전 누름과 이전 쓰기를 다시 적용하지 않는다.
    pressedRef.current = null;
    setSettledPress(null);
    setCheckoutChange(null);
  }, [focusKey]);

  useEffect(() => {
    // 떠나 있는 동안 거절된 쓰기다. 돌아와서 한 첫 읽기에 실패하면 같은 알림과 다시 읽기를 보인다. 읽고 나면 거절된 까닭이 보인다.
    if (documentWrite.error === null) return;
    const answer = checkoutAnswersRef.current;
    setCheckoutChange((prev) =>
      prev?.key === focusKey ? prev : { key: focusKey, message: 'pdmDoc.checkout.unread', released: false, answer, readFailed: false },
    );
  }, [documentWrite.error, focusKey]);

  useEffect(() => {
    if (!settledPress || settledPress.key !== focusKey) return;
    // 앞선 읽기가 새 읽기로 바뀌었으면 그 결과까지 기다린다.
    if (checkoutUnconfirmed && !checkoutUnread) return;
    setSettledPress(null);
    const { button } = settledPress;
    const active = document.activeElement;
    if (active && active !== document.body && active !== button) return;
    if (button?.isConnected && !button.matches(':disabled')) button.focus();
    else (checkoutUnreadRef.current ?? checkoutStatusRef.current)?.focus();
  }, [settledPress, focusKey, checkoutUnconfirmed, checkoutUnread]);

  // 새 개정 창의 만들기 단추도 보내고 다시 읽는 동안 잠겨 초점을 잃는다. 거절되면 다시 읽은 뒤 같은 창의 거절 까닭으로 옮긴다.
  // 만들기 단추로 되돌리지 않아 길게 누른 Enter가 확인 없이 다시 보내지 않는다.
  const revisionErrorRef = useRef<HTMLDivElement | null>(null);
  const revisionPressedRef = useRef(false);
  const [revisionRefused, setRevisionRefused] = useState(false);

  useEffect(() => {
    // 창을 닫았거나 대상이 바뀐 뒤에는 이전 누름을 적용하지 않는다.
    revisionPressedRef.current = false;
    setRevisionRefused(false);
  }, [revisionOpen, focusKey]);

  useEffect(() => {
    if (!revisionRefused || revisionMutation.pending || detailReading) return;
    setRevisionRefused(false);
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(':disabled')) return;
    revisionErrorRef.current?.focus();
  }, [revisionRefused, revisionMutation.pending, detailReading]);

  /**
   * 이 문서를 보는 동안 답을 받은 쓰기. 거절돼도 다른 사용자의 체크아웃·범위 버전 상승을 반영하도록 최신 상태를 다시 읽는다.
   * 떠나지 않은 체크인이 거절되면 입력을 그대로 두고 오류만 보인다. 잠겨서 잃은 초점은 누른 단추로 되돌린다.
   */
  const settleWrite = async (kind: DocumentWriteKind, saved: boolean, returned: boolean) => {
    if (kind === 'checkin' && !saved && !returned) {
      const press = pressedRef.current;
      pressedRef.current = null;
      if (press) setSettledPress(press);
      return;
    }
    const released = saved && kind !== 'checkout';
    setCheckoutChange({
      key: focusKey,
      message: !saved
        ? 'pdmDoc.checkout.unread'
        : kind === 'checkin'
          ? 'pdmDoc.checkout.checkedInUnread'
          : kind === 'cancel'
            ? 'pdmDoc.checkout.cancelledUnread'
            : 'pdmDoc.checkout.savedUnread',
      released,
      answer: (checkoutAnswersRef.current += 1),
      readFailed: false,
    });
    if (released) {
      // 체크인 칸에서 쓰고 있었으면 칸과 함께 초점을 잃는다.
      if (!pressedRef.current && checkinFormRef.current?.contains(document.activeElement)) {
        pressedRef.current = { key: focusKey, button: null };
      }
      clearCheckinInputs();
    }
    const press = pressedRef.current;
    const detailRead = detailQuery.reload();
    if (saved) void versionsQuery.reload();
    void listQuery.reload();
    await detailRead;
    if (press && pressedRef.current === press) {
      pressedRef.current = null;
      setSettledPress(press);
    }
  };

  /**
   * 같은 범위의 다른 문서나 이 문서의 앞선 방문에서 보낸 쓰기가 늦게 저장됐다. 범위 버전이 올라 이 문서의 버전이 낡았으므로 새로 읽는다.
   * 읽을 때까지 체크아웃 명령을 잠그고, 잠겨서 잃은 초점만 되돌린다. 고치던 제목은 그대로 두고 충돌을 알린다.
   */
  const readAfterOtherSave = async () => {
    const active = document.activeElement;
    const button = active instanceof HTMLElement && checkoutSectionRef.current?.contains(active) ? active : null;
    const answer = (checkoutAnswersRef.current += 1);
    setCheckoutChange((prev) =>
      prev && checkoutUnconfirmed
        ? { ...prev, answer, readFailed: false }
        : { key: focusKey, message: 'pdmDoc.checkout.unread', released: false, answer, readFailed: false },
    );
    void listQuery.reload();
    await detailQuery.reload();
    if (button) setSettledPress({ key: focusKey, button });
  };

  /** 다른 사용자의 체크아웃을 풀었다. 누른 단추와 창은 사라졌으므로 초점은 새로 읽은 체크아웃 상태로 옮긴다. */
  const settleRecovery = async () => {
    setCheckoutChange({
      key: focusKey,
      message: 'pdmDoc.checkout.releasedUnread',
      released: true,
      answer: (checkoutAnswersRef.current += 1),
      readFailed: false,
    });
    const press: CheckoutPress = { key: focusKey, button: null };
    pressedRef.current = press;
    await reloadAfterChange();
    if (pressedRef.current !== press) return;
    pressedRef.current = null;
    setSettledPress(press);
  };

  const sendWrite = async <I extends SentWrite>(
    kind: DocumentWriteKind,
    mutation: ScopedMutation<I, PdmWriteResponse<PdmDocument>>,
    request: I,
  ) => {
    const settle = documentWrite.begin(kind);
    if (!settle) return;
    clearActionErrors();
    const outcome = await mutation.run(request, detailQuery.data?.scopeVersion ?? 0);
    settle({ saved: request.saved, returned: outcome.kind === 'discarded', error: request.error });
  };

  const runCheckoutChange = (kind: 'checkout' | 'cancel', button: HTMLElement) => {
    setCheckinValidationError(null);
    pressedRef.current = document.activeElement === button ? { key: focusKey, button } : null;
    void sendWrite(kind, kind === 'cancel' ? cancelMutation : checkoutMutation, { saved: false, error: null });
  };

  const submitCheckin = async (button: HTMLElement | null) => {
    setCheckinValidationError(null);
    setDownloadMessage(null);
    if (!item || !canCheckin) {
      setCheckinValidationError('pdmDoc.checkin.unavailable');
      return;
    }
    if (!checkinFile) {
      setCheckinValidationError('pdmDoc.checkin.fileRequired');
      return;
    }
    if (checkinFile.size > MAX_FILE_BYTES) {
      setCheckinValidationError('pdmDoc.checkin.fileTooLarge');
      return;
    }
    if (checkinNote.length > 1000) {
      setCheckinValidationError('pdmDoc.checkin.noteTooLong');
      return;
    }
    pressedRef.current = button && document.activeElement === button ? { key: focusKey, button } : null;
    await sendWrite('checkin', checkinMutation, { file: checkinFile, note: checkinNote, saved: false, error: null });
  };

  /** 상세를 아직 한 번도 읽지 못했을 때도 보인다. */
  const checkoutNotice = checkoutUnread && (
    <CheckoutUnread
      noticeRef={checkoutUnreadRef}
      message={t(checkoutUnread)}
      retryLabel={t('pdmDoc.checkout.retry')}
      busy={detailReading}
      onRetry={() => void detailQuery.reload()}
      onFocusLost={() => setSettledPress({ key: focusKey, button: null })}
    />
  );

  const detailError = detailQuery.error;
  const fixedNotFound =
    !!revisionParam && detailError instanceof ApiError && detailError.status === 404;

  return (
    <div className="space-y-4" data-testid="pdm-doc-detail">
      {detailQuery.status === 'loading' && !checkoutUnread ? (
        <div lang={locale}><LoadingState label={t('pdmDoc.loading')} /></div>
      ) : detailQuery.data && item ? (
        <>
          {/* 체크아웃 상태를 확인하지 못했으면 아래의 알림이 이유와 다시 읽기를 보인다. */}
          {!checkoutUnread && <PdmReadError query={detailQuery} locale={locale} saved={savedUnread} />}
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
            <div className="min-w-0">
              <div lang={locale} className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{item.number}</span>
                <DocumentRevisionBadge revision={item.revision} />
                {!isLatest && <StatusBadge tone="neutral" label={t('pdmDoc.pastRevision')} />}
                {item.checkout && !checkoutUnread && !holderGone && <StatusBadge tone="warning" label={t('pdmDoc.checkedOut')} />}
              </div>
              <h2 className="text-lg font-semibold text-carbon-ink mt-1">{item.title}</h2>
              <p lang={locale} className="text-xs text-carbon-ink-muted mt-1">
                {t('pdmDoc.ownerStarted', { owner: userDisplayName(item.ownerId) })}{' '}
                <span className="font-mono-num">{formatUtcDateTime(item.revision.createdAt)}</span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button lang={locale} variant="tertiary" size="sm" data-testid="pdm-doc-refresh-btn" onClick={() => void detailQuery.reload()}>
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                {t('pdmDoc.refresh')}
              </Button>
              {revisionParam && (
                <Button lang={locale} variant="tertiary" size="sm" data-testid="pdm-doc-show-latest-btn" onClick={() => showRevision(null)}>
                  {t('pdmDoc.showLatest')}
                </Button>
              )}
              <PdmOwnerChange
                scoped={scoped}
                entityType="DOCUMENT"
                entityId={documentId}
                ownerId={item.ownerId}
                version={detailQuery.data.scopeVersion}
                disabledReason={draft.dirty ? t('pdmDoc.ownerDirty') : undefined}
                onChanged={() => {
                  clearActionErrors();
                  return reloadDetailAndList();
                }}
                watchAnswer={watchWrite}
              />
              {canRevise && (
                <Button
                  lang={locale}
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
                  {t('pdmDoc.revision.open')}
                </Button>
              )}
            </div>
          </div>

          {lockedReason && (
            <p
              lang={locale}
              className="border border-carbon-hairline border-l-4 border-l-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
              data-testid="pdm-doc-readonly-reason"
            >
              {t(`pdmDoc.readOnly.${lockedReason}`)}
              {lockedReason === 'ROLE' && ` ${t('pdmDoc.currentRole', { role: permissions.role ?? t('pdmDoc.nonMember') })}`}
            </p>
          )}

          {actionError && (
            // 버전 충돌 알림은 공통 부품의 한국어 문구다.
            <div lang={isStaleVersion(actionError) ? 'ko' : locale}>
              <ErrorBanner
                error={toDisplayError(actionError)}
                onReload={() => {
                  clearActionErrors();
                  void detailQuery.reload();
                  void versionsQuery.reload();
                  void listQuery.reload();
                }}
                onDismiss={clearActionErrors}
                dismissLabel={t('common.dismissError')}
                messageLang={authMessageLang}
              />
            </div>
          )}
          {downloadMessage && (
            <p lang={locale} role="status" data-testid="pdm-doc-download-status" className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2">
              {t(downloadMessage.key, downloadMessage.params)}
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
              <div lang={locale} className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-carbon-ink">{t('pdmDoc.edit.heading')}</h3>
                <div className="flex items-center gap-2 text-xs text-carbon-ink-muted" role="status" aria-live="polite">
                  {draft.dirty && <span data-testid="pdm-doc-dirty-indicator">{t('pdmDoc.edit.dirty')}</span>}
                  {editor.pending && <span>{t('pdmDoc.edit.saving')}</span>}
                  <span className="font-mono-num">{t('pdmDoc.edit.base', { version: draft.baseVersion })}</span>
                </div>
              </div>
              <PdmDraftAlerts
                editor={{ ...editor, formError: titleError ?? editor.formError }}
                detailQuery={detailQuery}
                lang={locale}
                dismissLabel={t('common.dismissError')}
              />
              <div>
                <label lang={locale} htmlFor="pdm-doc-edit-title" className="block text-xs font-semibold text-carbon-ink mb-1">
                  {t('pdmDoc.edit.title')}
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
              <div lang={locale} className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  data-testid="pdm-doc-save-btn"
                  disabled={!draft.dirty || editor.pending || !!conflict}
                  disabledReason={conflict ? t('pdmDoc.edit.conflictFirst') : !draft.dirty ? t('pdmDoc.edit.unchanged') : undefined}
                >
                  {editor.pending ? t('pdmDoc.edit.saving') : t('pdmDoc.edit.save')}
                </Button>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="pdm-doc-discard-btn"
                  disabled={!draft.dirty || editor.pending}
                  onClick={() => editor.setDiscardOpen(true)}
                >
                  {t('pdmDoc.edit.discard')}
                </Button>
              </div>
            </form>
          )}

          {/* Checkout & Checkin */}
          <section ref={checkoutSectionRef} lang={locale} className="border border-carbon-hairline p-3 space-y-3" aria-label={t('pdmDoc.checkout.section')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-carbon-ink">{t('pdmDoc.checkout.heading')}</h3>
              {!checkoutUnread && (
                <div ref={checkoutStatusRef} tabIndex={-1} data-testid="pdm-doc-checkout-status" className="focus-visible:outline-2 focus-visible:outline-carbon-focus">
                  {holderGone ? null : item.checkout ? (
                    <div className="flex flex-wrap items-center gap-2" data-testid="pdm-doc-checkout-info">
                      <span className="text-xs text-carbon-ink">
                        {t('pdmDoc.checkout.holder', { user: userDisplayName(item.checkout.userId) })}
                      </span>
                      <span className="text-xs text-carbon-ink-muted font-mono-num">
                        {formatUtcDateTime(item.checkout.checkedOutAt)}
                      </span>
                      <span className="text-xs text-carbon-ink-muted font-mono-num">
                        {t('pdmDoc.checkout.base', { revision: checkoutBaseLabel ?? '' })}
                      </span>
                    </div>
                  ) : (
                    <span className="text-xs text-carbon-ink-muted">{t('pdmDoc.checkout.none')}</span>
                  )}
                </div>
              )}
            </div>

            {checkoutNotice}
            {recovered && !checkoutUnread && (
              <p role="status" data-testid="pdm-doc-checkout-released" className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2">
                {t('pdmDoc.checkout.released')}
              </p>
            )}

            {permissions.canEdit && isLatest && item.revision.state === 'IN_WORK' && !item.checkout && !checkoutUnread && (
              <div className="space-y-2">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="pdm-doc-checkout-btn"
                  disabled={!!documentWrite.pending || detailQuery.status !== 'ready'}
                  onKeyDown={ignoreHeldEnter}
                  onClick={(e) => runCheckoutChange('checkout', e.currentTarget)}
                >
                  {documentWrite.pending === 'checkout' ? t('pdmDoc.checkout.pending') : t('pdmDoc.checkout.action')}
                </Button>
                <p className="text-[11px] text-carbon-ink-muted">
                  {t('pdmDoc.checkout.hint')}
                </p>
              </div>
            )}

            {checkoutByMe && !(checkoutReleased && checkoutUnread) && (
              <div className="space-y-3 border-t border-carbon-hairline pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="pdm-doc-cancel-checkout-btn"
                    disabled={!!documentWrite.pending || checkoutUnconfirmed}
                    onKeyDown={ignoreHeldEnter}
                    onClick={(e) => runCheckoutChange('cancel', e.currentTarget)}
                  >
                    {documentWrite.pending === 'cancel' ? t('pdmDoc.checkout.cancelling') : t('pdmDoc.checkout.cancel')}
                  </Button>
                  <span className="text-[11px] text-carbon-ink-muted">{t('pdmDoc.checkout.holderOnly')}</span>
                </div>
                {checkoutReleased ? null : canCheckin ? (
                  <form
                    ref={checkinFormRef}
                    className="space-y-3 border border-carbon-hairline bg-carbon-surface-1 p-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitCheckin((e.nativeEvent as SubmitEvent).submitter);
                    }}
                    data-testid="pdm-doc-checkin-form"
                  >
                    <p className="text-xs font-semibold text-carbon-ink">{t('pdmDoc.checkin.heading')}</p>
                    <div>
                      <label htmlFor={fileInputId} className="block text-xs text-carbon-ink-muted mb-1">
                        {t('pdmDoc.checkin.file')}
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
                        <p lang="ko" id={`${fileInputId}-notice`} className="mt-2 whitespace-pre-wrap text-xs leading-5 text-carbon-ink-muted [overflow-wrap:anywhere]">
                          {uploadNotice}
                        </p>
                      )}
                      {checkinFile && (
                        <p className="text-[11px] text-carbon-ink-muted mt-1">
                          {t('pdmDoc.checkin.selected', { name: checkinFile.name, size: formatFileSize(checkinFile.size) })}
                        </p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="pdm-doc-checkin-note" className="block text-xs text-carbon-ink-muted mb-1">
                        {t('pdmDoc.checkin.note')}
                      </label>
                      <textarea
                        id="pdm-doc-checkin-note"
                        lang="ko"
                        data-testid="pdm-doc-checkin-note"
                        rows={2}
                        value={checkinNote}
                        onChange={(e) => setCheckinNote(e.target.value)}
                        className="carbon-input"
                      />
                    </div>
                    {checkinValidationError && (
                      <p role="alert" data-testid="pdm-doc-validation-error" className="text-xs text-carbon-error">
                        {t(checkinValidationError)}
                      </p>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      type="submit"
                      data-testid="pdm-doc-checkin-submit"
                      disabled={!!documentWrite.pending || checkoutUnconfirmed}
                      onKeyDown={ignoreHeldEnter}
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      {documentWrite.pending === 'checkin' ? t('pdmDoc.checkin.pending') : t('pdmDoc.checkin.action')}
                    </Button>
                  </form>
                ) : (
                  <p
                    role="status"
                    data-testid="pdm-doc-checkin-blocked"
                    className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2"
                  >
                    {!isLatest
                      ? t('pdmDoc.checkin.pastRevision')
                      : item.revision.state !== 'IN_WORK'
                        ? t('pdmDoc.checkin.inWorkOnly')
                        : t('pdmDoc.checkin.baseMismatch')}
                  </p>
                )}
              </div>
            )}

            {item.checkout && !checkoutUnread && !holderGone && item.checkout.userId !== currentUser?.id && (
              <p className="text-xs text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-3 py-2" data-testid="pdm-doc-other-checkout">
                {t('pdmDoc.checkout.other', { user: userDisplayName(item.checkout.userId) })}
              </p>
            )}
            {item.checkout && !checkoutUnread && !holderGone && item.checkout.userId !== currentUser?.id && isLatest && permissions.canManage && scoped.policies?.checkoutRecovery && (
              <PdmRecoveryAction
                scopeId={scoped.id}
                targetId={documentId}
                identity={`${item.checkout.userId}|${item.checkout.baseRevisionId}|${item.checkout.checkedOutAt}`}
                version={detailQuery.data.scopeVersion}
                number={item.number}
                keys={{
                  action: 'checkoutRecovery.action',
                  title: 'checkoutRecovery.title',
                  effect: 'checkoutRecovery.effect',
                  pending: 'checkoutRecovery.pending',
                }}
                details={[
                  { label: 'pdmRecovery.number', value: item.number },
                  { label: 'checkoutRecovery.holder', value: userDisplayName(item.checkout.userId) },
                  { label: 'checkoutRecovery.since', value: formatUtcDateTime(item.checkout.checkedOutAt) },
                  { label: 'checkoutRecovery.base', value: checkoutBaseLabel ?? item.checkout.baseRevisionId },
                ]}
                testId="pdm-doc-recover-checkout"
                send={(input, version, ctx) => {
                  clearActionErrors();
                  const { userId: holderId, baseRevisionId, checkedOutAt } = item.checkout!;
                  return watchWrite(
                    pdmApi.recoverCheckout(scoped.id, documentId, { holderId, baseRevisionId, checkedOutAt, ...input }, version, ctx),
                  );
                }}
                onDone={settleRecovery}
                onRejected={reloadAfterChange}
              />
            )}
            {!item.checkout && !checkoutUnread && permissions.canEdit && isLatest && item.revision.state !== 'IN_WORK' && (
              <p className="text-xs text-carbon-ink-muted">{t('pdmDoc.checkout.inWorkOnly')}</p>
            )}
            {!permissions.canEdit && (
              <p className="text-xs text-carbon-ink-muted">{t('pdmDoc.checkout.roleDenied', { role: permissions.role ?? t('pdmDoc.nonMember') })}</p>
            )}
          </section>

          <section lang={locale} className="space-y-2" aria-label={t('pdmDoc.file.section')}>
            <h3 className="text-sm font-semibold text-carbon-ink">{t('pdmDoc.file.heading')}</h3>
            {item.file ? (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs border border-carbon-hairline p-3 bg-carbon-surface-subtle" data-testid="pdm-doc-current-file">
                <div>
                  <dt className="text-carbon-ink-muted">{t('pdmDoc.file.name')}</dt>
                  <dd lang="ko" className="text-carbon-ink break-all">{item.file.fileName}</dd>
                </div>
                <div>
                  <dt className="text-carbon-ink-muted">{t('pdmDoc.file.size')}</dt>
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
                {checkedInFileUnread ? (
                  t('pdmDoc.file.unread')
                ) : (
                  <>
                    <MissingFileNotice fileAttached={false} testId="pdm-doc-missing-file" />{' '}
                    {t('pdmDoc.file.empty')}
                  </>
                )}
              </p>
            )}
            <p className="text-[11px] text-carbon-ink-muted">
              {t('pdmDoc.file.kept')}
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <h3 className="text-sm font-semibold text-carbon-ink">{t('pdmDoc.history.heading')}</h3>
              <Button variant="tertiary" size="sm" data-testid="pdm-doc-versions-refresh" onClick={() => void versionsQuery.reload()}>
                {t('pdmDoc.history.refresh')}
              </Button>
            </div>
            <PdmReadError query={versionsQuery} locale={locale} />
            {versionsQuery.status === 'loading' ? (
              <LoadingState label={t('pdmDoc.history.loading')} />
            ) : !versionsQuery.data ? null : versionsQuery.data.items.length === 0 ? (
              <EmptyState title={t('pdmDoc.history.empty')} />
            ) : (
              <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-doc-versions-list">
                {versionsQuery.data.items.map((version) => {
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
                          <StatusBadge tone={lifecycleTone(rev.state)} label={t(`pdmDoc.state.${rev.state}`)} />
                          {isLatestRev && <span className="text-[11px] text-carbon-ink-muted">{t('pdmDoc.history.latest')}</span>}
                          {isCurrent && <span className="text-[11px] text-carbon-ink-muted">{t('pdmDoc.history.viewing')}</span>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`pdm-doc-version-view-${rev.revisionId}`}
                            onClick={() => showRevision(rev.revisionId)}
                          >
                            {t('pdmDoc.history.view')}
                          </Button>
                          {version.file && (
                            <Button
                              variant="tertiary"
                              size="sm"
                              data-testid={`pdm-doc-download-${rev.revisionId}`}
                              disabled={downloadMutation.pending}
                              onClick={async () => {
                                setDownloadMessage(null);
                                clearActionErrors();
                                const outcome = await downloadMutation.run(
                                  { revisionId: rev.revisionId, fallbackName: version.file?.fileName ?? 'document.bin' },
                                  0,
                                );
                                if (outcome.kind === 'applied') {
                                  const name = outcome.result.fileName ?? version.file?.fileName ?? 'document.bin';
                                  triggerBrowserDownload(outcome.result.blob, name);
                                  setDownloadMessage({
                                    key: isLatestRev ? 'pdmDoc.history.downloadLatest' : 'pdmDoc.history.downloadEarlier',
                                    params: { revision: formatPdmRevisionLabel(rev.revisionLabel, rev.iteration), name },
                                  });
                                }
                              }}
                            >
                              <Download className="w-3.5 h-3.5" aria-hidden="true" />
                              {t('pdmDoc.history.download')}
                            </Button>
                          )}
                        </div>
                      </div>
                      <p lang="ko" className="whitespace-pre-line text-[11px] text-carbon-ink-muted">
                        {formatUtcDateTime(rev.createdAt)}
                        {rev.note ? ` · ${rev.note}` : ''}
                      </p>
                      {version.file ? (
                        <div className="text-[11px] text-carbon-ink space-y-0.5">
                          <p lang="ko">
                            {version.file.fileName} · {formatFileSize(version.file.sizeBytes)} ({version.file.sizeBytes.toLocaleString()} bytes) ·{' '}
                            {version.file.mimeType ?? '—'}
                          </p>
                          <p className="font-mono-num break-all text-carbon-ink-muted">SHA-256 {version.file.sha256}</p>
                        </div>
                      ) : (
                        <p className="text-[11px] text-carbon-ink-muted">{t('pdmDoc.history.noFile')}</p>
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
          {checkoutNotice && <div lang={locale}>{checkoutNotice}</div>}
          {checkoutNotice ? (
            <ErrorBanner error={toDisplayError(detailQuery.error)} />
          ) : (
            <PdmReadError query={detailQuery} locale={locale} saved={savedUnread} />
          )}
          {fixedNotFound && (
            <p
              lang={locale}
              role="alert"
              data-testid="pdm-doc-fixed-revision-error"
              className="border border-carbon-error bg-carbon-canvas p-3 text-sm text-carbon-ink"
            >
              {t('pdmDoc.fixedNotFound')}
              {revisionParam && <span className="block text-xs text-carbon-ink-muted mt-1 font-mono-num">revisionId: {revisionParam}</span>}
            </p>
          )}
          {revisionParam && (
            <Button lang={locale} variant="tertiary" size="sm" data-testid="pdm-doc-show-latest-action" onClick={() => showRevision(null)}>
              {t('pdmDoc.showLatest')}
            </Button>
          )}
        </div>
      )}

      <PdmDiscardDraftModal editor={editor} testIdPrefix="pdm-doc">
        저장하지 않은 제목 변경을 버리고 최신 서버 내용으로 되돌립니다.
      </PdmDiscardDraftModal>

      <Modal
        open={revisionOpen}
        title={t('pdmDoc.revision.title')}
        subtitle={revisionBaseLabel ?? undefined}
        onClose={() => setRevisionOpen(false)}
        testId="pdm-doc-revision-modal"
        closeLabel={t('common.closeDialog')}
        lang={locale}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void (async () => {
              if (!item) return;
              const button = (e.nativeEvent as SubmitEvent).submitter;
              revisionPressedRef.current = button !== null && document.activeElement === button;
              clearActionErrors();
              const outcome = await revisionMutation.run(
                { change: 'NEW_REVISION', note: revisionNote.trim() || null },
                detailQuery.data?.scopeVersion ?? 0,
              );
              if (outcome.kind === 'applied') {
                setRevisionOpen(false);
                setRevisionNote('');
                if (revisionParam && !hasUnsaved()) showRevision(null);
                await reloadAfterChange();
              } else if (outcome.kind === 'failed') {
                if (revisionPressedRef.current) setRevisionRefused(true);
                if (isStaleVersion(outcome.error)) await reloadAfterChange();
              }
            })();
          }}
        >
          {!!revisionMutation.error && (
            <div
              ref={revisionErrorRef}
              tabIndex={-1}
              lang={isStaleVersion(revisionMutation.error) ? 'ko' : undefined}
              className="focus-visible:outline-2 focus-visible:outline-carbon-focus"
            >
              <ErrorBanner error={toDisplayError(revisionMutation.error)} messageLang={authMessageLang} />
            </div>
          )}
          {revisionBlocked && (
            <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-doc-revision-blocked">
              {t('pdmDoc.revision.blocked', {
                current: item
                  ? t('pdmDoc.revision.now', { revision: formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration) })
                  : t('pdmDoc.revision.changed'),
              })}
            </p>
          )}
          <p className="text-xs text-carbon-ink-muted">
            {t('pdmDoc.revision.effect')}
          </p>
          <div>
            <label htmlFor="pdm-doc-revision-note" className="block text-xs font-semibold text-carbon-ink mb-1">
              {t('pdmDoc.revision.note')}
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
              {t('pdmDoc.revision.cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              type="submit"
              disabled={revisionMutation.pending || detailQuery.status === 'refreshing' || revisionBlocked}
              data-testid="pdm-doc-revision-confirm"
            >
              {revisionMutation.pending ? t('pdmDoc.revision.creating') : t('pdmDoc.revision.create')}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export default PdmDocumentsPage;
