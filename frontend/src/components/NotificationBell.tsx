import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bell, X } from 'lucide-react';
import type { RequestContext } from '../api/client';
import { formatUtcDateTime } from '../api/labels';
import { notificationsApi, notificationUrl, type AppNotification } from '../api/notifications';
import { useSession } from '../context/SessionContext';
import { useScopedQuery } from '../hooks';
import { useI18n, type MessageKey } from '../i18n/I18nContext';
import { Button } from './CarbonUI';

const CATEGORY_KEYS: Record<string, MessageKey> = {
  APPROVAL_REQUESTED: 'notifications.category.APPROVAL_REQUESTED',
  APPROVAL_APPROVED: 'notifications.category.APPROVAL_APPROVED',
  APPROVAL_REJECTED: 'notifications.category.APPROVAL_REJECTED',
  ASSIGNED: 'notifications.category.ASSIGNED',
};

const TARGET_KEYS: Record<string, MessageKey> = {
  'PMS/PROJECT': 'notifications.target.PROJECT',
  'PMS/TASK': 'notifications.target.TASK',
  'PMS/DELIVERABLE': 'notifications.target.DELIVERABLE',
  'PMS/TICKET': 'notifications.target.TICKET',
  'PMS/APPROVAL': 'notifications.target.PMS_APPROVAL',
  'PDM/APPROVAL': 'notifications.target.PDM_APPROVAL',
  'PDM/SCOPE': 'notifications.target.SCOPE',
  'PDM/PART': 'notifications.target.PART',
  'PDM/BOM': 'notifications.target.BOM',
  'PDM/DOCUMENT': 'notifications.target.DOCUMENT',
  'PDM/ECR': 'notifications.target.ECR',
  'PDM/ECO': 'notifications.target.ECO',
};

export interface NotificationBellProps {
  open: boolean;
  /** 열린 동안 뒤 화면을 막는 일은 셸이 맡는다. */
  onOpenChange: (open: boolean) => void;
}

/**
 * 본인 알림의 안 읽은 수와 목록.
 *
 * 로그인·사용자 전환 직후, 목록을 열 때, 창이 다시 활성화될 때만 조회한다. 조회가 실패하면 0으로 두고 화면을 막지 않는다.
 */
export const NotificationBell: React.FC<NotificationBellProps> = ({ open, onOpenChange }) => {
  const { currentUser, currentLogin, meLoading, sessionEpoch, getRequestContext } = useSession();
  const { locale, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const bellRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const ready = !meLoading && currentUser?.login.toLowerCase() === currentLogin.toLowerCase();
  const userId = currentUser?.id ?? '';
  const count = useScopedQuery({
    scopeId: null,
    targetId: 'notification-count',
    enabled: ready,
    load: (ctx) => notificationsApi.unreadCount(userId, ctx),
  });
  const list = useScopedQuery({ scopeId: null, targetId: 'notifications', enabled: ready && open, load: (ctx) => notificationsApi.list(userId, ctx) });
  // 읽음 요청이 끝난 알림. 목록을 다시 받기 전에도 읽은 것으로 보여 준다.
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<'notifications.readFailed' | 'notifications.openFailed' | null>(null);
  // 기다리는 이동. 다른 알림을 누르거나 목록을 닫으면 바뀌어, 먼저 누른 이동은 일어나지 않는다.
  const moveRef = useRef(0);
  const identity = `${sessionEpoch}:${currentLogin}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  const unread = count.error ? 0 : (count.data ?? 0);
  const badge = unread > 99 ? '99+' : String(unread);
  const items = list.data ?? [];
  const isUnread = (n: AppNotification) => n.readAt === null && !readIds.has(n.id);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  useEffect(() => setReadIds(new Set()), [identity]);
  // 사용자가 바뀌거나 다른 화면으로 옮기면 닫는다. 읽은 표시는 다시 열어 새 목록을 받을 때까지 남긴다.
  useEffect(close, [identity, location.pathname, close]);

  const countRef = useRef(count);
  countRef.current = count;
  useEffect(() => {
    // 탭을 되찾으면 두 사건이 다시 그리기 전에 이어서 온다. 조회 중이면 그 결과를 쓴다.
    let refreshing = false;
    const refresh = () => {
      const { status, reload } = countRef.current;
      if (refreshing || document.visibilityState === 'hidden' || status === 'loading' || status === 'refreshing') return;
      refreshing = true;
      void reload().finally(() => {
        refreshing = false;
      });
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // 열려 있는 동안 초점을 목록 안에 두고, 닫히면 벨로 돌려준다.
  useEffect(() => {
    const drawer = drawerRef.current;
    if (!open || !drawer) return undefined;
    setFailure(null);
    void countRef.current.reload();
    const focusables = () => Array.from(drawer.querySelectorAll<HTMLElement>('button:not([disabled])'));
    focusables()[0]?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      // 위에 다른 창이 떠 있으면 그 창이 키를 처리한다.
      if (e.defaultPrevented || drawer.closest('[inert]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== 'Tab') return;
      const all = focusables();
      const [from, to] = e.shiftKey ? [all[0], all[all.length - 1]] : [all[all.length - 1], all[0]];
      if (document.activeElement === from || !all.includes(document.activeElement as HTMLElement)) {
        e.preventDefault();
        to?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      moveRef.current += 1;
      window.removeEventListener('keydown', onKeyDown);
      if (document.activeElement && document.activeElement !== document.body) return;
      bellRef.current?.focus();
    };
  }, [open, close]);

  /** 읽음으로 바꿨으면 true. 사용자가 바뀐 뒤 늦게 끝난 요청은 새 사용자의 화면을 바꾸지 않는다. */
  const markRead = async (ids: string[], send: (ctx: RequestContext) => Promise<void>): Promise<boolean> => {
    const sentBy = identityRef.current;
    setFailure(null);
    try {
      await send(getRequestContext());
      if (identityRef.current !== sentBy) return false;
      setReadIds((prev) => new Set([...prev, ...ids]));
      void countRef.current.reload();
      return true;
    } catch {
      if (identityRef.current === sentBy) setFailure('notifications.readFailed');
      return false;
    }
  };
  const readOne = (id: string) => markRead([id], (ctx) => notificationsApi.markRead(id, userId, ctx));

  /**
   * 서버가 아직 이 화면의 사용자라고 확인한 뒤에만 옮긴다. 다른 탭에서 계정이 바뀌었으면 새 사용자의 화면을 열지 않는다.
   *
   * 읽음 요청이 그 확인을 겸하고, 이미 읽은 알림이거나 읽음만 실패했으면 수를 물어 확인한다.
   * 저장하지 않은 초안이 있으면 이동 확인 창이 뜨고, 취소하면 그대로 남는다.
   */
  const openTarget = async (n: AppNotification) => {
    const move = ++moveRef.current;
    const ctx = getRequestContext();
    const isCurrent = () => moveRef.current === move && !ctx.signal?.aborted;
    const read = isUnread(n) && (await readOne(n.id));
    const url = notificationUrl(n);
    if (!url || !isCurrent()) return;
    if (!read) {
      try {
        await notificationsApi.unreadCount(userId, ctx);
      } catch {
        if (isCurrent()) setFailure('notifications.openFailed');
        return;
      }
      if (!isCurrent()) return;
    }
    close();
    navigate(url);
  };

  return (
    <>
      <button
        ref={bellRef}
        type="button"
        data-testid="notification-bell"
        aria-label={unread > 0 ? t('notifications.bellUnread', { count: badge }) : t('notifications.bell')}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!ready}
        onClick={() => onOpenChange(true)}
        className="relative h-8 w-8 shrink-0 inline-flex items-center justify-center text-[#161616] hover:bg-[#f4f4f4] disabled:opacity-50"
      >
        <Bell className="w-4 h-4" aria-hidden="true" />
        {unread > 0 && (
          <span
            data-testid="notification-badge"
            aria-hidden="true"
            className="absolute top-0 right-0 min-w-4 h-4 px-1 bg-[#da1e28] text-white text-[10px] leading-4 font-semibold text-center"
          >
            {badge}
          </span>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('notifications.title')}
            lang={locale}
            data-testid="notification-drawer"
            className="fixed inset-0 z-40 flex justify-end text-[#161616]"
          >
            <div className="flex-1 bg-black/40" aria-hidden="true" onClick={close} />
            <div ref={panelRef} tabIndex={-1} className="w-96 max-w-[90vw] h-full bg-white border-l border-[#161616] flex flex-col focus:outline-none">
              <div className="flex items-center justify-between gap-2 border-b border-[#e0e0e0] bg-[#f4f4f4] px-4 py-3">
                <h2 className="text-base font-semibold">{t('notifications.title')}</h2>
                <button type="button" aria-label={t('notifications.close')} onClick={close} className="p-1.5 hover:bg-[#e0e0e0]">
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-[#e0e0e0] px-4 py-2">
                <p role="status" className="text-xs text-[#525252]">
                  {unread > 0 ? t('notifications.unreadCount', { count: badge }) : t('notifications.noUnread')}
                </p>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="notification-read-all"
                  disabled={unread === 0 && !items.some(isUnread)}
                  onClick={() => {
                    // 누른 뒤 버튼이 비활성으로 바뀌어도 초점이 목록 밖으로 빠지지 않게 한다.
                    panelRef.current?.focus();
                    void markRead(items.map((n) => n.id), (ctx) => notificationsApi.markAllRead(userId, ctx));
                  }}
                >
                  {t('notifications.readAll')}
                </Button>
              </div>
              {failure && (
                <p role="alert" className="border-b border-[#e0e0e0] px-4 py-2 text-xs text-[#da1e28]">
                  {t(failure)}
                </p>
              )}
              <div className="flex-1 overflow-y-auto">
                {items.length === 0 ? (
                  <p className="px-4 py-8 text-center text-sm text-[#525252]">
                    {t(list.error ? 'notifications.loadFailed' : list.data ? 'notifications.empty' : 'notifications.loading')}
                  </p>
                ) : (
                  <ul>
                    {items.map((n) => {
                      const fresh = isUnread(n);
                      const categoryKey = CATEGORY_KEYS[n.category];
                      const targetKey = TARGET_KEYS[`${n.targetModule}/${n.targetType}`];
                      return (
                        <li
                          key={n.id}
                          data-testid="notification-item"
                          data-unread={fresh}
                          className={`flex items-start gap-1 border-b border-[#e0e0e0] border-l-[3px] ${fresh ? 'border-l-[#0f62fe] bg-[#edf5ff]' : 'border-l-transparent'}`}
                        >
                          <button type="button" onClick={() => void openTarget(n)} className="flex-1 min-w-0 px-3 py-3 text-left hover:bg-[#e8e8e8]">
                            {fresh && <span className="sr-only">{t('notifications.unread')} </span>}
                            {/* 화면이 모르는 분류는 서버의 한국어 문구를 그대로 보여 준다. */}
                            <span lang={categoryKey ? undefined : 'ko'} className={`block text-sm break-words ${fresh ? 'font-semibold' : ''}`}>
                              {categoryKey ? t(categoryKey) : n.title}
                            </span>
                            <span className="mt-0.5 block text-xs text-[#525252]">
                              {targetKey && `${t(targetKey)} · `}
                              <time dateTime={n.createdAt}>{formatUtcDateTime(n.createdAt)}</time>
                            </span>
                          </button>
                          {fresh && (
                            <button
                              type="button"
                              data-testid="notification-read"
                              onClick={(e) => {
                                e.currentTarget.closest('li')?.querySelector('button')?.focus();
                                void readOne(n.id);
                              }}
                              className="shrink-0 px-2 py-3 text-xs text-[#0f62fe] hover:underline"
                            >
                              {t('notifications.read')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};
