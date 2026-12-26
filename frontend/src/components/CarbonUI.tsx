import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  CircleDot,
  Clock,
  Info,
  Lock,
  MinusCircle,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import { ApiError } from '../api/client';
import type { Violation } from '../api/types';
import { isNavigableViolation } from '../api/violations';

export type BadgeTone = 'success' | 'warning' | 'error' | 'info' | 'neutral';

const TONE_STYLES: Record<BadgeTone, string> = {
  // WCAG AA: #198038 on #ffffff (5.02:1)
  success: 'bg-white text-[#198038] border border-[#198038]',
  // WCAG AA: #161616 text on #f1c21b background (12.4:1)
  warning: 'bg-[#f1c21b] text-[#161616] border border-[#161616]',
  // WCAG AA: #da1e28 on #ffffff (5.39:1)
  error: 'bg-white text-[#da1e28] border border-[#da1e28]',
  // WCAG AA: #0f62fe on #ffffff (5.17:1)
  info: 'bg-white text-[#0f62fe] border border-[#0f62fe]',
  // Neutral on surface-1
  neutral: 'bg-[#f4f4f4] text-[#161616] border border-[#c6c6c6]',
};

function renderBadgeIcon(tone: BadgeTone, iconType?: 'lock' | 'minus' | 'clock' | 'info') {
  const cls = 'w-3.5 h-3.5 shrink-0';
  if (iconType === 'lock') return <Lock className={cls} aria-hidden="true" />;
  if (iconType === 'minus') return <MinusCircle className={cls} aria-hidden="true" />;
  if (iconType === 'clock') return <Clock className={cls} aria-hidden="true" />;
  if (iconType === 'info') return <Info className={cls} aria-hidden="true" />;
  switch (tone) {
    case 'success':
      return <CheckCircle2 className={cls} aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle className={cls} aria-hidden="true" />;
    case 'error':
      return <XCircle className={cls} aria-hidden="true" />;
    case 'info':
      return <CircleDot className={cls} aria-hidden="true" />;
    case 'neutral':
      return <MinusCircle className={cls} aria-hidden="true" />;
  }
}

export const StatusBadge: React.FC<{
  tone: BadgeTone;
  label: string;
  iconType?: 'lock' | 'minus' | 'clock' | 'info';
  className?: string;
  testId?: string;
}> = ({ tone, label, iconType, className = '', testId }) => (
  <span
    data-testid={testId}
    className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium leading-tight whitespace-nowrap ${TONE_STYLES[tone]} ${className}`}
  >
    {renderBadgeIcon(tone, iconType)}
    <span>{label}</span>
  </span>
);

export type ButtonVariant = 'primary' | 'secondary' | 'tertiary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-[#0f62fe] text-white border border-[#0f62fe] hover:bg-[#0050e6] active:bg-[#002d9c]',
  secondary: 'bg-[#161616] text-white border border-[#161616] hover:bg-[#393939]',
  tertiary: 'bg-white text-[#0f62fe] border border-[#0f62fe] hover:bg-[#edf5ff]',
  ghost: 'bg-white text-[#0f62fe] border border-transparent hover:bg-[#f4f4f4]',
  danger: 'bg-[#da1e28] text-white border border-[#da1e28] hover:bg-[#ba1b23]',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'px-3 py-1.5 text-xs',
  md: 'px-4 py-2.5 text-sm',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabledReason?: string;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'primary',
  size = 'md',
  disabled,
  disabledReason,
  title,
  className = '',
  children,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    disabled={disabled}
    title={disabled && disabledReason ? disabledReason : title}
    className={`inline-flex items-center justify-center gap-1.5 font-normal tracking-[0.16px] transition-colors whitespace-nowrap disabled:bg-[#e0e0e0] disabled:text-[#525252] disabled:border-[#c6c6c6] disabled:cursor-not-allowed ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
    {...rest}
  >
    {children}
  </button>
);

export const RemoteUpdateBanner: React.FC<{
  currentVersion: number;
  detectedVersion: number | null;
  onReload: () => void;
  onDismiss?: () => void;
}> = ({ currentVersion, detectedVersion, onReload, onDismiss }) => {
  if (detectedVersion === null || detectedVersion <= currentVersion) return null;
  return (
    <div
      role="status"
      data-testid="remote-update-banner"
      className="border border-[#161616] border-l-4 border-l-[#f1c21b] bg-[#f4f4f4] px-4 py-3 text-xs text-[#161616] flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2">
        <Info className="w-4 h-4 text-[#161616] shrink-0" aria-hidden="true" />
        <span>
          다른 변경이 감지되었습니다 (현재 화면 <strong className="font-mono-num">v{currentVersion}</strong> · 서버{' '}
          <strong className="font-mono-num">v{detectedVersion}</strong>). 편집 중인 값은 유지되며, 최신 상태를 보려면
          새로고침하세요.
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={onReload} data-testid="remote-update-reload-btn">
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          최신 상태 불러오기
        </Button>
        {onDismiss && (
          <Button variant="tertiary" size="sm" onClick={onDismiss}>
            닫기
          </Button>
        )}
      </div>
    </div>
  );
};

export const ErrorBanner: React.FC<{
  error: ApiError | string | null;
  onReload?: () => void;
  onDismiss?: () => void;
  onViolationClick?: (v: Violation) => void;
  dismissLabel?: string;
  messageLang?: (message: string) => string | undefined;
}> = ({ error, onReload, onDismiss, onViolationClick, messageLang, dismissLabel = '오류 닫기' }) => {
  if (!error) return null;

  if (typeof error === 'string') {
    return (
      <div
        role="alert"
        className="border border-[#da1e28] border-l-4 bg-white p-3.5 text-sm text-[#161616] flex items-start justify-between gap-3"
      >
        <div className="flex items-start gap-2.5">
          <AlertOctagon className="w-4 h-4 text-[#da1e28] shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-[#da1e28] font-medium">{error}</p>
        </div>
        {onDismiss && (
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={onDismiss}
            className="text-[#525252] hover:text-[#161616] p-1"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    );
  }

  if (error.isStaleVersion) {
    return (
      <div
        role="alert"
        data-testid="stale-version-banner"
        className="border border-[#161616] border-l-4 border-l-[#da1e28] bg-[#f4f4f4] p-4 text-sm text-[#161616]"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-[#da1e28] shrink-0" aria-hidden="true" />
              <span className="font-semibold text-[#da1e28]">버전 충돌 (409 STALE_VERSION)</span>
            </div>
            <p lang={messageLang?.(error.message)} className="text-[#161616]">
              {error.message || '다른 사용자가 먼저 변경했습니다. 자동 재시도하지 않았습니다.'}
            </p>
            <p className="text-xs text-[#525252]">
              최신 데이터를 다시 불러온 뒤 변경 사항을 확인하고 다시 저장하세요.
              {error.traceId && (
                <span className="ml-2 font-mono-num">traceId: {error.traceId}</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {onReload && (
              <Button variant="primary" size="sm" onClick={onReload} data-testid="stale-reload-btn">
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                최신 데이터 다시 불러오기
              </Button>
            )}
            {onDismiss && (
              <Button variant="tertiary" size="sm" onClick={onDismiss}>
                닫기
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const singleViolation = error.violations.length === 1 ? error.violations[0] : null;
  const collapseSingleViolation =
    singleViolation !== null &&
    singleViolation.message === error.message &&
    !(onViolationClick && isNavigableViolation(singleViolation));

  return (
    <div
      role="alert"
      data-testid="api-error-banner"
      className="border border-[#da1e28] border-l-4 bg-white p-3.5 text-sm text-[#161616]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <AlertOctagon className="w-4 h-4 text-[#da1e28] shrink-0" aria-hidden="true" />
            {/* 응답을 받지 못한 오류(status 0)에는 서버가 준 코드가 없다. */}
            {error.status > 0 && <span className="font-mono-num text-xs font-semibold text-[#da1e28]">{error.code}</span>}
            {collapseSingleViolation && singleViolation.code && String(singleViolation.code) !== String(error.code) && (
              <span className="font-mono-num text-xs text-[#da1e28]">{singleViolation.code}</span>
            )}
            {collapseSingleViolation && singleViolation.field && (
              <span className="font-mono-num text-xs text-[#525252]">[{singleViolation.field}]</span>
            )}
            <span lang={messageLang?.(error.message)} className="font-medium text-[#161616]">{error.message}</span>
          </div>
          {error.violations.length > 0 && !collapseSingleViolation && (
            <ul className="space-y-1 pl-6 list-disc text-xs text-[#161616]">
              {error.violations.map((v, idx) => (
                <li key={`${v.code}-${v.entityId ?? idx}`}>
                  <span className="font-mono-num text-[#da1e28] mr-1.5">{v.code}</span>
                  {v.field && <span className="font-mono-num text-[#525252] mr-1.5">[{v.field}]</span>}
                  {onViolationClick && isNavigableViolation(v) ? (
                    <button
                      type="button"
                      lang={messageLang?.(v.message)}
                      data-testid={`banner-violation-link-${v.code}${v.entityId ? `-${v.entityId}` : ''}`}
                      onClick={() => onViolationClick(v)}
                      className="text-[#0f62fe] underline hover:text-[#0043ce] text-left"
                    >
                      {v.message}
                    </button>
                  ) : (
                    <span lang={messageLang?.(v.message)}>{v.message}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {error.traceId && (
            <p className="text-xs text-[#525252] pl-6 font-mono-num">traceId: {error.traceId}</p>
          )}
        </div>
        {onDismiss && (
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={onDismiss}
            className="text-[#525252] hover:text-[#161616] p-1 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
};

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

// 모듈 레벨 열린 모달 스택과 배경 inert/aria-hidden 원래 상태.
// 중첩 모달이 어떤 순서로 닫혀도 마지막 모달 종료 시 #root의 inert/aria-hidden이 완전히 복원된다.
const openModalOverlays: HTMLElement[] = [];
const originalBgState = new Map<HTMLElement, { hadInert: boolean; prevAriaHidden: string | null }>();
let rootPreviousFocus: HTMLElement | null = null;

function restoreElementBgState(el: HTMLElement) {
  const orig = originalBgState.get(el);
  if (!orig) return;
  if (!orig.hadInert) el.removeAttribute('inert');
  else el.setAttribute('inert', '');
  if (orig.prevAriaHidden === null) el.removeAttribute('aria-hidden');
  else el.setAttribute('aria-hidden', orig.prevAriaHidden);
  originalBgState.delete(el);
}

function syncModalBackgroundInert() {
  if (openModalOverlays.length === 0) {
    for (const el of Array.from(originalBgState.keys())) {
      restoreElementBgState(el);
    }
    return;
  }
  const topOverlay = openModalOverlays[openModalOverlays.length - 1];
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child === topOverlay || child.contains(topOverlay)) {
      restoreElementBgState(child);
      continue;
    }
    if (!originalBgState.has(child)) {
      originalBgState.set(child, {
        hadInert: child.hasAttribute('inert'),
        prevAriaHidden: child.getAttribute('aria-hidden'),
      });
    }
    child.setAttribute('inert', '');
    child.setAttribute('aria-hidden', 'true');
  }
}

export const Modal: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidthClass?: string;
  testId?: string;
  closeLabel?: string;
  /** 창 내용의 언어. body에 붙어 화면 본문의 lang을 물려받지 못하므로 따로 적는다. */
  lang?: string;
}> = ({ open, title, subtitle, onClose, children, maxWidthClass = 'max-w-xl', testId, closeLabel = '모달 닫기', lang = 'ko' }) => {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    // 1. Save previously focused element to restore on close
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (openModalOverlays.length === 0) {
      rootPreviousFocus = previousFocusRef.current;
    }
    // 창이 열린 사이 화면 폭이 바뀌면 숨거나 사라지는 메뉴는 대신 초점을 받을 요소의 id를 적어 둔다.
    const standInId = previousFocusRef.current?.closest<HTMLElement>('[data-focus-stand-in]')?.dataset.focusStandIn;

    // 2. Push this modal overlay onto the stack and sync inert / aria-hidden on background siblings
    const overlayEl = overlayRef.current;
    if (overlayEl) {
      openModalOverlays.push(overlayEl);
      syncModalBackgroundInert();
    }

    // 3. Move initial focus into the modal
    const dialogEl = dialogRef.current;
    if (dialogEl) {
      const focusables = getFocusableElements(dialogEl);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        dialogEl.focus();
      }
    }

    // 4. Keyboard handling: Escape to close + Tab / Shift+Tab focus trap (topmost modal only)
    const onKeyDown = (e: KeyboardEvent) => {
      if (overlayEl && openModalOverlays[openModalOverlays.length - 1] !== overlayEl) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (e.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !dialogRef.current.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (overlayEl) {
        const idx = openModalOverlays.indexOf(overlayEl);
        if (idx >= 0) openModalOverlays.splice(idx, 1);
        restoreElementBgState(overlayEl);
        syncModalBackgroundInert();
      }
      // Restore focus to trigger element
      const prev = previousFocusRef.current;
      if (openModalOverlays.length === 0) {
        const fallback = rootPreviousFocus;
        rootPreviousFocus = null;
        if (prev && prev.isConnected) {
          prev.focus();
        } else if (fallback && fallback.isConnected) {
          fallback.focus();
        }
        if (standInId && document.activeElement === document.body) {
          document.getElementById(standInId)?.focus();
        }
      } else {
        const topOverlay = openModalOverlays[openModalOverlays.length - 1];
        if (prev && prev.isConnected && topOverlay.contains(prev)) {
          prev.focus();
        }
      }
    };
  }, [open]);

  if (!open) return null;

  const modalNode = (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      lang={lang}
      data-testid={testId}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`w-full ${maxWidthClass} bg-white border border-[#161616] max-h-[90vh] flex flex-col focus:outline-none`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#e0e0e0] px-5 py-4 bg-[#f4f4f4]">
          <div>
            <h2 className="text-base font-semibold text-[#161616]">{title}</h2>
            {subtitle && <p className="text-xs text-[#525252] mt-0.5">{subtitle}</p>}
          </div>
          <button
            type="button"
            aria-label={closeLabel}
            onClick={() => onCloseRef.current()}
            className="p-1 text-[#161616] hover:bg-[#e0e0e0]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 overflow-y-auto space-y-4">{children}</div>
      </div>
    </div>
  );

  return createPortal(modalNode, document.body);
};

/**
 * 표를 감싸는 가로 스크롤 영역. 초점을 받아 방향키로 움직일 수 있다.
 * `relative`가 없으면 표 안의 `sr-only` 글자가 이 영역을 벗어나 페이지가 가로로 넘친다.
 * 열의 최소 폭은 이름 칸의 `cell-name`, 번호 칸의 `cell-number`로 정한다(`carbon.css`).
 */
export const TableScroll: React.FC<{ label: string } & React.HTMLAttributes<HTMLDivElement>> = ({
  label,
  className = '',
  ...rest
}) => <div role="region" aria-label={label} tabIndex={0} className={`table-scroll relative overflow-x-auto ${className}`} {...rest} />;

export const LoadingState: React.FC<{ label?: string }> = ({ label = '데이터를 불러오는 중입니다...' }) => (
  <div className="border border-[#e0e0e0] bg-[#f4f4f4] px-4 py-8 text-center text-sm text-[#525252]" role="status">
    {label}
  </div>
);

export const EmptyState: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="border border-[#e0e0e0] bg-[#f4f4f4] px-6 py-8 text-center space-y-2">
    <p className="text-sm font-semibold text-[#161616]">{title}</p>
    {description && <p className="text-xs text-[#525252]">{description}</p>}
    {action && <div className="pt-2">{action}</div>}
  </div>
);
