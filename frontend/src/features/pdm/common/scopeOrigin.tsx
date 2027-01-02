import React, { createContext, useCallback, useContext, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { useLocation } from 'react-router-dom';
import { useSession } from '../../../context/SessionContext';

interface Origins {
  session: string;
  /** 방문 기록 항목 → 그 항목의 선택이 열린 범위 id. 대상의 내용이나 초안은 담지 않는다. */
  scopes: Map<string, string>;
}

const ScopeOrigins = createContext<MutableRefObject<Origins> | null>(null);

function useSessionKey(): string {
  const { currentLogin, sessionEpoch } = useSession();
  return JSON.stringify([currentLogin, sessionEpoch]);
}

/**
 * 범위를 적지 않은 주소의 선택이 어느 범위에서 열렸는지를 화면을 옮겨 다니는 동안 기억한다.
 * 메모리에만 두므로 새로고침하면 사라지고, 사용자나 세션이 바뀌면 비운다.
 */
export const ScopeOriginsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const session = useSessionKey();
  const origins = useRef<Origins>({ session, scopes: new Map() });
  useLayoutEffect(() => {
    if (origins.current.session !== session) origins.current = { session, scopes: new Map() };
  }, [session]);
  return <ScopeOrigins.Provider value={origins}>{children}</ScopeOrigins.Provider>;
};

/** 지금 방문 기록 항목의 원래 범위. Provider 없이 쓰면 그 화면이 떠 있는 동안만 기억한다. */
export function useScopeOrigin() {
  const session = useSessionKey();
  const { key, pathname, search } = useLocation();
  const entry = JSON.stringify([key, pathname, search]);
  const own = useRef<Origins>({ session, scopes: new Map() });
  const origins = useContext(ScopeOrigins) ?? own;

  /** 처음 열린 범위만 남긴다. */
  const remember = useCallback(
    (scopeId: string) => {
      if (origins.current.session !== session) origins.current = { session, scopes: new Map() };
      if (!origins.current.scopes.has(entry)) origins.current.scopes.set(entry, scopeId);
    },
    [origins, session, entry],
  );

  return { origin: origins.current.session === session ? origins.current.scopes.get(entry) : undefined, remember };
}
