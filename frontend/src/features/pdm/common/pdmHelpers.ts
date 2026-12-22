import { ApiError } from '../../../api/client';
import type { BomViewError } from '../contract/bomView';

export function asApiError(err: unknown): ApiError | null {
  return err instanceof ApiError ? err : null;
}

/** ErrorBanner에 넘길 값. 오류가 없으면 null이고, 알 수 없는 오류도 화면에 안전한 문구로 바꾼다. */
export function toDisplayError(err: unknown): ApiError | string | null {
  if (err === null || err === undefined || err === false || err === '') return null;
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return err.message || '요청 처리 중 오류가 발생했습니다.';
  return '요청 처리 중 오류가 발생했습니다.';
}

/** API는 revisionLabel(예: A)과 iteration(1,2)을 분리해 내려준다. 화면 표시용 A.1, A.2를 만든다. */
export function formatPdmRevisionLabel(revisionLabel: string, iteration: number): string {
  const suffix = `.${iteration}`;
  return revisionLabel.endsWith(suffix) ? revisionLabel : `${revisionLabel}${suffix}`;
}

export function toViewError(err: unknown): BomViewError {
  if (err instanceof ApiError) {
    return { message: err.message, traceId: err.traceId || null };
  }
  if (err instanceof Error) {
    return { message: err.message || '요청 처리 중 오류가 발생했습니다.', traceId: null };
  }
  return { message: '요청 처리 중 오류가 발생했습니다.', traceId: null };
}

export function isStaleVersion(err: unknown): boolean {
  return err instanceof ApiError && err.isStaleVersion;
}

/** PdmQuantity와 같은 규칙: 정수부 12자리, 소수부 6자리 이하, 0 초과의 10진 문자열. */
export function validateQuantity(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '수량을 입력하세요.';
  if (!/^[0-9]{1,12}(\.[0-9]{1,6})?$/.test(value)) {
    return '수량은 정수부 12자리·소수부 6자리 이하의 10진수여야 합니다.';
  }
  if (/^0+(\.0+)?$/.test(value)) return '수량은 0보다 커야 합니다.';
  return null;
}

export function validateSortNo(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '순서를 입력하세요.';
  if (!/^[0-9]{1,9}$/.test(value)) return '순서는 0 이상의 정수여야 합니다.';
  return null;
}

export function validateUnit(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '단위를 입력하세요.';
  if (value.length > 16) return '단위는 16자 이하여야 합니다.';
  return null;
}

export function validateNote(raw: string): string | null {
  if (raw.length > 1000) return '비고는 1000자 이하여야 합니다.';
  return null;
}

export function validateRequiredText(raw: string, label: string, max: number): string | null {
  const value = raw.trim();
  if (!value) return `${label}을(를) 입력하세요.`;
  if (value.length > max) return `${label}은(는) ${max}자 이하여야 합니다.`;
  return null;
}

/** 화면에 표시할 파일 크기. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 브라우저 다운로드 트리거. jsdom처럼 URL.createObjectURL이 없는 환경에서는 표시만 한다. */
export function triggerBrowserDownload(blob: Blob, fileName: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
