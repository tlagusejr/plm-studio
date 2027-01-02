import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { authApi, type AuthUser } from '../api/auth';
import {
  ApiError,
  isAbortError,
  plmApi,
  setUnauthenticatedListener,
  toApiError,
  type RequestContext,
} from '../api/client';
import type { Project, User, UserList } from '../api/types';
import { announceAccountChange } from './accountSignal';

const STORAGE_KEY = 'plm_studio_demo_user';
const SESSION_EXPIRED_MESSAGE = '세션이 만료되었거나 종료되었습니다. 다시 로그인해 주세요.';
const LOGOUT_FAILED_MESSAGE = '로그아웃하지 못했습니다. 다시 시도하세요.';

/** 프로젝트 목록을 읽은 상태. 한 번 읽은 목록을 다시 읽는 동안에는 ready로 둔다. */
export type ProjectsStatus = 'loading' | 'ready' | 'error';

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
  authNotice: string | null;
  clearAuthNotice: () => void;
  meLoading: boolean;
  meError: ApiError | null;
  /** 지금 사용자의 역할과 프로젝트 목록을 다시 읽는다. */
  refreshMe: () => void;
  sessionEpoch: number;
  /** 읽지 못했을 때도 비어 있다. 없다고 말하기 전에 projectsStatus를 본다. */
  projects: Project[];
  projectsStatus: ProjectsStatus;
  /** projectsStatus가 error일 때의 까닭. 앞서 읽은 projects는 남아 있을 수 있다. */
  projectsError: ApiError | null;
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

const PROJECTS_UNREAD: { status: ProjectsStatus; error: ApiError | null } = { status: 'loading', error: null };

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
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [meLoading, setMeLoading] = useState<boolean>(true);
  const [meError, setMeError] = useState<ApiError | null>(null);
  const [meReadCount, setMeReadCount] = useState<number>(0);
  const [sessionEpoch, setSessionEpoch] = useState<number>(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsRead, setProjectsRead] = useState(PROJECTS_UNREAD);

  const abortControllerRef = useRef<AbortController>(new AbortController());
  const epochRef = useRef<number>(0);
  const loginRef = useRef<string>(currentLogin);
  const currentUserRef = useRef<User | null>(null);
  const demoAvailableRef = useRef<boolean>(true);
  const hasExplicitLoginRef = useRef<boolean>(fromStorage);
  const projectsRequestRef = useRef<number>(0);
  const demoRequestRef = useRef<number>(0);
  const demoAppliedRef = useRef<number>(0);
  const skipNextAuthFetchRef = useRef<boolean>(false);

  loginRef.current = currentLogin;
  currentUserRef.current = currentUser;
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

  const applyAuthUsers = useCallback((request: number, list: UserList) => {
    if (request < demoAppliedRef.current) return;
    demoAppliedRef.current = request;
    setDemoUsers(list.items);
    setInactiveUsers(list.inactiveItems ?? []);
  }, []);

  const refreshDemoUsers = useCallback(async (): Promise<boolean> => {
    const request = ++demoRequestRef.current;
    try {
      if (demoAvailableRef.current) {
        applyDemoUsers(request, await plmApi.listDemoUsers());
      } else {
        applyAuthUsers(request, await authApi.listUsers(abortControllerRef.current.signal));
      }
      return true;
    } catch {
      return false;
    }
  }, [applyDemoUsers, applyAuthUsers]);

  // 실로그인 모드에서 사용 중 보호 API가 401을 받으면 즉시 세션을 비우고 LoginPage로 전환한다.
  useEffect(() => {
    setUnauthenticatedListener((path) => {
      if (demoAvailableRef.current) return;
      if (path === '/auth/login' || path === '/auth/logout' || path === '/auth/me') return;
      if (!currentUserRef.current) return;

      abortControllerRef.current.abort();
      abortControllerRef.current = new AbortController();
      epochRef.current += 1;
      skipNextAuthFetchRef.current = true;
      currentUserRef.current = null;
      setCurrentUser(null);
      setMustChangePassword(false);
      setProjects([]);
      setProjectsRead(PROJECTS_UNREAD);
      setDemoUsers([]);
      setInactiveUsers([]);
      setMeError(null);
      setMeLoading(false);
      setAuthNotice(SESSION_EXPIRED_MESSAGE);
      setSessionEpoch(epochRef.current);
    });
    return () => setUnauthenticatedListener(null);
  }, []);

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
    const request = ++projectsRequestRef.current;
    const ctx = getRequestContext();
    setProjectsRead((prev) => (prev.status === 'ready' ? prev : PROJECTS_UNREAD));
    try {
      const res = await plmApi.listProjects(ctx);
      if (epochRef.current !== epoch) return [];
      setProjects(res.items);
      setProjectsRead({ status: 'ready', error: null });
      return res.items;
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== epoch) return [];
      // 뒤에 보낸 조회가 있으면 그 결과로 정한다.
      if (projectsRequestRef.current === request) setProjectsRead({ status: 'error', error: toApiError(err) });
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
          currentUserRef.current = user;
          setCurrentLogin(user.login);
          setCurrentUser(user);
          setMustChangePassword(Boolean(user.mustChangePassword));
          setMeError(null);
          void refreshProjects();
          void refreshDemoUsers();
        })
        .catch((err) => {
          if (isAbortError(err) || epochRef.current !== epoch) return;
          const hadUser = currentUserRef.current !== null;
          currentUserRef.current = null;
          setCurrentUser(null);
          setMustChangePassword(false);
          setProjects([]);
          setProjectsRead(PROJECTS_UNREAD);
          setDemoUsers([]);
          setInactiveUsers([]);
          const apiErr = toApiError(err);
          if (apiErr.status === 401) {
            setMeError(null);
            if (hadUser) {
              setAuthNotice(SESSION_EXPIRED_MESSAGE);
            }
          } else {
            setMeError(apiErr);
          }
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
        currentUserRef.current = user;
        setCurrentUser(user);
        setMustChangePassword(false);
        setMeError(null);
      })
      .catch((err) => {
        if (isAbortError(err) || epochRef.current !== epoch) return;
        currentUserRef.current = null;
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
  }, [authModeReady, demoAvailable, currentLogin, sessionEpoch, meReadCount, getRequestContext, refreshProjects, refreshDemoUsers]);

  const refreshMe = useCallback(() => {
    skipNextAuthFetchRef.current = false;
    setMeReadCount((n) => n + 1);
  }, []);

  const clearAuthNotice = useCallback(() => setAuthNotice(null), []);

  const switchUser = useCallback((nextLogin: string) => {
    const normalized = nextLogin.trim().toLowerCase();
    // 1. Cancel all in-flight requests from the previous user
    abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();

    // 2. Advance epoch so any late-resolving promises are discarded and modals/editors unmount
    epochRef.current += 1;

    // 3. Clear cached project list & user immediately
    currentUserRef.current = null;
    setProjects([]);
    setProjectsRead(PROJECTS_UNREAD);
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
      announceAccountChange();
      abortControllerRef.current.abort();
      abortControllerRef.current = new AbortController();
      epochRef.current += 1;
      skipNextAuthFetchRef.current = true;
      loginRef.current = user.login;
      currentUserRef.current = user;
      setCurrentLogin(user.login);
      setCurrentUser(user);
      setMustChangePassword(Boolean(user.mustChangePassword));
      setProjectsRead(PROJECTS_UNREAD);
      setAuthNotice(null);
      setMeError(null);
      setMeLoading(false);
      setSessionEpoch(epochRef.current);
      void refreshProjects();
      void refreshDemoUsers();
      return user;
    },
    [refreshProjects, refreshDemoUsers],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await authApi.logout();
    } catch (err) {
      const apiErr = toApiError(err);
      // 401은 이미 세션이 없거나 만료된 상태이므로 로그아웃 완료로 처리하고, 그 외 오류는 로그인 상태를 유지한 채 알린다.
      if (apiErr.status !== 401) {
        throw new ApiError(apiErr.status, {
          code: apiErr.code,
          message: LOGOUT_FAILED_MESSAGE,
          traceId: apiErr.traceId,
          violations: apiErr.violations,
        });
      }
    }
    announceAccountChange();
    abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();
    epochRef.current += 1;
    skipNextAuthFetchRef.current = true;
    currentUserRef.current = null;
    setProjects([]);
    setProjectsRead(PROJECTS_UNREAD);
    setDemoUsers([]);
    setInactiveUsers([]);
    setCurrentUser(null);
    setMustChangePassword(false);
    setAuthNotice(null);
    setMeError(null);
    setMeLoading(false);
    setSessionEpoch(epochRef.current);
  }, []);

  const markPasswordChanged = useCallback((updatedUser?: AuthUser) => {
    setMustChangePassword(false);
    if (updatedUser) {
      currentUserRef.current = updatedUser;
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
      authNotice,
      clearAuthNotice,
      meLoading,
      meError,
      refreshMe,
      sessionEpoch,
      projects,
      projectsStatus: projectsRead.status,
      projectsError: projectsRead.error,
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
      authNotice,
      clearAuthNotice,
      meLoading,
      meError,
      refreshMe,
      sessionEpoch,
      projects,
      projectsRead,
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
