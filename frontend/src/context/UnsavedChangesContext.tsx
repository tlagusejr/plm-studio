import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPath, UNSAFE_NavigationContext as NavigationContext, useLocation, type To } from 'react-router-dom';
import { Button, Modal } from '../components/CarbonUI';
import { useI18n } from '../i18n/I18nContext';

interface UnsavedEntry {
  discard: () => void;
  /** true일 때만 대기 중인 확인 창을 닫고 자동 이동한다. 실패·편집 불가 전환 시 false로 막는다. */
  canAutoLeave?: () => boolean;
}

/** 옮겨도 되는지 확인한다. 취소되거나 다른 이동으로 바뀌면 signal이 끊긴다. */
type VerifyLeave = (signal: AbortSignal) => Promise<boolean>;

interface PendingLeave {
  action: () => void;
  verify?: VerifyLeave;
  /** 확인하는 동안에만 있다. */
  checking?: AbortController;
}

export interface UnsavedChanges {
  /**
   * 저장하지 않은 변경이 없으면 바로 실행하고, 있으면 "버리고 이동"을 골랐을 때만 실행한다.
   *
   * verify를 주면 고른 뒤에 확인하고, 성공했을 때만 초안을 버리고 실행한다. 그 전까지 초안은 그대로다.
   */
  confirmLeave: (action: () => void, verify?: VerifyLeave) => void;
  /** 응답을 받은 뒤 화면이 스스로 옮길 때 쓴다. 변경이 있으면 묻지 않고 그대로 머문다. */
  hasUnsaved: () => boolean;
  /** 알림이 이동을 요청하기 전에 다른 이동이 시작되면 확인을 중단한다. */
  untilNextNavigation: () => AbortSignal | undefined;
  register: (entry: UnsavedEntry) => () => void;
}

const UnsavedChangesContext = createContext<UnsavedChanges>({
  confirmLeave: (action) => action(),
  hasUnsaved: () => false,
  untilNextNavigation: () => undefined,
  register: () => () => {},
});

export const useUnsavedChanges = () => useContext(UnsavedChangesContext);

/** 편집 중인 초안을 알린다. 새로고침과 탭 닫기는 브라우저의 기본 확인을 쓴다. */
export function useUnsavedGuard(dirty: boolean, discard: () => void, canAutoLeave = true): void {
  const { register } = useUnsavedChanges();
  const discardRef = useRef(discard);
  discardRef.current = discard;
  const canAutoLeaveRef = useRef(canAutoLeave);
  canAutoLeaveRef.current = canAutoLeave;

  useLayoutEffect(() => {
    if (!dirty) return undefined;
    const unregister = register({
      discard: () => discardRef.current(),
      canAutoLeave: () => canAutoLeaveRef.current,
    });
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // preventDefault만으로는 묻지 않는 브라우저가 있다.
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      unregister();
    };
  }, [dirty, register]);
}

/** 목록 검색어는 편집 중인 대상을 바꾸지 않으므로 빼고 비교한다. */
function pageKey(path: string): string {
  const url = new URL(path, 'http://localhost');
  url.searchParams.delete('q');
  url.searchParams.sort();
  return `${url.pathname}?${url.searchParams}`;
}

/** react-router가 기록 항목마다 적어 두는 순번. */
const historyIndex = (): number | null => window.history.state?.idx ?? null;

/**
 * 저장하지 않은 변경이 있을 때 화면 이동을 멈추고 묻는다.
 *
 * useBlocker는 데이터 라우터에서만 되므로, 라우터는 그대로 두고 그 아래에서 이동 함수와 뒤로 가기를 가로챈다.
 */
export const UnsavedChangesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigation = useContext(NavigationContext);
  const location = useLocation();
  const entriesRef = useRef(new Set<UnsavedEntry>());
  const pendingRef = useRef<PendingLeave | null>(null);
  const [asking, setAsking] = useState(false);
  const [checking, setChecking] = useState(false);

  const setPending = useCallback((pending: PendingLeave | null) => {
    pendingRef.current?.checking?.abort();
    pendingRef.current = pending;
    setAsking(pending !== null);
    setChecking(false);
  }, []);

  const hasUnsaved = useCallback(() => entriesRef.current.size > 0, []);

  const navigationRef = useRef<AbortController | null>(null);
  const untilNextNavigation = useCallback(() => {
    navigationRef.current ??= new AbortController();
    return navigationRef.current.signal;
  }, []);
  const supersede = useCallback(() => {
    navigationRef.current?.abort();
    navigationRef.current = null;
    if (pendingRef.current?.verify) setPending(null);
  }, [setPending]);

  const confirmLeave = useCallback(
    (action: () => void, verify?: VerifyLeave) => {
      supersede();
      if (hasUnsaved()) {
        setPending({ action, verify });
        return;
      }
      // 확인하는 동안 초안이 없어졌고 다른 이동이 먼저 일어난다.
      if (pendingRef.current) setPending(null);
      action();
    },
    [hasUnsaved, setPending, supersede],
  );

  /** 확인이 끝나면 [agreed]의 초안만 버리고 옮긴다. 그사이 취소됐거나 다른 이동으로 바뀌었으면 아무것도 하지 않는다. */
  const verifyThenLeave = useCallback(
    async (pending: PendingLeave, verify: VerifyLeave, agreed: UnsavedEntry[]) => {
      if (pending.checking) return;
      const controller = new AbortController();
      pending.checking = controller;
      setChecking(true);
      const ok = await verify(controller.signal).catch(() => false);
      if (pendingRef.current !== pending || controller.signal.aborted) return;
      if (ok && [...entriesRef.current].some((entry) => !agreed.includes(entry))) {
        // 버리겠다고 하지 않은 초안이 생겼으면 다시 묻는다.
        pending.checking = undefined;
        setChecking(false);
        return;
      }
      setPending(null);
      if (!ok) return;
      const entries = [...entriesRef.current];
      entriesRef.current.clear();
      for (const entry of entries) entry.discard();
      pending.action();
    },
    [setPending],
  );

  const register = useCallback(
    (entry: UnsavedEntry) => {
      entriesRef.current.add(entry);
      return () => {
        entriesRef.current.delete(entry);
        const pending = pendingRef.current;
        if (!pending || hasUnsaved()) return;
        if (pending.verify && entry.canAutoLeave?.() !== false) {
          void verifyThenLeave(pending, pending.verify, []);
          return;
        }
        // 묻는 동안 앞서 보낸 저장이 끝났다. 실패하거나 편집 불가가 된 경우에는 안내를 볼 수 있게 확인 창만 닫는다.
        setPending(null);
        if (entry.canAutoLeave?.() !== false) pending.action();
      };
    },
    [hasUnsaved, setPending, verifyThenLeave],
  );

  const leave = () => {
    const pending = pendingRef.current;
    const entries = [...entriesRef.current];
    if (pending?.verify) {
      void verifyThenLeave(pending, pending.verify, entries);
      return;
    }
    entriesRef.current.clear();
    setPending(null);
    for (const entry of entries) entry.discard();
    pending?.action();
  };

  /** 지금 화면의 주소와 기록 순번. */
  const homeRef = useRef<{ key: string; index: number | null }>({ key: '', index: null });
  useLayoutEffect(() => {
    const key = pageKey(createPath(location));
    // 확인하는 동안 다른 화면으로 옮겨 갔으면 늦은 확인으로 다시 옮기지 않는다.
    if (key !== homeRef.current.key && pendingRef.current?.checking) setPending(null);
    homeRef.current = { key, index: historyIndex() };
  }, [location, setPending]);

  const guardedNavigation = useMemo(() => {
    const { navigator } = navigation;
    const guard = (to: To, move: () => void) => {
      if (pageKey(navigator.createHref(to)) === homeRef.current.key) {
        supersede();
        move();
      } else confirmLeave(move);
    };
    return {
      ...navigation,
      navigator: {
        ...navigator,
        push: (...args: Parameters<typeof navigator.push>) => guard(args[0], () => navigator.push(...args)),
        replace: (...args: Parameters<typeof navigator.replace>) => guard(args[0], () => navigator.replace(...args)),
        go: (delta: number) => confirmLeave(() => navigator.go(delta)),
      },
    };
  }, [navigation, confirmLeave, supersede]);

  useLayoutEffect(() => {
    /** 되돌리는 중인 뒤로 가기의 목적지. */
    let blocked: number | null = null;
    // 브라우저는 주소를 바꾼 뒤에 알린다. 라우터가 듣기 전에 멈추고, 원래 주소로 돌아온 뒤에 묻는다.
    const onPopState = (e: PopStateEvent) => {
      // 원래 기록으로 돌아온 뒤까지 기다리면 그 사이에 앞선 확인이 끝날 수 있다.
      supersede();
      const { key, index: home } = homeRef.current;
      const index = historyIndex();
      if (index === null || home === null) return;
      if (blocked !== null && index === home) {
        const target = blocked;
        blocked = null;
        e.stopImmediatePropagation();
        confirmLeave(() => window.history.go(target - home));
      } else if (blocked !== null || (hasUnsaved() && pageKey(window.location.href) !== key)) {
        blocked ??= index;
        e.stopImmediatePropagation();
        window.history.go(home - index);
      }
    };
    window.addEventListener('popstate', onPopState, { capture: true });
    return () => window.removeEventListener('popstate', onPopState, { capture: true });
  }, [confirmLeave, hasUnsaved, supersede]);

  const value = useMemo(() => ({ confirmLeave, hasUnsaved, register, untilNextNavigation }), [confirmLeave, hasUnsaved, register, untilNextNavigation]);

  return (
    <UnsavedChangesContext.Provider value={value}>
      <NavigationContext.Provider value={guardedNavigation}>{children}</NavigationContext.Provider>
      <UnsavedChangesModal open={asking} checking={checking} onStay={() => setPending(null)} onLeave={leave} />
    </UnsavedChangesContext.Provider>
  );
};

const UnsavedChangesModal: React.FC<{ open: boolean; checking: boolean; onStay: () => void; onLeave: () => void }> = ({
  open,
  checking,
  onStay,
  onLeave,
}) => {
  const { locale, t } = useI18n();
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const dialog = () => actionsRef.current?.closest('[role="dialog"]') ?? null;

  useEffect(() => {
    if (!open) return undefined;
    // Modal은 닫기 단추부터 초점을 준다. 잃을 것이 없는 "계속 편집"으로 옮긴다.
    const focusStay = () => actionsRef.current?.querySelector('button')?.focus();
    focusStay();
    // 아래에 열려 있던 창이 응답을 받아 닫히면 초점을 가져간다.
    const keepFocus = (e: FocusEvent) => {
      if (!dialog()?.contains(e.target as Node)) focusStay();
    };
    document.addEventListener('focusin', keepFocus);
    return () => document.removeEventListener('focusin', keepFocus);
  }, [open]);

  /** 다른 창 위에 떴을 때 아래 창이 같은 키를 함께 처리하지 않게 여기서 끝낸다. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onStay();
      return;
    }
    const buttons = Array.from(dialog()?.querySelectorAll('button') ?? []);
    const edge = e.shiftKey ? buttons[0] : buttons[buttons.length - 1];
    if (document.activeElement !== edge) return;
    e.preventDefault();
    (e.shiftKey ? buttons[buttons.length - 1] : buttons[0])?.focus();
  };

  return (
    <div onKeyDown={onKeyDown}>
      <Modal
        open={open}
        title={t('unsaved.title')}
        onClose={onStay}
        closeLabel={t('common.closeDialog')}
        lang={locale}
        testId="unsaved-changes-modal"
      >
        <p className="text-sm text-carbon-ink">{t('unsaved.body')}</p>
        {checking && <p role="status" className="text-xs text-carbon-ink-muted">{t('unsaved.checking')}</p>}
        <div ref={actionsRef} className="flex flex-wrap justify-end gap-2">
          <Button variant="tertiary" size="md" data-testid="unsaved-stay-btn" onClick={onStay}>
            {t('unsaved.stay')}
          </Button>
          {/* 확인하는 동안에도 초점을 잃지 않게 disabled 대신 aria-disabled를 쓴다. 다시 눌러도 한 번만 확인한다. */}
          <Button variant="danger" size="md" data-testid="unsaved-leave-btn" aria-disabled={checking || undefined} onClick={onLeave}>
            {t('unsaved.leave')}
          </Button>
        </div>
      </Modal>
    </div>
  );
};
