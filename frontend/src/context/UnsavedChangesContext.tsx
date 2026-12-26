import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPath, UNSAFE_NavigationContext as NavigationContext, useLocation, type To } from 'react-router-dom';
import { Button, Modal } from '../components/CarbonUI';
import { useI18n } from '../i18n/I18nContext';

interface UnsavedEntry {
  discard: () => void;
  /** true일 때만 대기 중인 확인 창을 닫고 자동 이동한다. 실패·편집 불가 전환 시 false로 막는다. */
  canAutoLeave?: () => boolean;
}

export interface UnsavedChanges {
  /** 저장하지 않은 변경이 없으면 바로 실행하고, 있으면 "버리고 이동"을 골랐을 때만 실행한다. */
  confirmLeave: (action: () => void) => void;
  /** 응답을 받은 뒤 화면이 스스로 옮길 때 쓴다. 변경이 있으면 묻지 않고 그대로 머문다. */
  hasUnsaved: () => boolean;
  register: (entry: UnsavedEntry) => () => void;
}

const UnsavedChangesContext = createContext<UnsavedChanges>({
  confirmLeave: (action) => action(),
  hasUnsaved: () => false,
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
  const pendingRef = useRef<(() => void) | null>(null);
  const [asking, setAsking] = useState(false);

  const setPending = useCallback((action: (() => void) | null) => {
    pendingRef.current = action;
    setAsking(action !== null);
  }, []);

  const hasUnsaved = useCallback(() => entriesRef.current.size > 0, []);

  const confirmLeave = useCallback(
    (action: () => void) => {
      if (hasUnsaved()) setPending(action);
      else action();
    },
    [hasUnsaved, setPending],
  );

  const register = useCallback(
    (entry: UnsavedEntry) => {
      entriesRef.current.add(entry);
      return () => {
        entriesRef.current.delete(entry);
        const action = pendingRef.current;
        if (!action || hasUnsaved()) return;
        // 묻는 동안 앞서 보낸 저장이 끝났다. 실패하거나 편집 불가가 된 경우에는 안내를 볼 수 있게 확인 창만 닫는다.
        setPending(null);
        if (entry.canAutoLeave?.() !== false) action();
      };
    },
    [hasUnsaved, setPending],
  );

  const leave = () => {
    const action = pendingRef.current;
    const entries = [...entriesRef.current];
    entriesRef.current.clear();
    setPending(null);
    for (const entry of entries) entry.discard();
    action?.();
  };

  /** 지금 화면의 주소와 기록 순번. */
  const homeRef = useRef<{ key: string; index: number | null }>({ key: '', index: null });
  useLayoutEffect(() => {
    homeRef.current = { key: pageKey(createPath(location)), index: historyIndex() };
  }, [location]);

  const guardedNavigation = useMemo(() => {
    const { navigator } = navigation;
    const guard = (to: To, move: () => void) => {
      if (pageKey(navigator.createHref(to)) === homeRef.current.key) move();
      else confirmLeave(move);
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
  }, [navigation, confirmLeave]);

  useLayoutEffect(() => {
    /** 되돌리는 중인 뒤로 가기의 목적지. */
    let blocked: number | null = null;
    // 브라우저는 주소를 바꾼 뒤에 알린다. 라우터가 듣기 전에 멈추고, 원래 주소로 돌아온 뒤에 묻는다.
    const onPopState = (e: PopStateEvent) => {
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
  }, [confirmLeave, hasUnsaved]);

  const value = useMemo(() => ({ confirmLeave, hasUnsaved, register }), [confirmLeave, hasUnsaved, register]);

  return (
    <UnsavedChangesContext.Provider value={value}>
      <NavigationContext.Provider value={guardedNavigation}>{children}</NavigationContext.Provider>
      <UnsavedChangesModal open={asking} onStay={() => setPending(null)} onLeave={leave} />
    </UnsavedChangesContext.Provider>
  );
};

const UnsavedChangesModal: React.FC<{ open: boolean; onStay: () => void; onLeave: () => void }> = ({
  open,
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
        <p className="text-sm text-[#161616]">{t('unsaved.body')}</p>
        <div ref={actionsRef} className="flex flex-wrap justify-end gap-2">
          <Button variant="tertiary" size="md" data-testid="unsaved-stay-btn" onClick={onStay}>
            {t('unsaved.stay')}
          </Button>
          <Button variant="danger" size="md" data-testid="unsaved-leave-btn" onClick={onLeave}>
            {t('unsaved.leave')}
          </Button>
        </div>
      </Modal>
    </div>
  );
};
