import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Download, Eye, Link2, RefreshCw, Unlink } from 'lucide-react';
import { formatUtcDateTime, LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  DocumentDownload,
  DocumentVersion,
  PartAttachment,
  PartAttachmentLink,
  PdmDeletedResult,
  PdmDocument,
  PdmItemsResponse,
  PdmWriteResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation, useScopedQuery } from '../../../hooks';
import { useEcnReadAccess } from '../change/ecnReadAccess';
import { lifecycleTone } from '../common/PdmRevisionBadge';
import { PdmReadError } from './PdmReadError';
import { formatFileSize, formatPdmRevisionLabel, toDisplayError, triggerBrowserDownload } from '../common/pdmHelpers';

/** 서버와 같이 파일 이름의 확장자로 형식을 가른다. STEP은 미리 보지 않고 내려받기만 한다. */
type AttachmentFormat = 'PDF' | 'STEP';

const CONTENT_TYPES: Record<AttachmentFormat, string> = {
  PDF: 'application/pdf',
  STEP: 'application/octet-stream',
};

function attachmentFormat(fileName: string): AttachmentFormat | null {
  const name = fileName.toLowerCase();
  if (name.endsWith('.pdf')) return 'PDF';
  return name.endsWith('.step') || name.endsWith('.stp') ? 'STEP' : null;
}

/**
 * 첨부의 연결과 해제. 첨부 영역은 다른 품목을 열면 사라져 늦은 답을 모르므로, 계속 떠 있는 품목 상세에서 부른다.
 * 떠난 뒤 저장됐으면 [onLateScopeChange]로 지금 화면의 버전을 새로 읽게 한다.
 */
export function usePartAttachmentWrites({
  scopeId,
  partId,
  revisionId,
  watchSaved,
  onLateScopeChange,
}: {
  scopeId: string;
  partId: string;
  revisionId: string;
  /** 저장된 버전을 상세가 기억하게 한다. */
  watchSaved: <R>(answer: Promise<R>) => Promise<R>;
  onLateScopeChange: () => void;
}) {
  const unlink = useScopedMutation<string, PdmWriteResponse<PdmDeletedResult>>({
    scopeId,
    targetId: `part-attachment-unlink:${partId}:${revisionId}`,
    send: (attachmentId, version, ctx) =>
      watchSaved(pdmApi.unlinkPartAttachment(scopeId, partId, revisionId, attachmentId, version, ctx)),
    onLateScopeChange,
  });
  const link = useScopedMutation<PartAttachmentLink, PdmWriteResponse<PartAttachment>>({
    scopeId,
    targetId: `part-attachment-link:${partId}:${revisionId}`,
    send: (payload, version, ctx) =>
      watchSaved(pdmApi.linkPartAttachment(scopeId, partId, revisionId, payload, version, ctx)),
    onLateScopeChange,
  });
  return { unlink, link };
}

interface Props {
  scopeId: string;
  partId: string;
  revisionId: string;
  /** 품목 화면이 알고 있는 scopeVersion. 첨부 목록이 뒤처지면 다시 조회한다. */
  parentVersion: number;
  /** 품목 초안 소유자가 최신 작성 중 개정을 보고 있는지. */
  writable: boolean;
  /** 저장하지 않은 초안이나 진행 중인 쓰기가 있어 첨부 변경을 잠시 막는 이유. */
  blockedReason: string | null;
  writes: ReturnType<typeof usePartAttachmentWrites>;
  /** 범위 버전이 바뀌었을 수 있으므로 품목 상세와 목록을 다시 조회한다. */
  onChanged: () => Promise<void>;
}

interface Preview {
  url: string;
  attachment: PartAttachment;
}

/** 응답이 그 형식일 때만 화면에서 쓴다. Blob 형식을 고정해 다른 문서로 해석되지 않게 한다. */
function asTyped(download: DocumentDownload, type: string): Blob | null {
  return download.contentType?.split(';')[0].trim().toLowerCase() === type
    ? download.blob.slice(0, download.blob.size, type)
    : null;
}

/** 역조회처럼 사용자가 열 때만 불러온다. 사용자가 바뀌면 다시 닫히고, 개정이 바뀌면 화면 상태를 버린다. */
export const PartAttachmentsSection: React.FC<Props> = (props) => {
  const { sessionEpoch, currentLogin } = useSession();
  const identity = `${sessionEpoch}:${currentLogin}`;
  const [openedBy, setOpenedBy] = useState<string | null>(null);

  if (openedBy === identity) {
    return <Attachments key={`${props.partId}:${props.revisionId}:${identity}`} {...props} />;
  }
  return (
    <section className="flex flex-wrap items-center justify-between gap-2" aria-label="PDF·STEP 첨부">
      <div>
        <h3 className="text-sm font-semibold text-carbon-ink">PDF·STEP 첨부</h3>
        <p className="text-[11px] text-carbon-ink-muted">이 개정에 고정한 문서 Vault의 PDF와 STEP 파일을 확인합니다.</p>
      </div>
      <Button variant="tertiary" size="sm" data-testid="pdm-part-attachments-open" onClick={() => setOpenedBy(identity)}>
        첨부 보기
      </Button>
    </section>
  );
};

const Attachments: React.FC<Props> = ({
  scopeId,
  partId,
  revisionId,
  parentVersion,
  writable,
  blockedReason,
  writes: { unlink, link },
  onChanged,
}) => {
  const { userDisplayName } = useSession();
  const sectionRef = useRef<HTMLElement | null>(null);
  /** 저장된 해제나 연결과 그때의 버전. 그 버전 이상의 목록을 읽기 전까지 화면의 목록은 저장 전의 것이다. */
  const [saved, setSaved] = useState<{ removedId: string | null; version: number; readFailed: boolean } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // 닫기·교체·화면 전환(사용자 전환 포함) 때 Blob URL을 해제한다.
  useEffect(() => {
    if (!preview) return undefined;
    return () => URL.revokeObjectURL(preview.url);
  }, [preview]);

  const query = useScopedQuery<PdmItemsResponse<PartAttachment>>({
    scopeId,
    targetId: `part-attachments:${partId}:${revisionId}`,
    load: (ctx) => pdmApi.listPartAttachments(scopeId, partId, revisionId, ctx),
  });
  useEcnReadAccess(query.error);
  const listVersion = query.data?.scopeVersion;
  const reload = query.reload;
  useEffect(() => {
    if (listVersion !== undefined && listVersion < parentVersion) void reload();
  }, [parentVersion, listVersion, reload]);

  const content = useScopedMutation<{ attachmentId: string; format: AttachmentFormat; disposition: 'inline' | 'attachment' }, DocumentDownload>({
    scopeId,
    targetId: `part-attachment-content:${partId}:${revisionId}`,
    send: (input, _version, ctx) =>
      pdmApi.getPartAttachmentContent(
        scopeId,
        partId,
        revisionId,
        input.attachmentId,
        input.disposition,
        CONTENT_TYPES[input.format],
        ctx,
      ),
  });

  const unconfirmed = saved !== null && (listVersion ?? 0) < saved.version ? saved : null;
  if (unconfirmed && !unconfirmed.readFailed && query.status === 'error') setSaved({ ...unconfirmed, readFailed: true });
  const attachments = (query.data?.items ?? []).filter((item) => item.id !== unconfirmed?.removedId);

  const afterWrite = async () => {
    await query.reload();
    await onChanged();
  };

  const remove = async (attachmentId: string, button: HTMLElement) => {
    setMessage(null);
    if (listVersion === undefined) return;
    const pressed = document.activeElement === button;
    const outcome = await unlink.run(attachmentId, listVersion);
    if (outcome.kind === 'applied') {
      setSaved({ removedId: attachmentId, version: outcome.result.scopeVersion, readFailed: false });
      // 누른 단추는 첨부와 함께 사라진다. 그사이 사용자가 옮긴 초점은 건드리지 않는다.
      const active = document.activeElement;
      if (pressed && (!active || active === document.body || active === button)) sectionRef.current?.focus();
    }
    // 실패해도 최신 상태만 다시 읽는다. 거절된 해제는 다시 보내지 않는다.
    if (outcome.kind === 'applied' || outcome.kind === 'failed') await afterWrite();
  };

  const open = async (attachment: PartAttachment, disposition: 'inline' | 'attachment') => {
    setMessage(null);
    content.clearError();
    const format = attachmentFormat(attachment.file.fileName) ?? 'PDF';
    const outcome = await content.run({ attachmentId: attachment.id, format, disposition }, 0);
    if (outcome.kind !== 'applied') return;
    const blob = asTyped(outcome.result, CONTENT_TYPES[format]);
    if (!blob) {
      setMessage(format === 'PDF' ? 'PDF가 아닌 응답이라 열지 않았습니다.' : 'STEP 파일이 아닌 응답이라 내려받지 않았습니다.');
      return;
    }
    if (disposition === 'inline') {
      setPreview({ url: URL.createObjectURL(blob), attachment });
    } else {
      triggerBrowserDownload(blob, outcome.result.fileName ?? attachment.file.fileName);
    }
  };

  const actionError = unlink.error ?? content.error;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className="space-y-2 focus-visible:outline-2 focus-visible:outline-carbon-focus"
      aria-label="PDF·STEP 첨부"
      data-testid="pdm-part-attachments"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-carbon-ink">PDF·STEP 첨부</h3>
          <p className="text-[11px] text-carbon-ink-muted">
            문서 Vault의 고정 개정을 연결합니다. 문서가 새로 개정돼도 연결한 파일은 바뀌지 않으며, 발행 여부는 표시만 합니다.
          </p>
        </div>
        <Button variant="tertiary" size="sm" data-testid="pdm-part-attachments-refresh" onClick={() => void query.reload()}>
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          첨부 새로고침
        </Button>
      </div>

      {unconfirmed?.readFailed ? (
        <SavedUnread
          kind={unconfirmed.removedId === null ? 'linked' : 'removed'}
          busy={query.status === 'refreshing'}
          onRetry={() => void query.reload()}
          onFocusLost={() => sectionRef.current?.focus()}
        />
      ) : (
        <PdmReadError query={query} />
      )}
      <ErrorBanner
        error={toDisplayError(actionError)}
        onReload={() => {
          unlink.clearError();
          content.clearError();
          void afterWrite();
        }}
        onDismiss={() => {
          unlink.clearError();
          content.clearError();
        }}
      />
      {message && (
        <p role="alert" className="text-xs text-carbon-error">
          {message}
        </p>
      )}

      {query.status === 'loading' ? (
        <LoadingState label="첨부를 불러오는 중입니다..." />
      ) : !query.data || (unconfirmed && attachments.length === 0) ? null : attachments.length === 0 ? (
        <EmptyState title="첨부한 PDF가 없습니다." description="문서 Vault의 PDF와 STEP 파일을 연결할 수 있습니다." />
      ) : (
        <ul className="divide-y divide-carbon-hairline border border-carbon-hairline" data-testid="pdm-part-attachment-list">
          {attachments.map((attachment) => {
            const rev = attachment.documentRevision;
            const released = rev.state === 'RELEASED';
            const format = attachmentFormat(attachment.file.fileName) ?? 'PDF';
            return (
              <li key={attachment.id} className="p-2.5 space-y-1.5" data-testid={`pdm-part-attachment-${attachment.id}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-mono-num text-xs font-semibold break-all">
                      {attachment.documentNumber} {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                    </span>
                    <StatusBadge
                      tone={lifecycleTone(rev.state)}
                      label={released ? `${format} 발행본` : `${format} 미발행 (${LIFECYCLE_LABELS[rev.state]})`}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {format === 'PDF' && (
                      <Button
                        variant="tertiary"
                        size="sm"
                        data-testid={`pdm-part-attachment-preview-${attachment.id}`}
                        disabled={content.pending}
                        onClick={() => void open(attachment, 'inline')}
                      >
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        미리보기
                      </Button>
                    )}
                    <Button
                      variant="tertiary"
                      size="sm"
                      data-testid={`pdm-part-attachment-download-${attachment.id}`}
                      disabled={content.pending}
                      onClick={() => void open(attachment, 'attachment')}
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      다운로드
                    </Button>
                    {writable && (
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid={`pdm-part-attachment-unlink-${attachment.id}`}
                        disabled={!!blockedReason || unlink.pending || query.status !== 'ready'}
                        disabledReason={blockedReason ?? undefined}
                        onClick={(event) => void remove(attachment.id, event.currentTarget)}
                      >
                        <Unlink className="w-3.5 h-3.5" aria-hidden="true" />
                        연결 해제
                      </Button>
                    )}
                  </div>
                </div>
                <p className="text-xs text-carbon-ink break-all">
                  {attachment.documentTitle} · {attachment.file.fileName} · {formatFileSize(attachment.file.sizeBytes)}
                </p>
                <p className="font-mono-num text-[11px] text-carbon-ink-muted break-all">SHA-256 {attachment.file.sha256}</p>
                <p className="text-[11px] text-carbon-ink-muted">
                  연결 {userDisplayName(attachment.linkedBy)} · {formatUtcDateTime(attachment.linkedAt)}
                </p>
              </li>
            );
          })}
        </ul>
      )}

      {writable && listVersion !== undefined && (
        <LinkForm
          scopeId={scopeId}
          version={listVersion}
          attached={attachments}
          blockedReason={blockedReason}
          link={link}
          disabled={query.status !== 'ready'}
          onLinked={(version) => setSaved({ removedId: null, version, readFailed: false })}
          onSettled={afterWrite}
        />
      )}

      <Modal
        open={preview !== null}
        title="PDF 미리보기"
        subtitle={preview ? `${preview.attachment.documentNumber} · ${preview.attachment.file.fileName}` : undefined}
        onClose={() => setPreview(null)}
        maxWidthClass="max-w-5xl"
        testId="pdm-part-attachment-preview-modal"
      >
        {preview && (
          <iframe
            src={preview.url}
            title={`${preview.attachment.file.fileName} 미리보기`}
            data-testid="pdm-part-attachment-preview-frame"
            referrerPolicy="no-referrer"
            tabIndex={0}
            className="w-full h-[70vh] border border-carbon-hairline"
          />
        )}
      </Modal>
    </section>
  );
};

/** 해제나 연결은 저장됐지만 목록을 읽지 못했다는 알림. 다시 읽는 동안에도 단추를 남겨 초점을 지킨다. */
const SavedUnread: React.FC<{
  kind: 'removed' | 'linked';
  busy: boolean;
  onRetry: () => void;
  /** 초점이 안에 있는 채로 알림이 사라질 때 불린다. */
  onFocusLost: () => void;
}> = ({ kind, busy, onRetry, onFocusLost }) => {
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const lostRef = useRef(onFocusLost);
  lostRef.current = onFocusLost;
  useLayoutEffect(() => {
    const notice = noticeRef.current;
    return () => {
      if (notice?.contains(document.activeElement)) lostRef.current();
    };
  }, []);
  return (
    <div
      ref={noticeRef}
      role="alert"
      data-testid={`pdm-part-attachment-${kind}-unread`}
      className="flex flex-wrap items-center justify-between gap-2 border border-carbon-hairline-strong border-l-4 border-l-carbon-error bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink"
    >
      <p>{kind === 'linked' ? '문서를 연결했지만' : '첨부 연결을 해제했지만'} 최신 첨부 목록을 불러오지 못했습니다.</p>
      <Button
        variant="tertiary"
        size="sm"
        data-testid={`pdm-part-attachment-${kind}-retry`}
        aria-disabled={busy || undefined}
        className={busy ? 'opacity-60 cursor-not-allowed' : ''}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.repeat) e.preventDefault();
        }}
        onClick={() => {
          if (!busy) onRetry();
        }}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        첨부 다시 불러오기
      </Button>
    </div>
  );
};

/** 문서와 PDF나 STEP 파일이 있는 개정을 골라 연결한다. 형식 검사는 서버가 최종 판단한다. */
const LinkForm: React.FC<{
  scopeId: string;
  version: number;
  attached: PartAttachment[];
  blockedReason: string | null;
  link: Props['writes']['link'];
  disabled: boolean;
  /** 연결이 저장된 범위 버전을 알린다. */
  onLinked: (version: number) => void;
  onSettled: () => Promise<void>;
}> = ({ scopeId, version, attached, blockedReason, link, disabled, onLinked, onSettled }) => {
  const [documentId, setDocumentId] = useState('');
  const [documentRevisionId, setDocumentRevisionId] = useState('');

  const documentsQuery = useScopedQuery<PdmItemsResponse<PdmDocument>>({
    scopeId,
    targetId: 'part-attachment-documents',
    load: (ctx) => pdmApi.listDocuments(scopeId, '', ctx),
  });
  const versionsQuery = useScopedQuery<PdmItemsResponse<DocumentVersion>>({
    scopeId,
    targetId: `part-attachment-versions:${documentId}`,
    enabled: documentId !== '',
    load: (ctx) => pdmApi.listDocumentVersions(scopeId, documentId, ctx),
  });

  // 첨부 목록이 더 새 버전을 알게 되면 그사이의 체크인을 고를 수 있도록 문서와 개정도 다시 읽는다.
  const documentsVersion = documentsQuery.data?.scopeVersion;
  const reloadDocuments = documentsQuery.reload;
  const reloadVersions = versionsQuery.reload;
  useEffect(() => {
    if (documentsVersion === undefined || documentsVersion >= version) return;
    void reloadDocuments();
    void reloadVersions();
  }, [version, documentsVersion, reloadDocuments, reloadVersions]);

  const attachedIds = new Set(attached.map((item) => item.documentId));
  // 고른 문서가 그사이 첨부돼 후보에서 빠지면 선택도 비운다. 남겨 두면 화면은 비어 보이는데 버튼이 켜진다.
  if (attachedIds.has(documentId)) {
    setDocumentId('');
    setDocumentRevisionId('');
  }
  const candidates = (documentsQuery.data?.items ?? []).filter((doc) => !attachedIds.has(doc.id));
  const versions = (versionsQuery.data?.items ?? []).filter((item) => item.file && attachmentFormat(item.file.fileName));
  const selected = versions.find((item) => item.revision.revisionId === documentRevisionId) ?? null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected || attachedIds.has(documentId)) return;
    const outcome = await link.run({ documentId, documentRevisionId }, version);
    if (outcome.kind === 'applied') {
      onLinked(outcome.result.scopeVersion);
      setDocumentId('');
      setDocumentRevisionId('');
    }
    if (outcome.kind === 'applied' || outcome.kind === 'failed') await onSettled();
  };

  return (
    <form
      className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2"
      onSubmit={(event) => void submit(event)}
      data-testid="pdm-part-attachment-link-form"
    >
      <p className="text-xs font-semibold text-carbon-ink">Vault 문서 PDF·STEP 연결</p>
      <ErrorBanner
        error={toDisplayError(link.error)}
        onReload={() => {
          link.clearError();
          void onSettled();
        }}
        onDismiss={link.clearError}
      />
      <PdmReadError query={documentsQuery} />
      <PdmReadError query={versionsQuery} />
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="pdm-part-attachment-document" className="block text-xs text-carbon-ink-muted mb-1">
            문서
          </label>
          <select
            id="pdm-part-attachment-document"
            data-testid="pdm-part-attachment-document"
            value={documentId}
            onChange={(event) => {
              setDocumentId(event.target.value);
              setDocumentRevisionId('');
              link.clearError();
            }}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">{documentsQuery.error && !documentsQuery.data ? '문서를 불러오지 못함' : '문서 선택'}</option>
            {candidates.map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.number} — {doc.title}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-[200px] flex-1">
          <label htmlFor="pdm-part-attachment-revision" className="block text-xs text-carbon-ink-muted mb-1">
            PDF·STEP 개정
          </label>
          <select
            id="pdm-part-attachment-revision"
            data-testid="pdm-part-attachment-revision"
            value={documentRevisionId}
            disabled={documentId === ''}
            onChange={(event) => {
              setDocumentRevisionId(event.target.value);
              link.clearError();
            }}
            className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">{versionsQuery.error && !versionsQuery.data ? '개정을 불러오지 못함' : '개정 선택'}</option>
            {versions.map((item) => (
              <option key={item.revision.revisionId} value={item.revision.revisionId}>
                {formatPdmRevisionLabel(item.revision.revisionLabel, item.revision.iteration)} · {item.file?.fileName} ·{' '}
                {LIFECYCLE_LABELS[item.revision.state]}
              </option>
            ))}
          </select>
        </div>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          data-testid="pdm-part-attachment-link-btn"
          disabled={!selected || !!blockedReason || link.pending || disabled}
          disabledReason={blockedReason ?? undefined}
        >
          <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
          {link.pending ? '연결 중...' : '문서 연결'}
        </Button>
      </div>
      {documentId !== '' && versionsQuery.status === 'ready' && versions.length === 0 && (
        <p className="text-[11px] text-carbon-ink-muted">이 문서에는 PDF나 STEP 파일이 있는 개정이 없습니다.</p>
      )}
      {blockedReason && <p className="text-[11px] text-carbon-ink-muted">{blockedReason}</p>}
    </form>
  );
};
