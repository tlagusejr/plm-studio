import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import type { AuthUser } from '../../src/api/auth';
import type { Dashboard, User } from '../../src/api/types';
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
        if (req.pathname === '/api/v1/auth/login' && req.method === 'POST') {
          if (req.body?.login === 'bootadmin' && req.body?.password === initialPw) {
            authenticated = true;
            document.cookie = 'PLM_CSRF=csrf-token-1; path=/';
            return jsonResponse(authUser());
          }
          return apiErrorResponse(401, 'UNAUTHENTICATED', '아이디 또는 비밀번호가 올바르지 않습니다.');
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
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('아이디 또는 비밀번호가 올바르지 않습니다.');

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
