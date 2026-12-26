import { requestBlob, requestForm, type RequestContext } from './client';
import { XLSX_TYPE } from './pdm';
import type { DocumentDownload } from './types';

// docs/common/pdm-import.yaml과 1:1로 대응한다.

export type PdmImportRowKind = 'NEW' | 'UPDATE' | 'UNCHANGED';

export type PdmImportField =
  | 'number'
  | 'name'
  | 'description'
  | 'unit'
  | 'parentNumber'
  | 'childNumber'
  | 'quantity'
  | 'note';

export type PdmImportValues = Partial<Record<PdmImportField, string | null>>;

export interface PdmImportCounts {
  created: number;
  updated: number;
  unchanged: number;
}

export interface PdmImportSummary {
  parts: PdmImportCounts;
  boms: PdmImportCounts;
  lines: PdmImportCounts;
}

export interface PdmImportRow {
  sheet: string;
  /** 엑셀의 행 번호. */
  row: number;
  kind: PdmImportRowKind;
  /** 신규 행은 null이다. 변경 행은 품번과 바뀌는 값만 담는다. */
  before: PdmImportValues | null;
  after: PdmImportValues;
}

export interface PdmImportError {
  sheet: string;
  row: number;
  column: string | null;
  code: string;
  message: string;
}

export interface PdmImportPreview {
  scopeVersion: number;
  fileSha256: string;
  valid: boolean;
  summary: PdmImportSummary;
  rows: PdmImportRow[];
  errors: PdmImportError[];
}

export interface PdmImportResult {
  scopeId: string;
  scopeVersion: number;
  summary: PdmImportSummary;
}

export const PDM_IMPORT_MAX_BYTES = 20 * 1024 * 1024;

function importPath(scopeId: string): string {
  return `/pdm/scopes/${encodeURIComponent(scopeId)}/import`;
}

function fileForm(file: File): FormData {
  const form = new FormData();
  form.append('file', file, file.name);
  return form;
}

export const pdmImportApi = {
  template(scopeId: string, ctx: RequestContext): Promise<DocumentDownload> {
    return requestBlob(`${importPath(scopeId)}/template`, { ctx, accept: `${XLSX_TYPE}, application/json` });
  },
  /** DB를 바꾸지 않는다. 행 오류가 있어도 성공 응답이고 `valid`가 false다. */
  preview(scopeId: string, file: File, ctx: RequestContext): Promise<PdmImportPreview> {
    return requestForm<PdmImportPreview>(`${importPath(scopeId)}/preview`, fileForm(file), { ctx });
  },
  /** [version]은 미리보기의 scopeVersion이다. */
  commit(
    scopeId: string,
    input: { file: File; previewSha256: string; confirmUpdates: boolean },
    version: number,
    ctx: RequestContext,
  ): Promise<PdmImportResult> {
    const form = fileForm(input.file);
    form.append('previewSha256', input.previewSha256);
    form.append('confirmUpdates', String(input.confirmUpdates));
    return requestForm<PdmImportResult>(`${importPath(scopeId)}/commit`, form, { ifMatchVersion: version, ctx });
  },
};
