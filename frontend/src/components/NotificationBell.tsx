import React, { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bell, X } from 'lucide-react';
import { CSRF_COOKIE_NAME, InvalidNotificationResponse, readCookie, type RequestContext } from '../api/client';
import { createLinkedAbortController } from '../api/dateUtils';
import { formatUtcDateTime } from '../api/labels';
import { LIST_LIMIT, notificationsApi, notificationUrl, type AppNotification } from '../api/notifications';
import { onAccountChange } from '../context/accountSignal';
import { useSession } from '../context/SessionContext';
import { useUnsavedChanges } from '../context/UnsavedChangesContext';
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

type Failure = 'notifications.readFailed' | 'notifications.openFailed' | 'notifications.moveCanceled';

/** 이만큼 기다려도 열리지 않으면 여는 중이라고 알린다. */
const SLOW_MS = 300;
/** 이만큼 지나도 확인하지 못하면 이동을 그만두고 알린다. */
const MOVE_TIMEOUT_MS = 10_000;

/** 이동 확인 창이 묻지 않는 같은 화면인지. 목록 검색어는 빼고 비교한다. */
function isSamePage(url: string, current: { pathname: string; search: string }): boolean {
  const key = (path: string) => {
    const { pathname, searchParams } = new URL(path, 'http://localhost');
    searchParams.delete('q');
    searchParams.sort();
    return `${pathname}?${searchParams}`;
  };
  return key(url) === key(current.pathname + current.search);
}

/** 함께 확인한 수와 목록. unread는 목록에 있던 알림마다 그때 안 읽었는지다. */
interface CheckedPair {
  userId: string;
  count: number;
  items: AppNotification[];
  unread: ReadonlyMap<string, boolean>;
}

/**
 * 수를 받은 뒤 목록을 받기 전에 다른 창에서 읽어 둘이 맞을 수 없는지.
 *
 * 목록이 가득 차면 목록 밖의 안 읽은 수를 알 수 없다. 이때는 지난번에 함께 확인한 [before]보다 수가 목록에 보이는 변화만큼도 줄지 않았는지만 본다.
 * 화면에 보일 수를 여기서 계산하지 않는다.
 */
function missesReads(count: number, items: AppNotification[], before: CheckedPair | null): boolean {
  const unread = items.filter((n) => n.readAt === null);
  if (items.length < LIST_LIMIT) return count > unread.length && unread.length < items.length;
  if (!before) return false;
  const wasUnread = before.unread;
  // 겹치는 알림이 없으면 그사이 온 알림이 목록 밖에도 있을 수 있다.
  if (!items.some((n) => wasUnread.has(n.id))) return false;
  const read = items.filter((n) => n.readAt !== null && wasUnread.get(n.id) !== false);
  const arrived = unread.filter((n) => !wasUnread.has(n.id));
  return read.length > 0 && count > before.count - read.filter((n) => wasUnread.get(n.id)).length + arrived.length;
}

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
  // 창을 떠나거나 다른 탭에서 로그인 상태가 바뀐 횟수. 그 전에 보낸 확인은 지금 사용자의 확인으로 쓰지 않는다.
  const leftRef = useRef(0);
  const accountChangesRef = useRef(0);
  type CountRequest = { left: number; panel: HTMLDivElement | null; recheck?: boolean };
  const countSentRef = useRef<CountRequest | null>(null);
  // 활성화 확인 실패 때만 이전 목록을 숨긴다. 열 때 별도로 받은 새 목록은 읽기 전용으로 남긴다.
  const panelCheckFailedRef = useRef(false);
  const skipListOnceRef = useRef(false);
  const [listAttempt, setListAttempt] = useState(0);
  const count = useScopedQuery({
    scopeId: null,
    targetId: 'notification-count',
    enabled: ready,
    load: async (ctx) => {
      const mark = loginMark();
      const sent: CountRequest = { left: leftRef.current, panel: null };
      countSentRef.current = sent;
      try {
        const value = await notificationsApi.unreadCount(userId, ctx);
        // 활성화 때 수로 사용자를 확인한 뒤, 그때 열려 있던 목록만 새로 받는다.
        if (sent.panel && sent.panel === panelRef.current && countSentRef.current === sent &&
            !ctx.signal?.aborted && !moveRef.current) {
          // 다시 이탈한 사이 받은 수로 기존 목록의 동작을 허용하지 않는다.
          if (sent.left !== leftRef.current || loginMark() !== mark) throw new Error('Stale notification count');
          if (!sent.recheck) setListAttempt((attempt) => attempt + 1);
        }
        if (countSentRef.current === sent) panelCheckFailedRef.current = false;
        return value;
      } catch (error) {
        if (countSentRef.current === sent) panelCheckFailedRef.current = !!sent.panel;
        throw error;
      } finally {
        if (countSentRef.current === sent) countSentRef.current = null;
      }
    },
  });
  // 이동하지 못해 목록을 다시 열 때 알릴 까닭과 마지막으로 받은 목록.
  const reopenedWithRef = useRef<Failure | null>(null);
  const receivedRef = useRef<{ userId: string; items: AppNotification[]; left: number; mark: string | null } | null>(null);

  const list = useScopedQuery({
    scopeId: null,
    targetId: `notifications-${listAttempt}`,
    enabled: ready && open,
    load: async (ctx) => {
      const received = receivedRef.current;
      // 스스로 다시 연 목록은 조회하지 않는다. 그사이 로그아웃했으면 401로 화면과 초안이 사라진다.
      if (reopenedWithRef.current && received?.userId === userId) return received.items;
      const sent = { left: leftRef.current, mark: loginMark() };
      const items = await notificationsApi.list(userId, ctx);
      if (!ctx.signal?.aborted) receivedRef.current = { userId, items, ...sent };
      return items;
    },
  });
  // 읽음 요청이 끝난 알림. 목록을 다시 받기 전에도 읽은 것으로 보여 준다.
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<Failure | null>(null);
  // 확인을 기다리는 이동. 하나만 두고, 취소하면 늦은 응답이 와도 옮기지 않는다.
  const moveRef = useRef<{ cancel: (reason: Failure | null) => void } | null>(null);
  const [opening, setOpening] = useState<object | null>(null);
  const [slow, setSlow] = useState(false);
  // 다른 창의 로그인 변경으로 이동을 취소했다는 안내. 목록은 열지 않고 벨 아래에 보여 준다.
  const [canceled, setCanceled] = useState(false);
  const { confirmLeave, hasUnsaved, untilNextNavigation } = useUnsavedChanges();
  const identity = `${sessionEpoch}:${currentLogin}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  const unread = count.error ? 0 : (count.data ?? 0);
  const badge = unread > 99 ? '99+' : String(unread);
  const listFailed = list.status === 'error';
  const refreshing = list.status === 'refreshing' || list.status === 'loading';
  const countFailed = count.status === 'error';
  const checking = count.status === 'loading' || count.status === 'refreshing';
  const hideList = listFailed || ((countFailed || checking) && panelCheckFailedRef.current);
  const actionsBlocked = list.status !== 'ready' || checking || countFailed;
  // 다시 열 때 이전 응답에서 확실한 것은 이 창에서 읽음을 마친 행뿐이다.
  const items = listFailed ? [] : (list.data ?? []).filter((item) => !refreshing || readIds.has(item.id));
  const isUnread = (n: AppNotification) => n.readAt === null && !readIds.has(n.id);

  // 새 목록과 수가 어긋나면 그리기 전에 수만 다시 확인한다. 같은 목록으로는 한 번만 묻는다.
  const pairRef = useRef<CheckedPair | null>(null);
  const recheckedRef = useRef<AppNotification[] | null>(null);
  useLayoutEffect(() => {
    const received = receivedRef.current;
    if (actionsBlocked || count.data === null || !received || received.items !== list.data) return;
    const before = pairRef.current?.userId === userId ? pairRef.current : null;
    const sameList = before?.items === received.items;
    // 이미 확인한 목록이다. 이 창에서 모두 읽었을 때만 그 뒤의 수를 다음 비교의 기준으로 바꾼다.
    if (sameList && received.items.some(isUnread)) return;
    if (!sameList && recheckedRef.current !== received.items && missesReads(count.data, received.items, before)) {
      // 목록을 기다리다 창을 떠났거나 로그인 상태가 바뀌었으면 묻지 않는다. 돌아오면 수와 목록을 새로 확인한다.
      if (received.left !== leftRef.current || received.mark !== loginMark()) return;
      recheckedRef.current = received.items;
      void count.reload();
      if (countSentRef.current) Object.assign(countSentRef.current, { panel: panelRef.current, recheck: true });
      return;
    }
    pairRef.current = { userId, count: count.data, items: received.items, unread: new Map(received.items.map((n) => [n.id, isUnread(n)])) };
  });

  const countLabel = countFailed ? null : refreshing || checking
    ? t('notifications.refreshing')
    : unread > 0 ? t('notifications.unreadCount', { count: badge }) : t('notifications.noUnread');

  const close = useCallback(() => {
    reopenedWithRef.current = null;
    skipListOnceRef.current = false;
    onOpenChange(false);
  }, [onOpenChange]);

  const cancelMove = useCallback((reason: Failure | null = null) => {
    const move = moveRef.current;
    if (!move) return;
    moveRef.current = null;
    move.cancel(reason);
    setOpening(null);
    if (reason === 'notifications.moveCanceled') skipListOnceRef.current = true;
    if (reason) setFailure(reason);
  }, []);
  useEffect(() => {
    setSlow(false);
    if (!opening) return undefined;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [opening]);

  useEffect(() => setReadIds(new Set()), [identity]);
  // 사용자가 바뀌거나 다른 화면으로 옮기면 닫는다. 읽은 표시는 다시 열어 새 목록을 받을 때까지 남긴다.
  useEffect(close, [identity, location.pathname, close]);
  useEffect(() => setCanceled(false), [identity, location.pathname]);
  useEffect(() => {
    if (open) setCanceled(false);
  }, [open]);

  const countRef = useRef(count);
  countRef.current = count;
  useEffect(() => {
    const leave = () => {
      leftRef.current += 1;
      cancelMove('notifications.moveCanceled');
    };
    // 탭을 되찾으면 두 사건이 이어서 온다. 떠난 뒤에 보낸 조회가 아직 있으면 그 결과를 쓴다.
    const refresh = () => {
      cancelMove('notifications.moveCanceled');
      if (countSentRef.current?.left === leftRef.current) return;
      void countRef.current.reload();
      // 이동 취소 직후에는 기존처럼 수만 확인한다. 신호만 받은 경우에도 목록을 열지 않는다.
      const panel = panelRef.current;
      if (panel && countSentRef.current && !skipListOnceRef.current && !reopenedWithRef.current) {
        countSentRef.current.panel = panel;
        // 갱신으로 비활성화되거나 사라질 버튼에 초점을 남기지 않는다.
        if (panel.contains(document.activeElement) && document.activeElement?.closest('li, [data-testid="notification-read-all"]')) {
          panel.focus();
        }
      }
      skipListOnceRef.current = false;
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? leave() : refresh());
    window.addEventListener('blur', leave);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    // 나란히 둔 창은 초점 사건 없이도 계정이 바뀐다. 신호만으로 로그아웃시키거나 다시 조회하지는 않는다.
    const unsubscribe = onAccountChange(() => {
      accountChangesRef.current += 1;
      leave();
      // 초점을 먼저 잃어 이전 목록을 다시 보여 주던 중이면 안내만 남긴다.
      if (reopenedWithRef.current) {
        close();
        setCanceled(true);
      }
    });
    return () => {
      window.removeEventListener('blur', leave);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe();
    };
  }, [cancelMove, close]);

  // 초점이 있던 버튼이 비활성으로 바뀌거나 사라졌을 때만 그 행으로, 행도 없으면 패널로 옮긴다.
  const focusedRef = useRef<{ element: HTMLElement; row: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const focused = focusedRef.current;
    if (!panel || !focused || (focused.element.isConnected && !focused.element.matches(':disabled'))) return;
    // 비활성으로 바뀐 직후에는 브라우저에 따라 초점이 아직 그 버튼에 있다. 사용자가 다른 곳으로 옮겼으면 그대로 둔다.
    const active = document.activeElement;
    if (active && active !== document.body && active !== focused.element) return;
    (focused.row?.isConnected ? focused.row : panel).focus({ preventScroll: true });
  });

  // 열려 있는 동안 초점을 목록 안에 두고, 닫히면 벨로 돌려준다.
  useEffect(() => {
    const drawer = drawerRef.current;
    if (!open || !drawer) return undefined;
    const reopenedWith = reopenedWithRef.current;
    setFailure(reopenedWith);
    if (!reopenedWith) void countRef.current.reload();
    // 읽음 직후 초점이 있는 행에서 Tab을 누르면 같은 행의 이동 버튼으로 이어진다.
    const focusables = () => Array.from(drawer.querySelectorAll<HTMLElement>('button:not([disabled]), li:focus'));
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
      reopenedWithRef.current = null;
      cancelMove();
      window.removeEventListener('keydown', onKeyDown);
      if (document.activeElement && document.activeElement !== document.body) return;
      bellRef.current?.focus();
    };
  }, [open, close, cancelMove]);

  /** 읽음으로 바꿨으면 true. 사용자가 바뀐 뒤 늦게 끝난 요청은 새 사용자의 화면을 바꾸지 않는다. */
  const markRead = async (ids: string[], send: (ctx: RequestContext) => Promise<void>, move?: AbortSignal): Promise<boolean> => {
    const sentBy = identityRef.current;
    const left = leftRef.current;
    const mark = loginMark();
    setFailure(null);
    try {
      await send(getRequestContext());
      if (identityRef.current !== sentBy) return false;
      setReadIds((prev) => new Set([...prev, ...ids]));
      // 기다리는 동안 창을 떠났거나 로그인 상태가 바뀌었으면 돌아올 때나 목록을 열 때 다시 읽는다.
      if (leftRef.current === left && loginMark() === mark) void countRef.current.reload();
      return true;
    } catch (error) {
      // 잘못된 성공 응답은 읽음 실패 후 수를 확인해 이동하는 경로로 넘기지 않는다.
      if (move && error instanceof InvalidNotificationResponse) throw error;
      if (!move?.aborted && identityRef.current === sentBy) setFailure('notifications.readFailed');
      return false;
    }
  };
  const readOne = (id: string, move?: AbortSignal) => markRead([id], (ctx) => notificationsApi.markRead(id, userId, ctx), move);

  /** 로그인마다 달라지는 값. 그대로인지 비교하는 데만 쓰고 저장하거나 보내지 않는다. 읽을 수 없으면 null이다. */
  const loginMark = (): string | null => {
    try {
      return readCookie(CSRF_COOKIE_NAME);
    } catch {
      return null;
    }
  };

  /**
   * 서버가 이 화면의 사용자라고 확인했고, 확인하는 동안 로그인이 바뀌지 않았으면 'ok'를 준다. 아니면 알릴 까닭이나 'stopped'를 준다.
   * 응답이 늦으면 그사이 다른 창에서 계정이 바뀔 수 있어, 서버의 답만으로도 창의 상태만으로도 정하지 않는다.
   *
   * 'ok'이면 이동이 아직 기다리는 상태다. 부른 쪽이 cancelMove로 끝내면서 바로 옮겨, 그사이 이전 화면을 따로 그리지 않게 한다.
   *
   * [readFirst]가 true를 주면 읽음 요청이 확인을 겸한 것으로 보고, 아니면 수를 물어 확인한다.
   */
  const confirmUser = async (ctx: RequestContext, readFirst: (signal: AbortSignal) => Promise<boolean>, outer?: AbortSignal): Promise<Failure | 'ok' | 'stopped'> => {
    cancelMove();
    const mark = loginMark();
    const accountChanges = accountChangesRef.current;
    const { controller, cleanup } = createLinkedAbortController(ctx.signal);
    const { signal } = controller;
    let ok = false;
    let failure: Failure | null = null;
    const move = {
      cancel: (reason: Failure | null) => {
        failure = reason;
        controller.abort();
      },
    };
    const stop = () => moveRef.current === move && cancelMove();
    outer?.addEventListener('abort', stop);
    moveRef.current = move;
    setOpening(move);
    setFailure(null);
    const timer = setTimeout(() => moveRef.current === move && cancelMove('notifications.openFailed'), MOVE_TIMEOUT_MS);
    // 취소는 응답을 기다리지 않고 바로 끝낸다.
    const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))));
    aborted.catch(() => {});
    let sentAt = Date.now();
    const ask = () => {
      sentAt = Date.now();
      return Promise.race([notificationsApi.unreadCount(userId, { ...ctx, signal }), aborted]);
    };
    const isLate = () => Date.now() - sentAt > SLOW_MS;
    try {
      // 취소해도 읽음은 그대로 끝나게 두고, 확인만 하는 조회는 함께 취소한다.
      const confirmed = await Promise.race([readFirst(signal), aborted]);
      if (loginMark() !== mark || accountChangesRef.current !== accountChanges) {
        failure = 'notifications.moveCanceled';
        return failure;
      }
      if (!confirmed) await ask();
      // 로그인이 그대로인지 이 탭에서 비교할 수 없으면 늦은 응답을 믿지 않고 한 번 더 묻는다. 그것도 늦으면 그만둔다.
      if (!ctx.demoUser && mark === null && isLate()) {
        await ask();
        if (isLate()) failure = 'notifications.openFailed';
      }
      if (loginMark() !== mark || accountChangesRef.current !== accountChanges) failure = 'notifications.moveCanceled';
      ok = failure === null && !signal.aborted;
    } catch {
      if (!signal.aborted) failure = 'notifications.openFailed';
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', stop);
      cleanup();
      if (!ok && moveRef.current === move) cancelMove(failure);
    }
    return ok ? 'ok' : (failure ?? 'stopped');
  };

  /** 기다리다 창을 떠나거나 목록을 닫거나 다른 알림을 누르면 취소하고, 늦은 응답으로 옮기지 않는다. */
  const openTarget = async (n: AppNotification) => {
    const url = notificationUrl(n);
    if (!url) {
      cancelMove();
      if (isUnread(n)) void readOne(n.id);
      return;
    }
    const ctx = getRequestContext();
    const navigation = untilNextNavigation();
    const result = await confirmUser(ctx, async (signal) => isUnread(n) && (await readOne(n.id, signal)), navigation);
    if (result !== 'ok' || navigation?.aborted) return;
    cancelMove();
    if (!hasUnsaved() || isSamePage(url, location)) {
      // 라우터는 전환으로 옮긴다. 함께 묶지 않으면 목록만 먼저 닫혀 이전 화면이 잠깐 보인다.
      startTransition(() => {
        close();
        navigate(url);
      });
      return;
    }
    close();
    // 저장하지 않은 초안이 있으면 묻는다. 묻는 동안 계정이 바뀔 수 있어 새로 확인하고, 실패하면 초안을 둔 채 목록에서 알린다.
    confirmLeave(() => navigate(url), async (signal) => {
      const accountChanges = accountChangesRef.current;
      const result = await confirmUser(ctx, async () => false, signal);
      if (!signal.aborted && result !== 'ok' && result !== 'stopped') {
        if (accountChangesRef.current !== accountChanges) setCanceled(true);
        else {
          reopenedWithRef.current = result;
          onOpenChange(true);
        }
      }
      if (result === 'ok') cancelMove();
      return result === 'ok';
    });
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
        className="h-9 w-8 shrink-0 inline-flex flex-col gap-px items-center justify-center text-carbon-ink hover:bg-carbon-hover disabled:opacity-50"
      >
        <Bell className="w-4 h-4" aria-hidden="true" />
        {unread > 0 && (
          <span
            data-testid="notification-badge"
            aria-hidden="true"
            className="min-w-4 h-4 px-1 bg-carbon-danger text-carbon-on-fill text-[10px] leading-4 font-semibold text-center"
          >
            {badge}
          </span>
        )}
      </button>
      {canceled &&
        createPortal(
          <div
            role="alert"
            lang={locale}
            data-testid="notification-canceled"
            className="fixed right-2.5 top-14 z-30 flex w-96 max-w-[calc(100vw-1.25rem)] items-start gap-2 border border-carbon-hairline border-l-[3px] border-l-carbon-error bg-carbon-canvas px-4 py-3 text-xs text-carbon-ink"
          >
            <p className="min-w-0 flex-1 break-words">{t('notifications.moveCanceled')}</p>
            <button
              type="button"
              aria-label={t('notifications.dismiss')}
              onClick={() => {
                bellRef.current?.focus();
                setCanceled(false);
              }}
              className="shrink-0 p-1 hover:bg-carbon-surface-2"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>,
          document.body,
        )}
      {open &&
        createPortal(
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('notifications.title')}
            lang={locale}
            data-testid="notification-drawer"
            className="fixed inset-0 z-40 flex justify-end text-carbon-ink"
          >
            <div className="flex-1 bg-carbon-scrim" aria-hidden="true" onClick={close} />
            <div
              ref={panelRef}
              tabIndex={-1}
              onFocus={(e) => {
                focusedRef.current = { element: e.target, row: e.target.closest('li') };
              }}
              className="w-96 max-w-[90vw] h-full bg-carbon-canvas border-l border-carbon-hairline-strong flex flex-col focus:outline-none"
            >
              <div className="flex items-center justify-between gap-2 border-b border-carbon-hairline bg-carbon-surface-1 px-4 py-3">
                <h2 className="text-base font-semibold">{t('notifications.title')}</h2>
                <button type="button" aria-label={t('notifications.close')} onClick={close} className="p-1.5 hover:bg-carbon-surface-2">
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-carbon-hairline px-4 py-2">
                <p role="status" className="text-xs text-carbon-ink-muted">
                  {countLabel}
                </p>
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="notification-read-all"
                  disabled={actionsBlocked || (unread === 0 && !items.some(isUnread))}
                  onClick={() => {
                    // 누른 뒤 버튼이 비활성으로 바뀌어도 초점이 목록 밖으로 빠지지 않게 한다.
                    panelRef.current?.focus();
                    void markRead(items.map((n) => n.id), (ctx) => notificationsApi.markAllRead(userId, ctx));
                  }}
                >
                  {t('notifications.readAll')}
                </Button>
              </div>
              {slow && (
                <div role="status" className="flex items-center justify-between gap-2 border-b border-carbon-hairline px-4 py-2 text-xs text-carbon-ink-muted">
                  <span>{t('notifications.opening')}</span>
                  <button
                    type="button"
                    data-testid="notification-cancel-open"
                    onClick={() => {
                      panelRef.current?.focus();
                      cancelMove();
                    }}
                    className="shrink-0 text-carbon-accent hover:underline"
                  >
                    {t('notifications.cancelOpen')}
                  </button>
                </div>
              )}
              {failure && (
                <p role="alert" className="border-b border-carbon-hairline px-4 py-2 text-xs text-carbon-error">
                  {t(failure)}
                </p>
              )}
              <div className="flex-1 overflow-y-auto">
                {(listFailed || countFailed) && (
                  <div className="px-4 py-8 text-center text-sm text-carbon-ink-muted">
                    <p role="alert">{t(listFailed ? 'notifications.loadFailed' : 'notifications.countFailed')}</p>
                    <Button
                      variant="tertiary"
                      size="sm"
                      className="mt-3"
                      disabled={checking}
                      onClick={() => {
                        panelRef.current?.focus();
                        if (countFailed) {
                          void count.reload();
                          if (countSentRef.current) countSentRef.current.panel = panelRef.current;
                        } else {
                          setListAttempt((attempt) => attempt + 1);
                          void count.reload();
                        }
                      }}
                    >
                      {t('notifications.retry')}
                    </Button>
                  </div>
                )}
                {hideList ? null : items.length === 0 ? (
                  <p className="px-4 py-8 text-center text-sm text-carbon-ink-muted">
                    {t(refreshing ? 'notifications.loading' : 'notifications.empty')}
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
                          tabIndex={-1}
                          data-testid="notification-item"
                          data-unread={fresh}
                          className={`flex items-start gap-1 border-b border-carbon-hairline border-l-[3px] ${fresh ? 'border-l-carbon-accent bg-carbon-selected' : 'border-l-transparent'}`}
                        >
                          {/* 대기 중에는 행 순서가 달라질 수 있어 읽은 표시만 남긴다. */}
                          {refreshing ? (
                            <span lang={categoryKey ? undefined : 'ko'} className="px-3 py-3 text-sm break-words">
                              {categoryKey ? t(categoryKey) : n.title}
                            </span>
                          ) : (
                            <button type="button" disabled={actionsBlocked} onClick={() => void openTarget(n)} className="flex-1 min-w-0 px-3 py-3 text-left hover:bg-carbon-hover-strong">
                              {fresh && <span className="sr-only">{t('notifications.unread')} </span>}
                              {/* 화면이 모르는 분류는 서버의 한국어 문구를 그대로 보여 준다. */}
                              <span lang={categoryKey ? undefined : 'ko'} className={`block text-sm break-words ${fresh ? 'font-semibold' : ''}`}>
                                {categoryKey ? t(categoryKey) : n.title}
                              </span>
                              <span className="mt-0.5 block text-xs text-carbon-ink-muted">
                                {targetKey && `${t(targetKey)} · `}
                                <time dateTime={n.createdAt}>{formatUtcDateTime(n.createdAt)}</time>
                              </span>
                            </button>
                          )}
                          {fresh && (
                            <button
                              type="button"
                              data-testid="notification-read"
                              disabled={actionsBlocked}
                              onClick={(e) => {
                                // 읽음 버튼은 사라지고 이동 버튼은 수 조회 중 비활성화된다.
                                e.currentTarget.closest('li')?.focus();
                                void readOne(n.id);
                              }}
                              className="shrink-0 px-2 py-3 text-xs text-carbon-accent hover:underline"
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
