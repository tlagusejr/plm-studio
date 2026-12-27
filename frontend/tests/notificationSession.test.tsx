/// <reference types="vitest/jsdom" />
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../src/App';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from './httpMocks';

const COUNT = 'GET /notifications/unread-count';
const ME = 'GET /auth/me';
const SETTINGS = 'GET /settings/public';
const account = (login: string) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'USER', mustChangePassword: false, authMode: 'SESSION' });
const unauthenticated = () => apiErrorResponse(401, 'UNAUTHENTICATED');

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Reply = (req: MockRequest) => Response | Promise<Response>;

/** 로그인 세션 모드의 서버. 테스트가 도중에 [server]의 응답을 바꾼다. */
function start() {
  const calls: string[] = [];
  const server: { count: Reply; me: Reply } = { count: () => jsonResponse({ count: 3 }), me: () => jsonResponse(account('qa')) };
  stubFetch(
    (req) => {
      const call = `${req.method} ${req.apiPath}`;
      calls.push(call);
      if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
      if (call === COUNT) return server.count(req);
      if (call === ME) return server.me(req);
      if (call === 'POST /auth/login') return jsonResponse(account(req.body.login));
      if (call === 'POST /auth/logout') return new Response(null, { status: 204 });
      if (req.method === 'GET') return jsonResponse({ items: [] });
      return undefined;
    },
    { users: false },
  );
  render(
    <MemoryRouter initialEntries={['/projects']}>
      <App />
    </MemoryRouter>,
  );
  return { calls, server };
}

const badge = (text: string) => waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent(text));
/**
 * 화면을 열 때 나가는 요청 전부. 기본 로그인명과 다른 사용자(qa)라 세션과 그 뒤의 조회는 두 번이다.
 * 공개 설정 조회는 배지보다 늦을 수 있어, 모두 나간 뒤를 기준으로 삼는다.
 */
const OPENING = [
  'GET /demo/users', ME, 'GET /projects', 'GET /auth/users', COUNT, 'GET /projects',
  ME, 'GET /projects', 'GET /auth/users', SETTINGS,
].sort();
const opened = (calls: string[]) => waitFor(() => expect([...calls].sort()).toEqual(OPENING));
const inApp = () => expect(screen.getByTestId('notification-bell')).toBeInTheDocument();
const expired = async () => {
  expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
  expect(screen.queryByTestId('notification-bell')).not.toBeInTheDocument();
};
/** 창을 다시 활성화하고 그 뒤에 나간 요청만 돌려준다. */
async function refocus(calls: string[]) {
  const before = calls.length;
  await act(async () => {
    fireEvent.focus(window);
  });
  return () => calls.slice(before);
}

describe('로그인 세션의 안 읽은 수 401', () => {
  it('정상 세션에서는 세션을 따로 확인하지 않는다', async () => {
    const { calls } = start();
    await badge('3');
    await opened(calls);
    const after = await refocus(calls);
    await badge('3');
    expect(after()).toEqual([COUNT]);
  });

  it('같은 사용자로 확인되면 한 번만 확인하고 벨만 0으로 둔다', async () => {
    const { calls, server } = start();
    await badge('3');
    await opened(calls);
    server.count = unauthenticated;
    const after = await refocus(calls);
    await waitFor(() => expect(screen.queryByTestId('notification-badge')).not.toBeInTheDocument());
    await act(async () => {});
    expect(after()).toEqual([COUNT, ME]);
    inApp();
    expect(screen.queryByTestId('auth-expired-notice')).not.toBeInTheDocument();
    server.count = () => jsonResponse({ count: 4 });
    await refocus(calls);
    await badge('4');
  });

  it.each<[string, Reply]>([
    ['401', unauthenticated],
    ['503', () => apiErrorResponse(503, 'INTERNAL_ERROR')],
    ['네트워크 실패', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['본문 없음', () => new Response('', { status: 200 })],
    ['다른 사용자', () => jsonResponse(account('pm'))],
  ])('확인 결과가 %s이면 한 번만 확인하고 만료로 처리한다', async (_name, me) => {
    const { calls, server } = start();
    await badge('3');
    server.count = unauthenticated;
    server.me = me;
    const after = await refocus(calls);
    await expired();
    expect(after().filter((c) => c === ME)).toHaveLength(1);
    expect(after().filter((c) => c === COUNT)).toHaveLength(1);
  });

  it('확인 응답이 오지 않으면 기다리다 만료로 처리한다', async () => {
    const { calls, server } = start();
    await badge('3');
    server.count = unauthenticated;
    server.me = (req) => new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError'))));
    vi.useFakeTimers();
    await refocus(calls);
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    inApp();
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    vi.useRealTimers();
    await expired();
  });

  it.each(['수', '확인'])('사용자를 바꾼 뒤 늦게 온 %s 응답은 새 사용자를 로그아웃시키지 않는다', async (late) => {
    const { calls, server } = start();
    await badge('3');
    const reply = deferred<Response>();
    server.count = late === '수' ? () => reply.promise : unauthenticated;
    if (late === '확인') server.me = () => reply.promise;
    const after = await refocus(calls);
    await waitFor(() => expect(after()).toContain(late === '수' ? COUNT : ME));

    const user = userEvent.setup();
    await user.click(screen.getByTestId('logout-btn'));
    server.count = () => jsonResponse({ count: 7 });
    await user.type(await screen.findByTestId('login-username-input'), 'pm');
    await user.type(screen.getByTestId('login-password-input'), 'synthetic1');
    await user.click(screen.getByTestId('login-submit-btn'));
    await badge('7');
    const checks = calls.filter((c) => c === ME).length;
    await act(async () => reply.resolve(unauthenticated()));
    await badge('7');
    inApp();
    expect(screen.queryByTestId('auth-expired-notice')).not.toBeInTheDocument();
    expect(calls.filter((c) => c === ME)).toHaveLength(checks);
  });

  it('목록 조회의 401은 확인 없이 바로 만료로 처리한다', async () => {
    const { calls } = start();
    await badge('3');
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/notifications?limit=') ? Promise.resolve(unauthenticated()) : original(input, init));
    const checks = calls.filter((c) => c === ME).length;
    await userEvent.setup().click(screen.getByTestId('notification-bell'));
    await expired();
    expect(calls.filter((c) => c === ME)).toHaveLength(checks);
  });
});
