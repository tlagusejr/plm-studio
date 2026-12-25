import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { authApi, type AuthUser } from '../api/auth';
import { ApiError, isAbortError, plmApi, toApiError, type RequestContext } from '../api/client';
import type { Project, User, UserList } from '../api/types';

const STORAGE_KEY = 'plm_studio_demo_user';

export interface SessionContextValue {
  demoUsers: User[];
  demoAvailable: boolean;
  demoLoading: boolean;
  /** 초기 데모 모드 판별이 끝났는지 여부. */
  authModeReady: boolean;
  /** 전환 목록과 비활성 사용자의 이름을 다시 읽는다. 실패하면 기존 목록을 두고 false를 준다. */
  refreshDemoUsers: () => Promise<boolean>;
  currentLogin: string;
  currentUser: User | null;
  mustChangePassword: boolean;
  meLoading: boolean;
  meError: ApiError | null;
  /** 지금 사용자의 역할과 프로젝트 목록을 다시 읽는다. */
  refreshMe: () => void;
  sessionEpoch: number;
  projects: Project[];
  refreshProjects: () => Promise<Project[]>;
  switchUser: (login: string) => void;
  loginWithPassword: (login: string, password: string) => Promise<AuthUser>;
  logout: () => Promise<void>;
  markPasswordChanged: (updatedUser?: AuthUser) => void;
  getRequestContext: () => RequestContext;
  userDisplayName: (userId: string | null | undefined) => string;
  /** 비활성으로 확인된 사용자인지. 서버가 비활성 목록을 주지 않으면 아무도 비활성으로 보지 않는다. */
  isInactiveUser: (userId: string) => boolean;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function readSavedLogin(): string | null {
  try {
    const saved = window.sessionStorage.getItem(STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim().toLowerCase();
  } catch {
    // ignore storage errors
  }
  return null;
}

export const SessionProvider: React.FC<{ children: React.ReactNode; initialLogin?: string }> = ({
  children,
  initialLogin,
}) => {
  const [demoUsers, setDemoUsers] = useState<User[]>([]);
  const [inactiveUsers, setInactiveUsers] = useState<User[]>([]);
  const [demoAvailable, setDemoAvailable] = useState<boolean>(true);
  const [demoLoading, setDemoLoading] = useState<boolean>(true);
  const [authModeReady, setAuthModeReady] = useState<boolean>(initialLogin !== undefined);
  const [{ initial: resolvedInitialLogin, fromStorage }] = useState(() => {
    if (initialLogin !== undefined) return { initial: initialLogin, fromStorage: false };
    const saved = readSavedLogin();
    return { initial: saved ?? 'pm', fromStorage: saved !== null };
  });
  const [currentLogin, setCurrentLogin] = useState<string>(resolvedInitialLogin);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [mustChangePassword, setMustChangePassword] = useState<boolean>(false);
  const [meLoading, setMeLoading] = useState<boolean>(true);
  const [meError, setMeError] = useState<ApiError | null>(null);
  const [meReadCount, setMeReadCount] = useState<number>(0);
  const [sessionEpoch, setSessionEpoch] = useState<number>(0);
  const [projects, setProjects] = useState<Project[]>([]);

  const abortControllerRef = useRef<AbortController>(new AbortController());
  const epochRef = useRef<number>(0);
  const loginRef = useRef<string>(currentLogin);
  const demoAvailableRef = useRef<boolean>(true);
  const hasExplicitLoginRef = useRef<boolean>(fromStorage);
  const demoRequestRef = useRef<number>(0);
  const demoAppliedRef = useRef<number>(0);
  const skipNextAuthFetchRef = useRef<boolean>(false);

  loginRef.current = currentLogin;
  demoAvailableRef.current = demoAvailable;

  const getRequestContext = useCallback((): RequestContext => {
    return {
      demoUser: demoAvailableRef.current ? loginRef.current : undefined,
      signal: abortControllerRef.current.signal,
    };
  }, []);

  /** 늦게 온 이전 목록이 나중에 읽은 목록을 덮지 않게 한다. */
  const applyDemoUsers = useCallback((request: number, list: UserList) => {
    if (request < demoAppliedRef.current) return;
    demoAppliedRef.current = request;
    demoAvailableRef.current = true;
    setDemoAvailable(true);
    setDemoUsers(list.items);
    setInactiveUsers(list.inactiveItems ?? []);
  }, []);

  const refreshDemoUsers = useCallback(async (): Promise<boolean> => {
    const request = ++demoRequestRef.current;
    try {
      applyDemoUsers(request, await plmApi.listDemoUsers());
      return true;
    } catch {
      return false;
    }
  }, [applyDemoUsers]);

  // Load demo users once on mount to detect whether demo mode is enabled
  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    const request = ++demoRequestRef.current;
    setDemoLoading(true);

    plmApi
      .listDemoUsers(ctrl.signal)
      .then((res) => {
        if (!active) return;
        applyDemoUsers(request, res);
        // sessionStorage에 명시적으로 저장된 로그인(비활성화된 사용자 등)은 조용히 pm으로 바꾸지 않고 유지한다.
        if (
          !hasExplicitLoginRef.current &&
          res.items.length > 0 &&
          !res.items.some((u) => u.login.toLowerCase() === loginRef.current.toLowerCase())
        ) {
          const fallback = res.items.find((u) => u.login === 'pm')?.login ?? res.items[0].login;
          loginRef.current = fallback;
          setCurrentLogin(fallback);
        }
      })
      .catch((err) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          demoAvailableRef.current = false;
          setDemoAvailable(false);
          setDemoUsers([]);
        }
      })
      .finally(() => {
        if (active) {
          setDemoLoading(false);
          setAuthModeReady(true);
        }
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [applyDemoUsers]);

  const refreshProjects = useCallback(async (): Promise<Project[]> => {
    const epoch = epochRef.current;
    const ctx = getRequestContext();
    try {
      const res = await plmApi.listProjects(ctx);
      if (epochRef.current !== epoch) return [];
      setProjects(res.items);
      return res.items;
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== epoch) return [];
      return [];
    }
  }, [getRequestContext]);

  // Fetch /me (demo mode) or /auth/me (real auth mode) after auth mode is ready
  useEffect(() => {
    if (!authModeReady) return;

    if (!demoAvailable) {
      if (skipNextAuthFetchRef.current) {
        skipNextAuthFetchRef.current = false;
        return;
      }
      const epoch = epochRef.current;
      const signal = abortControllerRef.current.signal;
      setMeLoading(true);
      setMeError(null);

      authApi
        .getMe(signal)
        .then((user) => {
          if (epochRef.current !== epoch) return;
          loginRef.current = user.login;
          setCurrentLogin(user.login);
          setCurrentUser(user);
          setMustChangePassword(Boolean(user.mustChangePassword));
          setMeError(null);
          void refreshProjects();
        })
        .catch((err) => {
          if (isAbortError(err) || epochRef.current !== epoch) return;
          setCurrentUser(null);
          setMustChangePassword(false);
          setProjects([]);
          const apiErr = toApiError(err);
          setMeError(apiErr.status === 401 ? null : apiErr);
        })
        .finally(() => {
          if (epochRef.current === epoch) {
            setMeLoading(false);
          }
        });
      return;
    }

    const epoch = epochRef.current;
    const ctx = getRequestContext();
    setMeLoading(true);
    setMeError(null);

    plmApi
      .getMe(ctx)
      .then((user) => {
        if (epochRef.current !== epoch) return;
        setCurrentUser(user);
        setMustChangePassword(false);
        setMeError(null);
      })
      .catch((err) => {
        if (isAbortError(err) || epochRef.current !== epoch) return;
        setCurrentUser(null);
        setMustChangePassword(false);
        setMeError(toApiError(err));
      })
      .finally(() => {
        if (epochRef.current === epoch) {
          setMeLoading(false);
        }
      });

    void refreshProjects();
  }, [authModeReady, demoAvailable, currentLogin, sessionEpoch, meReadCount, getRequestContext, refreshProjects]);

  const refreshMe = useCallback(() => {
    skipNextAuthFetchRef.current = false;
    setMeReadCount((n) => n + 1);
  }, []);

  const switchUser = useCallback((nextLogin: string) => {
    const normalized = nextLogin.trim().toLowerCase();
    // 1. Cancel all in-flight requests from the previous user
    abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();

    // 2. Advance epoch so any late-resolving promises are discarded and modals/editors unmount
    epochRef.current += 1;

    // 3. Clear cached project list & user immediately
    setProjects([]);
    setCurrentUser(null);
    setMustChangePassword(false);
    setMeError(null);

    // 4. Persist to sessionStorage
    try {
      window.sessionStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // ignore
    }

    hasExplicitLoginRef.current = true;
    loginRef.current = normalized;
    setCurrentLogin(normalized);
    setSessionEpoch(epochRef.current);
  }, []);

  const loginWithPassword = useCallback(
    async (login: string, password: string): Promise<AuthUser> => {
      const user = await authApi.login({ login, password });
      abortControllerRef.current.abort();
      abortControllerRef.current = new AbortController();
      epochRef.current += 1;
      skipNextAuthFetchRef.current = true;
      loginRef.current = user.login;
      setCurrentLogin(user.login);
      setCurrentUser(user);
      setMustChangePassword(Boolean(user.mustChangePassword));
      setMeError(null);
      setMeLoading(false);
      setSessionEpoch(epochRef.current);
      void refreshProjects();
      return user;
    },
    [refreshProjects],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await authApi.logout();
    } catch {
      // 이미 만료된 세션이어도 클라이언트 상태를 정리한다.
    }
    abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();
    epochRef.current += 1;
    skipNextAuthFetchRef.current = true;
    setProjects([]);
    setCurrentUser(null);
    setMustChangePassword(false);
    setMeError(null);
    setMeLoading(false);
    setSessionEpoch(epochRef.current);
  }, []);

  const markPasswordChanged = useCallback((updatedUser?: AuthUser) => {
    setMustChangePassword(false);
    if (updatedUser) {
      setCurrentUser(updatedUser);
    }
  }, []);

  const userDisplayName = useCallback(
    (userId: string | null | undefined): string => {
      if (!userId) return '미배정';
      const found = demoUsers.find((u) => u.id === userId) ?? inactiveUsers.find((u) => u.id === userId);
      if (found) return `${found.displayName} (${found.login})`;
      if (currentUser && currentUser.id === userId) return `${currentUser.displayName} (${currentUser.login})`;
      return userId.slice(0, 8);
    },
    [demoUsers, inactiveUsers, currentUser],
  );

  const isInactiveUser = useCallback((userId: string) => inactiveUsers.some((u) => u.id === userId), [inactiveUsers]);

  const value = useMemo<SessionContextValue>(
    () => ({
      demoUsers,
      demoAvailable,
      demoLoading,
      authModeReady,
      refreshDemoUsers,
      currentLogin,
      currentUser,
      mustChangePassword,
      meLoading,
      meError,
      refreshMe,
      sessionEpoch,
      projects,
      refreshProjects,
      switchUser,
      loginWithPassword,
      logout,
      markPasswordChanged,
      getRequestContext,
      userDisplayName,
      isInactiveUser,
    }),
    [
      demoUsers,
      demoAvailable,
      demoLoading,
      authModeReady,
      refreshDemoUsers,
      currentLogin,
      currentUser,
      mustChangePassword,
      meLoading,
      meError,
      refreshMe,
      sessionEpoch,
      projects,
      refreshProjects,
      switchUser,
      loginWithPassword,
      logout,
      markPasswordChanged,
      getRequestContext,
      userDisplayName,
      isInactiveUser,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
};

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
