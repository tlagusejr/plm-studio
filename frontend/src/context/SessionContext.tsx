import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, isAbortError, plmApi, type RequestContext } from '../api/client';
import type { Project, User } from '../api/types';

const STORAGE_KEY = 'plm_studio_demo_user';

export interface SessionContextValue {
  demoUsers: User[];
  demoAvailable: boolean;
  demoLoading: boolean;
  currentLogin: string;
  currentUser: User | null;
  meLoading: boolean;
  meError: ApiError | null;
  sessionEpoch: number;
  projects: Project[];
  refreshProjects: () => Promise<Project[]>;
  switchUser: (login: string) => void;
  getRequestContext: () => RequestContext;
  getProjectVersion: (projectId: string) => number | undefined;
  setProjectVersion: (projectId: string, version: number) => void;
  userDisplayName: (userId: string | null | undefined) => string;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function readInitialLogin(): string {
  try {
    const saved = window.sessionStorage.getItem(STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim().toLowerCase();
  } catch {
    // ignore storage errors
  }
  return 'pm';
}

export const SessionProvider: React.FC<{ children: React.ReactNode; initialLogin?: string }> = ({
  children,
  initialLogin,
}) => {
  const [demoUsers, setDemoUsers] = useState<User[]>([]);
  const [demoAvailable, setDemoAvailable] = useState<boolean>(true);
  const [demoLoading, setDemoLoading] = useState<boolean>(true);
  const [currentLogin, setCurrentLogin] = useState<string>(() => initialLogin ?? readInitialLogin());
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [meLoading, setMeLoading] = useState<boolean>(true);
  const [meError, setMeError] = useState<ApiError | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState<number>(0);
  const [projects, setProjects] = useState<Project[]>([]);

  const abortControllerRef = useRef<AbortController>(new AbortController());
  const epochRef = useRef<number>(0);
  const versionsRef = useRef<Record<string, number>>({});
  const loginRef = useRef<string>(currentLogin);

  loginRef.current = currentLogin;

  const getRequestContext = useCallback((): RequestContext => {
    return {
      demoUser: loginRef.current,
      signal: abortControllerRef.current.signal,
    };
  }, []);

  const setProjectVersion = useCallback((projectId: string, version: number) => {
    versionsRef.current[projectId] = version;
  }, []);

  const getProjectVersion = useCallback((projectId: string): number | undefined => {
    return versionsRef.current[projectId];
  }, []);

  // Load demo users once on mount
  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    setDemoLoading(true);

    plmApi
      .listDemoUsers(ctrl.signal)
      .then((res) => {
        if (!active) return;
        setDemoAvailable(true);
        setDemoUsers(res.items);
        if (res.items.length > 0 && !res.items.some((u) => u.login.toLowerCase() === loginRef.current.toLowerCase())) {
          const fallback = res.items.find((u) => u.login === 'pm')?.login ?? res.items[0].login;
          loginRef.current = fallback;
          setCurrentLogin(fallback);
        }
      })
      .catch((err) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          setDemoAvailable(false);
          setDemoUsers([]);
        }
      })
      .finally(() => {
        if (active) setDemoLoading(false);
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, []);

  const refreshProjects = useCallback(async (): Promise<Project[]> => {
    const epoch = epochRef.current;
    const ctx = getRequestContext();
    try {
      const res = await plmApi.listProjects(ctx);
      if (epochRef.current !== epoch) return [];
      setProjects(res.items);
      for (const p of res.items) {
        versionsRef.current[p.id] = p.projectVersion;
      }
      return res.items;
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== epoch) return [];
      return [];
    }
  }, [getRequestContext]);

  // Fetch /me and project list whenever currentLogin or sessionEpoch changes
  useEffect(() => {
    const epoch = epochRef.current;
    const ctx = getRequestContext();
    setMeLoading(true);
    setMeError(null);

    plmApi
      .getMe(ctx)
      .then((user) => {
        if (epochRef.current !== epoch) return;
        setCurrentUser(user);
        setMeError(null);
      })
      .catch((err) => {
        if (isAbortError(err) || epochRef.current !== epoch) return;
        setCurrentUser(null);
        setMeError(err instanceof ApiError ? err : new ApiError(500, { code: 'INTERNAL_ERROR', message: String(err), traceId: '', violations: [] }));
      })
      .finally(() => {
        if (epochRef.current === epoch) {
          setMeLoading(false);
        }
      });

    void refreshProjects();
  }, [currentLogin, sessionEpoch, getRequestContext, refreshProjects]);

  const switchUser = useCallback((nextLogin: string) => {
    const normalized = nextLogin.trim().toLowerCase();
    // 1. Cancel all in-flight requests from the previous user
    abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();

    // 2. Advance epoch so any late-resolving promises are discarded and modals/editors unmount
    epochRef.current += 1;

    // 3. Clear cached versions and project list immediately
    versionsRef.current = {};
    setProjects([]);
    setCurrentUser(null);
    setMeError(null);

    // 4. Persist to sessionStorage
    try {
      window.sessionStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // ignore
    }

    loginRef.current = normalized;
    setCurrentLogin(normalized);
    setSessionEpoch(epochRef.current);
  }, []);

  const userDisplayName = useCallback(
    (userId: string | null | undefined): string => {
      if (!userId) return '미배정';
      const found = demoUsers.find((u) => u.id === userId);
      if (found) return `${found.displayName} (${found.login})`;
      if (currentUser && currentUser.id === userId) return `${currentUser.displayName} (${currentUser.login})`;
      return userId.slice(0, 8);
    },
    [demoUsers, currentUser],
  );

  const value = useMemo<SessionContextValue>(
    () => ({
      demoUsers,
      demoAvailable,
      demoLoading,
      currentLogin,
      currentUser,
      meLoading,
      meError,
      sessionEpoch,
      projects,
      refreshProjects,
      switchUser,
      getRequestContext,
      getProjectVersion,
      setProjectVersion,
      userDisplayName,
    }),
    [
      demoUsers,
      demoAvailable,
      demoLoading,
      currentLogin,
      currentUser,
      meLoading,
      meError,
      sessionEpoch,
      projects,
      refreshProjects,
      switchUser,
      getRequestContext,
      getProjectVersion,
      setProjectVersion,
      userDisplayName,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
};

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
