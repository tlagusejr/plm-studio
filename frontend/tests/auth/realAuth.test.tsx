import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import type { AuthUser } from '../../src/api/auth';
import type { AdminUser, Dashboard, User } from '../../src/api/types';
import { apiErrorResponse, jsonResponse, stubFetch } from '../httpMocks';

const EMPTY_DASHBOARD: Dashboard = {
  activeCount: 1,
  overdueTaskCount: 0,
  blockingCount: 0,
  pendingMyCount: 0,
  projects: [],
};

const DEMO_USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-admin', login: 'admin', displayName: '시스템 관리자', systemRole: 'ADMIN' },
];

function clearCsrfCookie() {
  document.cookie = 'PLM_CSRF=; Max-Age=0; path=/';
}

function syntheticPassword(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}9`;
}

describe('실제 로그인 인증 흐름 및 데모 모드 분리', () => {
  afterEach(() => {
    clearCsrfCookie();
  });

  it('데모 OFF(404)에서 LoginPage를 표시하고 로그인·원래 경로 복귀·CSRF 첨부·비밀번호 변경·로그아웃이 동작한다', async () => {
    const user = userEvent.setup();
    const initialPw = syntheticPassword('Init');
    const wrongPw = syntheticPassword('Wrong');
    const nextPw = syntheticPassword('Next');
    let authenticated = false;
    let mustChangePassword = true;
    const seenDemoHeaders: Array<string | null> = [];
    const seenCsrfOnWrites: Array<{ path: string; method: string; csrf: string | null }> = [];

    const authUser = (): AuthUser => ({
      id: 'u-real-admin',
      login: 'bootadmin',
      displayName: '시스템 관리자',
      systemRole: 'ADMIN',
      mustChangePassword,
      authMode: 'SESSION',
    });

    stubFetch(
      (req) => {
        seenDemoHeaders.push(req.demoUser);
        if (req.method !== 'GET') {
          seenCsrfOnWrites.push({
            path: req.pathname,
            method: req.method,
            csrf: req.headers.get('X-CSRF-Token'),
          });
        }
        if (req.pathname === '/api/v1/demo/users') {
          return apiErrorResponse(404, 'NOT_FOUND', '요청한 경로를 찾을 수 없습니다.');
        }
        if (req.pathname === '/api/v1/auth/me') {
          return authenticated ? jsonResponse(authUser()) : apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.');
        }
        if (req.pathname === '/api/v1/auth/users') {
          return authenticated
            ? jsonResponse({ items: [authUser()], inactiveItems: [] })
            : apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.');
        }
        if (req.pathname === '/api/v1/auth/login' && req.method === 'POST') {
          if (req.body?.login === 'bootadmin' && req.body?.password === initialPw) {
            authenticated = true;
            document.cookie = 'PLM_CSRF=csrf-token-1; path=/';
            return jsonResponse(authUser());
          }
          return apiErrorResponse(401, 'UNAUTHENTICATED', '아이디 또는 비밀번호가 올바르지 않습니다. 여러 번 실패하면 계정이 일시 잠길 수 있습니다.');
        }
        if (req.pathname === '/api/v1/auth/password' && req.method === 'PUT') {
          if (req.headers.get('X-CSRF-Token') !== 'csrf-token-1') {
            return apiErrorResponse(403, 'FORBIDDEN', 'CSRF 토큰이 유효하지 않습니다.');
          }
          mustChangePassword = false;
          document.cookie = 'PLM_CSRF=csrf-token-2; path=/';
          return jsonResponse(authUser());
        }
        if (req.pathname === '/api/v1/auth/logout' && req.method === 'POST') {
          if (req.headers.get('X-CSRF-Token') !== 'csrf-token-2') {
            return apiErrorResponse(403, 'FORBIDDEN', 'CSRF 토큰이 유효하지 않습니다.');
          }
          authenticated = false;
          clearCsrfCookie();
          return new Response(null, { status: 204 });
        }
        if (req.pathname === '/api/v1/projects') {
          return jsonResponse({ items: [] });
        }
        if (req.pathname === '/api/v1/dashboard') {
          return jsonResponse(EMPTY_DASHBOARD);
        }
        if (req.pathname === '/api/v1/approvals') {
          return jsonResponse({ items: [] });
        }
        return undefined;
      },
      { users: false },
    );

    render(
      <MemoryRouter initialEntries={['/approvals']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    // 1. 미인증 상태에서 LoginPage 표시, X-Demo-User는 전송되지 않는다.
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
    expect(screen.queryByTestId('demo-user-select')).not.toBeInTheDocument();
    expect(seenDemoHeaders.every((h) => h === null)).toBe(true);

    // 2. 잘못된 비밀번호 입력 시 오류 배너가 표시된다.
    await user.type(screen.getByTestId('login-username-input'), 'bootadmin');
    await user.type(screen.getByTestId('login-password-input'), wrongPw);
    await user.click(screen.getByTestId('login-submit-btn'));
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('아이디 또는 비밀번호가 올바르지 않습니다');

    // 3. 올바른 자격 증명으로 로그인하면 원래 경로(/approvals)로 복귀하고 헤더에 사용자명·비밀번호 변경·로그아웃 버튼이 보인다.
    await user.clear(screen.getByTestId('login-password-input'));
    await user.type(screen.getByTestId('login-password-input'), initialPw);
    await user.click(screen.getByTestId('login-submit-btn'));

    expect(await screen.findByTestId('auth-user-controls')).toBeInTheDocument();
    expect(screen.getByTestId('auth-user-name')).toHaveTextContent('시스템 관리자');
    expect(screen.getByTestId('must-change-password-banner')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '결재함' })).toBeInTheDocument();

    // 4. 비밀번호 변경 모달 열기 -> 새 비밀번호 저장 -> 회전된 CSRF 토큰과 변경 완료 알림 확인.
    await user.click(screen.getByTestId('open-change-password-btn'));
    expect(await screen.findByTestId('change-password-modal')).toBeInTheDocument();
    await user.type(screen.getByTestId('current-password-input'), initialPw);
    await user.type(screen.getByTestId('new-password-input'), nextPw);
    await user.type(screen.getByTestId('confirm-password-input'), nextPw);
    await user.click(screen.getByTestId('change-password-submit-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('change-password-modal')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('password-changed-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('must-change-password-banner')).not.toBeInTheDocument();

    // 5. 로그아웃 클릭 시 회전된 CSRF 토큰으로 요청하고 즉시 LoginPage로 전환된다.
    await user.click(screen.getByTestId('logout-btn'));
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();

    expect(seenCsrfOnWrites).toContainEqual({ path: '/api/v1/auth/password', method: 'PUT', csrf: 'csrf-token-1' });
    expect(seenCsrfOnWrites).toContainEqual({ path: '/api/v1/auth/logout', method: 'POST', csrf: 'csrf-token-2' });
    expect(seenDemoHeaders.every((h) => h === null)).toBe(true);
  });

  it('실로그인 사용 중 보호 API가 401을 반환하면 즉시 LoginPage로 전환하고 이전 사용자 상태를 비운다', async () => {
    const user = userEvent.setup();
    let expired = false;
    const authUser: AuthUser = {
      id: 'u-real-admin',
      login: 'bootadmin',
      displayName: '시스템 관리자',
      systemRole: 'ADMIN',
      mustChangePassword: false,
      authMode: 'SESSION',
    };

    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/demo/users') {
          return apiErrorResponse(404, 'NOT_FOUND', '요청한 경로를 찾을 수 없습니다.');
        }
        if (req.pathname === '/api/v1/auth/me') {
          return expired ? apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.') : jsonResponse(authUser);
        }
        if (req.pathname === '/api/v1/auth/users') {
          return expired
            ? apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.')
            : jsonResponse({ items: [authUser], inactiveItems: [] });
        }
        if (req.pathname === '/api/v1/dashboard') {
          return expired ? apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.') : jsonResponse(EMPTY_DASHBOARD);
        }
        if (req.pathname === '/api/v1/projects') {
          return expired ? apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.') : jsonResponse({ items: [] });
        }
        return undefined;
      },
      { users: false },
    );

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('auth-user-controls')).toBeInTheDocument();
    expect(screen.getByTestId('admin-nav')).toBeInTheDocument();

    // 세션 만료 후 보호 API 호출(대시보드 새로고침) -> 401 발생 -> 즉시 LoginPage 전환 및 안내 표시.
    expired = true;
    await user.click(screen.getByRole('button', { name: '새로고침' }));

    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
    expect(screen.getByTestId('auth-expired-notice')).toHaveTextContent(
      '세션이 만료되었거나 종료되었습니다. 다시 로그인해 주세요.',
    );
    expect(screen.queryByTestId('admin-nav')).not.toBeInTheDocument();
    expect(screen.queryByTestId('auth-user-controls')).not.toBeInTheDocument();
  });

  it('로그아웃 API가 500/409로 실패하면 LoginPage로 이동하지 않고 오류 배너를 표시한다', async () => {
    const user = userEvent.setup();
    let logoutStatus = 500;
    const authUser: AuthUser = {
      id: 'u-real-user',
      login: 'member1',
      displayName: '김회원',
      systemRole: 'USER',
      mustChangePassword: false,
      authMode: 'SESSION',
    };

    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/demo/users') {
          return apiErrorResponse(404, 'NOT_FOUND', '요청한 경로를 찾을 수 없습니다.');
        }
        if (req.pathname === '/api/v1/auth/me') {
          return jsonResponse(authUser);
        }
        if (req.pathname === '/api/v1/auth/users') {
          return jsonResponse({ items: [authUser], inactiveItems: [] });
        }
        if (req.pathname === '/api/v1/dashboard') {
          return jsonResponse(EMPTY_DASHBOARD);
        }
        if (req.pathname === '/api/v1/projects') {
          return jsonResponse({ items: [] });
        }
        if (req.pathname === '/api/v1/auth/logout' && req.method === 'POST') {
          if (logoutStatus === 500) return apiErrorResponse(500, 'INTERNAL_ERROR', '서버 오류');
          if (logoutStatus === 409) return apiErrorResponse(409, 'LOCK_CONFLICT', '잠금 충돌');
          return new Response(null, { status: 204 });
        }
        return undefined;
      },
      { users: false },
    );

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('auth-user-controls')).toBeInTheDocument();

    await user.click(screen.getByTestId('logout-btn'));
    expect(await screen.findByTestId('logout-error-banner')).toHaveTextContent('로그아웃하지 못했습니다. 다시 시도하세요.');
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('auth-user-controls')).toBeInTheDocument();

    logoutStatus = 409;
    await user.click(screen.getByTestId('logout-btn'));
    expect(await screen.findByTestId('logout-error-banner')).toHaveTextContent('로그아웃하지 못했습니다. 다시 시도하세요.');
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
  });

  it('실로그인 모드에서 GET auth users로 활성 후보를 채우고 관리자 화면에서 초기 비밀번호 생성·초기화가 오경고 없이 동작한다', async () => {
    const user = userEvent.setup();
    const initialPw = syntheticPassword('NewUser');
    const resetPw = syntheticPassword('Reset');
    document.cookie = 'PLM_CSRF=csrf-admin-1; path=/';

    const adminAccount: AdminUser = {
      id: 'u-admin',
      login: 'bootadmin',
      displayName: '시스템 관리자',
      systemRole: 'ADMIN',
      active: true,
      version: 0,
    };
    const directory: AdminUser[] = [adminAccount];
    const createdPayloads: Array<Record<string, unknown>> = [];
    const resetPayloads: Array<{ path: string; body: Record<string, unknown>; csrf: string | null }> = [];
    let authUsersCalls = 0;

    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/demo/users') {
          return apiErrorResponse(404, 'NOT_FOUND', '요청한 경로를 찾을 수 없습니다.');
        }
        if (req.pathname === '/api/v1/auth/me') {
          return jsonResponse({ ...adminAccount, mustChangePassword: false, authMode: 'SESSION' });
        }
        if (req.pathname === '/api/v1/auth/users') {
          authUsersCalls += 1;
          return jsonResponse({
            items: directory.filter((u) => u.active).map(({ id, login, displayName, systemRole }) => ({ id, login, displayName, systemRole })),
            inactiveItems: [],
          });
        }
        if (req.pathname === '/api/v1/admin/users' && req.method === 'GET') {
          return jsonResponse({ items: directory });
        }
        if (req.pathname === '/api/v1/admin/users' && req.method === 'POST') {
          createdPayloads.push(req.body);
          const created: AdminUser = {
            id: `u-${directory.length + 1}`,
            login: req.body.login,
            displayName: req.body.displayName,
            systemRole: req.body.systemRole,
            active: true,
            version: 0,
          };
          directory.push(created);
          return jsonResponse(created, 201);
        }
        if (req.pathname.endsWith('/password-reset') && req.method === 'POST') {
          resetPayloads.push({ path: req.pathname, body: req.body, csrf: req.headers.get('X-CSRF-Token') });
          return new Response(null, { status: 204 });
        }
        if (req.pathname === '/api/v1/projects') {
          return jsonResponse({ items: [] });
        }
        return undefined;
      },
      { users: false },
    );

    render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('region', { name: '사용자 표' })).toBeInTheDocument();
    await waitFor(() => expect(authUsersCalls).toBeGreaterThanOrEqual(1));

    // 1. 초기 비밀번호를 지정해 새 사용자 추가 -> 오경고 없이 성공하고 GET /api/v1/auth/users로 후보가 갱신된다.
    const callsBeforeCreate = authUsersCalls;
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), 'realuser1');
    await user.type(screen.getByTestId('admin-create-name'), '실사용자');
    await user.type(screen.getByTestId('admin-create-password'), initialPw);
    await user.click(screen.getByTestId('admin-create-submit'));

    const notice = await screen.findByTestId('admin-user-notice');
    await waitFor(() => expect(notice).toHaveTextContent('실사용자 (realuser1)을(를) 추가했습니다.'));
    expect(notice).not.toHaveTextContent('전환 목록은 갱신하지 못했습니다');
    await waitFor(() => expect(authUsersCalls).toBeGreaterThan(callsBeforeCreate));
    expect(createdPayloads).toEqual([
      { login: 'realuser1', displayName: '실사용자', systemRole: 'USER', initialPassword: initialPw },
    ]);

    // 2. 사용자 행의 비밀번호 초기화 버튼으로 73바이트 차단 확인 후 정상 초기화 수행.
    await user.click(screen.getByTestId('admin-user-reset-password-realuser1'));
    expect(await screen.findByTestId('admin-password-reset-modal')).toBeInTheDocument();
    const over72 = `${'가'.repeat(23)}ab12`;
    await user.type(screen.getByTestId('admin-reset-password-input'), over72);
    await user.type(screen.getByTestId('admin-reset-password-confirm'), over72);
    await user.click(screen.getByTestId('admin-reset-password-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/8~72바이트/);

    await user.clear(screen.getByTestId('admin-reset-password-input'));
    await user.clear(screen.getByTestId('admin-reset-password-confirm'));
    await user.type(screen.getByTestId('admin-reset-password-input'), resetPw);
    await user.type(screen.getByTestId('admin-reset-password-confirm'), resetPw);
    await user.click(screen.getByTestId('admin-reset-password-submit'));

    await waitFor(() => expect(screen.queryByTestId('admin-password-reset-modal')).not.toBeInTheDocument());
    expect(screen.getByTestId('admin-user-notice')).toHaveTextContent('비밀번호를 초기화했습니다');
    expect(resetPayloads).toEqual([
      { path: '/api/v1/admin/users/u-2/password-reset', body: { newPassword: resetPw }, csrf: 'csrf-admin-1' },
    ]);
  });

  it('데모 ON(200)에서는 기존 X-Demo-User 전환을 그대로 유지하고 CSRF 헤더를 붙이지 않는다', async () => {
    const seenHeaders: Array<{ path: string; demo: string | null; csrf: string | null }> = [];
    stubFetch(
      (req) => {
        seenHeaders.push({
          path: req.pathname,
          demo: req.demoUser,
          csrf: req.headers.get('X-CSRF-Token'),
        });
        if (req.pathname === '/api/v1/dashboard') {
          return jsonResponse(EMPTY_DASHBOARD);
        }
        return undefined;
      },
      { users: DEMO_USERS, emptyProjects: true },
    );

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('demo-user-select')).toBeInTheDocument();
    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('auth-user-controls')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(seenHeaders.some((h) => h.path === '/api/v1/dashboard' && h.demo === 'pm' && h.csrf === null)).toBe(true);
    });
  });
});
