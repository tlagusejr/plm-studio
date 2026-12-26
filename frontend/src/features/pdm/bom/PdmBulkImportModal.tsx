import React, { useEffect, useRef, useState } from 'react';
import { Download, FileUp } from 'lucide-react';
import type { EbomImportState } from './BomContainer';
import { XLSX_TYPE } from '../../../api/pdm';
import {
  PDM_IMPORT_MAX_BYTES,
  pdmImportApi,
  type PdmImportField,
  type PdmImportPreview,
  type PdmImportResult,
  type PdmImportRow,
  type PdmImportSummary,
  type PdmImportValues,
} from '../../../api/pdmImport';
import type { DocumentDownload, PdmScope } from '../../../api/types';
import { Button, ErrorBanner, Modal, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation } from '../../../hooks';
import { asApiError, formatFileSize, toDisplayError, triggerBrowserDownload } from '../common/pdmHelpers';

const FIELD_LABELS: Record<Exclude<PdmImportField, 'number' | 'parentNumber' | 'childNumber'>, string> = {
  name: '이름',
  description: '설명',
  quantity: '수량',
  unit: '단위',
  note: '비고',
};

/** 표 안에서만 세로로 움직인다. 행이 많아도 확인 선택과 반영 버튼이 가까이 남는다. */
const TABLE_CLASS = 'max-h-72 overflow-y-auto border border-[#e0e0e0]';
const HEAD_CLASS = 'sticky top-0 z-10 bg-[#e0e0e0] text-left text-[#161616]';

interface Selection {
  file: File | null;
  /** 고를 때마다 오른다. 요청의 대상 키에 넣어 이전 파일의 늦은 응답을 버린다. */
  sequence: number;
}

/**
 * 품목·EBOM 엑셀 일괄 등록. 양식 받기 → 파일 선택 → 미리보기 → 반영 순으로 진행한다.
 *
 * 반영은 미리보기의 버전을 그대로 보낸다. 실패하면 파일만 남기고 다시 미리보게 하며 스스로 다시 보내지 않는다.
 */
export const PdmBulkImportModal: React.FC<{
  editor: EbomImportState | null;
  onImported: (roots: Set<string>, version: number) => void;
  open: boolean;
  onClose: () => void;
  scope: PdmScope;
  /** 서버의 자료가 화면보다 앞설 수 있을 때 불린다. 저장한 직후에는 그사이 화면을 떠났어도 불린다. */
  onServerAhead: () => void;
  /** 이 창이 반영의 결과를 받은 뒤 불린다. */
  onSettled: () => void;
}> = ({ editor, onImported, open, onClose, scope, onServerAhead, onSettled }) => {
  const { sessionEpoch } = useSession();
  const [selection, setSelection] = useState<Selection>({ file: null, sequence: 0 });
  const [fileError, setFileError] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PdmImportPreview | null>(null);
  const [blockedRoot, setBlockedRoot] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<PdmImportResult | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const outcomeRef = useRef<HTMLDivElement | null>(null);

  const { file, sequence } = selection;
  const templateDownload = useScopedMutation<void, DocumentDownload>({
    scopeId: scope.id,
    targetId: 'pdm-import-template',
    send: (_input, _version, ctx) => pdmImportApi.template(scope.id, ctx),
  });
  const previewRequest = useScopedMutation<File, PdmImportPreview>({
    scopeId: scope.id,
    targetId: `pdm-import-preview:${sequence}`,
    send: (input, _version, ctx) => pdmImportApi.preview(scope.id, input, ctx),
  });
  const commitRequest = useScopedMutation<{ file: File; previewSha256: string; confirmUpdates: boolean }, PdmImportResult>({
    scopeId: scope.id,
    targetId: `pdm-import-commit:${sequence}`,
    send: async (input, version, ctx) => {
      const saved = await pdmImportApi.commit(scope.id, input, version, ctx);
      onServerAhead();
      return saved;
    },
  });
  const busy = previewRequest.pending || commitRequest.pending;

  const select = (next: File | null) => {
    const problem = !next
      ? null
      : !next.name.toLowerCase().endsWith('.xlsx')
        ? '.xlsx 파일만 올릴 수 있습니다.'
        : next.size > PDM_IMPORT_MAX_BYTES
          ? `파일은 ${formatFileSize(PDM_IMPORT_MAX_BYTES)}까지 올릴 수 있습니다.`
          : null;
    setSelection((prev) => ({ file: problem ? null : next, sequence: prev.sequence + 1 }));
    setFileError(problem);
    setBlockedRoot(null);
    setPreview(null);
    setConfirmed(false);
    setResult(null);
  };

  useEffect(() => {
    if (open) return;
    select(blockedRoot ? file : null);
    setTemplateError(null);
    templateDownload.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionEpoch]);

  // 결과가 나오면 누른 버튼이 사라지거나 잠긴다. 초점을 결과로 옮겨 키보드와 화면 낭독기가 이어지게 한다.
  const outcomeKey = result ? 'result' : commitRequest.error || previewRequest.error ? 'error' : preview ? 'preview' : null;
  useEffect(() => {
    const active = document.activeElement;
    if (open && outcomeKey && (active === document.body || active?.matches(':disabled'))) outcomeRef.current?.focus();
  }, [open, outcomeKey, preview]);

  const downloadTemplate = async () => {
    setTemplateError(null);
    const outcome = await templateDownload.run(undefined, 0);
    if (outcome.kind !== 'applied') return;
    const { blob, contentType, fileName } = outcome.result;
    if (contentType?.split(';')[0].trim().toLowerCase() !== XLSX_TYPE) {
      setTemplateError('XLSX가 아닌 응답이라 저장하지 않았습니다.');
      return;
    }
    triggerBrowserDownload(blob, fileName ?? 'pdm-import-template.xlsx');
  };

  const runPreview = async () => {
    if (!file || busy) return;
    commitRequest.clearError();
    setBlockedRoot(null);
    setPreview(null);
    setConfirmed(false);
    const outcome = await previewRequest.run(file, 0);
    if (outcome.kind === 'applied') setPreview(outcome.result);
  };

  const updates = preview?.rows.filter((row) => row.kind === 'UPDATE') ?? [];
  const additions = preview?.rows.filter((row) => row.kind === 'NEW') ?? [];
  const nothingToSave = !!preview?.valid && updates.length + additions.length === 0;
  const changedRoots = new Set<string>();
  for (const row of preview?.rows ?? []) {
    if (row.sheet === 'BOM' && row.kind !== 'UNCHANGED' && row.after.parentNumber) {
      changedRoots.add(row.after.parentNumber);
    }
  }
  const conflicts = (current: EbomImportState | null) =>
    current && (current.editing || current.refreshing) && changedRoots.has(current.root);
  const latestEditor = useRef(editor);
  React.useLayoutEffect(() => { latestEditor.current = editor; }, [editor]);
  const blocked = !result && !commitRequest.pending && conflicts(editor);
  // 저장이나 재조회가 끝나도 이전 미리보기의 확인을 되살리지 않는다.
  useEffect(() => {
    if (blocked && editor) {
      setBlockedRoot(editor.root);
      setConfirmed(false);
    }
  }, [blocked, editor]);
  const canCommit =
    !blocked && !blockedRoot && !!file && !!preview?.valid && !nothingToSave && (updates.length === 0 || confirmed) && !busy;

  const runCommit = async () => {
    if (!file || !preview || !canCommit || conflicts(latestEditor.current)) return;
    const outcome = await commitRequest.run(
      { file, previewSha256: preview.fileSha256, confirmUpdates: updates.length > 0 && confirmed },
      preview.scopeVersion,
    );
    if (outcome.kind === 'applied') {
      onImported(changedRoots, outcome.result.scopeVersion);
      setResult(outcome.result);
      onSettled();
    } else if (outcome.kind === 'failed') {
      // 서버의 상태를 알 수 없으므로 본 미리보기로는 다시 보내지 않는다.
      setBlockedRoot(null);
      setPreview(null);
      setConfirmed(false);
      onServerAhead();
      onSettled();
    }
  };

  const commitError = asApiError(commitRequest.error);
  const connectionLost = [commitRequest.error, previewRequest.error].some((error) => asApiError(error)?.status === 0);

  return (
    <Modal
      open={open}
      title="엑셀 일괄 등록"
      subtitle={`${scope.code} — ${scope.name}`}
      onClose={() => {
        // 저장 중에 닫으면 결과를 볼 곳이 없다.
        if (!commitRequest.pending) onClose();
      }}
      maxWidthClass="max-w-4xl"
      testId="pdm-import-modal"
    >
      <ul className="list-disc pl-5 text-xs text-[#525252] space-y-1">
        <li>
          <strong className="text-[#161616]">파일에 없는 항목은 바뀌지 않습니다.</strong> 품목과 EBOM만 등록·변경하며 삭제하지 않습니다.
        </li>
        <li>두 시트의 데이터는 합계 2,000행까지입니다. 오류가 하나라도 있으면 아무것도 저장하지 않습니다.</li>
      </ul>

      {!result && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="tertiary"
              size="sm"
              data-testid="pdm-import-template-btn"
              disabled={templateDownload.pending}
              onClick={() => void downloadTemplate()}
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              양식 받기
            </Button>
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx"
              hidden
              data-testid="pdm-import-file-input"
              aria-label="일괄 등록 엑셀 파일"
              onChange={(e) => {
                const next = e.target.files?.[0];
                // 같은 이름으로 고쳐 저장한 파일도 다시 고를 수 있게 비운다.
                e.target.value = '';
                if (next) select(next);
              }}
            />
            <Button
              variant="tertiary"
              size="sm"
              data-testid="pdm-import-file-btn"
              disabled={commitRequest.pending}
              onClick={() => inputRef.current?.click()}
            >
              <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
              {file ? '다른 파일 선택' : '파일 선택'}
            </Button>
            <Button
              variant={preview ? 'tertiary' : 'primary'}
              size="sm"
              data-testid="pdm-import-preview-btn"
              disabled={!file || busy}
              disabledReason={file ? undefined : '파일을 먼저 선택하세요.'}
              onClick={() => void runPreview()}
            >
              {previewRequest.pending ? '확인하는 중...' : preview || commitError ? '다시 미리보기' : '미리보기'}
            </Button>
          </div>
          <p className="text-xs text-[#161616] [overflow-wrap:anywhere]" data-testid="pdm-import-file-name" aria-live="polite">
            {file ? `선택한 파일: ${file.name} (${formatFileSize(file.size)})` : '선택한 파일이 없습니다.'}
          </p>
          {(fileError ?? templateError) && (
            <p role="alert" className="text-xs text-[#da1e28]">
              {fileError ?? templateError}
            </p>
          )}
          <ErrorBanner error={toDisplayError(templateDownload.error)} onDismiss={templateDownload.clearError} />
        </div>
      )}

      <div ref={outcomeRef} tabIndex={-1} className="space-y-4 focus:outline-none" data-testid="pdm-import-outcome">
        <ErrorBanner error={toDisplayError(previewRequest.error)} />
        {commitError?.isStaleVersion ? (
          <div
            role="alert"
            data-testid="pdm-import-stale"
            className="border border-[#161616] border-l-4 border-l-[#da1e28] bg-[#f4f4f4] p-3 text-xs text-[#161616] space-y-1"
          >
            <p className="font-semibold text-[#da1e28]">반영하지 않았습니다. 미리보기 뒤에 이 범위가 바뀌었습니다.</p>
            <p>고른 파일은 그대로 있습니다. 다시 미리보기해서 최신 값과 비교한 뒤 반영하세요.</p>
          </div>
        ) : (
          commitError && (
            <>
              <ErrorBanner error={commitError} />
              <p className="text-xs text-[#161616]" data-testid="pdm-import-retry-note">
                {commitError.status === 0 || commitError.status >= 500
                  ? '저장됐는지 확인하지 못했습니다. 다시 미리보기하면 이미 저장된 행은 변경 없음으로 나옵니다.'
                  : '저장하지 않았습니다. 고른 파일은 그대로 있으니 다시 미리보기하세요.'}
              </p>
            </>
          )
        )}
        {connectionLost && (
          <p className="text-xs text-[#525252]">파일을 고른 뒤 엑셀에서 고쳐 저장했다면 파일을 다시 선택하세요.</p>
        )}

        {result ? (
          <div role="status" className="border border-[#198038] border-l-4 p-3 space-y-2" data-testid="pdm-import-result">
            <p className="text-sm font-semibold text-[#198038]">반영했습니다.</p>
            <SummaryTable summary={result.summary} />
          </div>
        ) : (
          preview && (
            <PreviewDetails preview={preview} additions={additions} updates={updates} nothingToSave={nothingToSave} />
          )
        )}
      </div>

      {!result && blockedRoot && (
        <p role="alert" data-testid="pdm-import-draft" className="border-l-4 border-[#f1c21b] bg-[#fff8e1] p-3 text-sm [overflow-wrap:anywhere]">
          {blockedRoot} BOM의 편집 내용과 겹쳐 반영할 수 없습니다. 창을 닫고 초안을 저장하거나 직접 버리세요.
          저장·조회가 끝나면 이 창을 다시 열고 미리보기하세요. 선택한 파일은 유지됩니다.
        </p>
      )}
      {!result && preview?.valid && updates.length > 0 && (
        <label className="flex items-start gap-2 text-sm text-[#161616]">
          <input
            type="checkbox"
            className="mt-1"
            data-testid="pdm-import-confirm"
            checked={confirmed}
            disabled={busy || !!blockedRoot}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          기존 자료 {updates.length.toLocaleString('ko-KR')}건 변경을 확인했습니다
        </label>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {commitRequest.pending && (
          <p role="status" className="text-xs text-[#525252]">
            반영하는 중에는 창을 닫을 수 없습니다.
          </p>
        )}
        <Button variant="tertiary" size="md" data-testid="pdm-import-close-btn" disabled={commitRequest.pending} onClick={onClose}>
          {result || blockedRoot ? '닫기' : '취소'}
        </Button>
        {!result && (
          <Button variant="primary" size="md" data-testid="pdm-import-commit-btn" disabled={!canCommit} onClick={() => void runCommit()}>
            {commitRequest.pending ? '반영하는 중...' : '반영'}
          </Button>
        )}
      </div>
    </Modal>
  );
};

const PreviewDetails: React.FC<{
  preview: PdmImportPreview;
  additions: PdmImportRow[];
  updates: PdmImportRow[];
  nothingToSave: boolean;
}> = ({ preview, additions, updates, nothingToSave }) => (
  <div className="space-y-4" data-testid="pdm-import-preview">
    {preview.errors.length > 0 && (
      <section className="space-y-2" aria-label="오류">
        <p role="alert" className="text-sm font-semibold text-[#da1e28]">
          오류 {preview.errors.length.toLocaleString('ko-KR')}건 — 엑셀에서 고친 뒤 파일을 다시 선택하세요.
        </p>
        <TableScroll label="행별 오류" className={TABLE_CLASS} data-testid="pdm-import-errors">
          <table className="w-full text-xs">
            <thead className={HEAD_CLASS}>
              <tr>
                <th scope="col" className="p-2 whitespace-nowrap">위치</th>
                <th scope="col" className="p-2 whitespace-nowrap">열</th>
                <th scope="col" className="p-2">내용</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e0e0e0]">
              {preview.errors.map((error, index) => (
                <tr key={index}>
                  <td className="p-2 whitespace-nowrap align-top">{`${error.sheet} ${error.row}행`}</td>
                  <td className="p-2 whitespace-nowrap align-top">{error.column ?? '-'}</td>
                  <td className="p-2 align-top min-w-[10rem]">{error.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </section>
    )}

    <SummaryTable summary={preview.summary} />
    {preview.errors.length > 0 && <p className="text-xs text-[#525252]">오류가 있는 행은 위 건수와 아래 표에서 뺐습니다.</p>}
    {nothingToSave && (
      <p role="status" className="text-sm text-[#161616]" data-testid="pdm-import-nothing">
        새로 등록하거나 바꿀 내용이 없습니다.
      </p>
    )}

    {updates.length > 0 && (
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-[#161616]">변경 {updates.length.toLocaleString('ko-KR')}건</h3>
        <TableScroll label="변경되는 기존 자료" className={TABLE_CLASS} data-testid="pdm-import-updates">
          <table className="w-full text-xs max-sm:block">
            <thead className={`${HEAD_CLASS} max-sm:sr-only`}>
              <tr>
                <th scope="col" className="p-2 whitespace-nowrap">위치</th>
                <th scope="col" className="p-2">대상</th>
                <th scope="col" className="p-2">변경 전</th>
                <th scope="col" className="p-2">변경 후</th>
              </tr>
            </thead>
            <tbody className="max-sm:block divide-y divide-[#e0e0e0]">
              {updates.map((row) => (
                <tr className="max-sm:grid max-sm:grid-cols-2" key={`${row.sheet}:${row.row}`}>
                  <RowPosition row={row} />
                  <td className="p-2 align-top sm:min-w-[9rem] [overflow-wrap:anywhere] max-sm:before:block max-sm:before:font-normal max-sm:before:text-[#525252] max-sm:before:content-[attr(data-label)]" data-label="변경 전">
                    <Values values={row.before ?? {}} />
                  </td>
                  <td className="p-2 align-top sm:min-w-[9rem] [overflow-wrap:anywhere] font-semibold max-sm:before:block max-sm:before:font-normal max-sm:before:text-[#525252] max-sm:before:content-[attr(data-label)]" data-label="변경 후">
                    <Values values={row.after} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </section>
    )}

    {additions.length > 0 && (
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-[#161616]">신규 {additions.length.toLocaleString('ko-KR')}건</h3>
        <TableScroll label="새로 등록하는 자료" className={TABLE_CLASS} data-testid="pdm-import-additions">
          <table className="w-full text-xs">
            <thead className={HEAD_CLASS}>
              <tr>
                <th scope="col" className="p-2 whitespace-nowrap">위치</th>
                <th scope="col" className="p-2">대상</th>
                <th scope="col" className="p-2">내용</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e0e0e0]">
              {additions.map((row) => (
                <tr key={`${row.sheet}:${row.row}`}>
                  <RowPosition row={row} />
                  <td className="p-2 align-top min-w-[12rem] [overflow-wrap:anywhere]"><Values values={row.after} skipEmpty />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </section>
    )}
  </div>
);

const RowPosition: React.FC<{ row: PdmImportRow }> = ({ row }) => (
  <>
    <td className="p-2 whitespace-nowrap align-top">{`${row.sheet} ${row.row}행`}</td>
    <td className="p-2 align-top font-mono-num sm:min-w-[8rem] [overflow-wrap:anywhere]">
      {row.after.number ?? `${row.after.parentNumber} → ${row.after.childNumber}`}
    </td>
  </>
);

const Values: React.FC<{ values: PdmImportValues; skipEmpty?: boolean }> = ({ values, skipEmpty = false }) => (
  <>
    {(Object.keys(FIELD_LABELS) as (keyof typeof FIELD_LABELS)[])
      .filter((field) => field in values && !(skipEmpty && !values[field]))
      .map((field) => (
        <span key={field} className="block">
          <span className="text-[#525252] font-normal">{FIELD_LABELS[field]}</span> {values[field] || '(없음)'}
        </span>
      ))}
  </>
);

const SummaryTable: React.FC<{ summary: PdmImportSummary }> = ({ summary }) => (
  <table className="w-full max-w-md text-xs border border-[#e0e0e0]" data-testid="pdm-import-summary">
    <caption className="sr-only">종류별 건수</caption>
    <thead className="bg-[#f4f4f4] text-[#161616]">
      <tr>
        <th scope="col" className="p-2 text-left">구분</th>
        <th scope="col" className="p-2 text-right">신규</th>
        <th scope="col" className="p-2 text-right">변경</th>
        <th scope="col" className="p-2 text-right">변경 없음</th>
      </tr>
    </thead>
    <tbody className="divide-y divide-[#e0e0e0]">
      {(
        [
          ['품목', summary.parts],
          ['BOM', summary.boms],
          ['BOM 라인', summary.lines],
        ] as const
      ).map(([label, counts]) => (
        <tr key={label}>
          <th scope="row" className="p-2 text-left font-normal">{label}</th>
          {[counts.created, counts.updated, counts.unchanged].map((count, index) => (
            <td key={index} className="p-2 text-right font-mono-num">{count.toLocaleString('ko-KR')}</td>
          ))}
        </tr>
      ))}
    </tbody>
  </table>
);
