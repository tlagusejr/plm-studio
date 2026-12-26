import { SessionProvider, useSession } from '../src/context/SessionContext';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { ApiError, requestBlob, requestForm, requestJson, setUnauthenticatedListener, startClientErrorReporting } from '../src/api/client';
import { ClientErrorBoundary, ClientErrorSession } from '../src/observability/ClientErrorBoundary';
import { listenForClientErrors, reportRenderError, validateClientErrors } from '../src/observability/clientErrors';

const marker = 'SyntheticMarker';
const trace = '635bdf18-35d4-49d7-84b8-d4cc48b05f39';
const minute = 60_000;
let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setUnauthenticatedListener(null);
  document.cookie = 'PLM_CSRF=; Max-Age=0; path=/';
  history.replaceState({}, '', '/');
});

function js(line = 1) {
  window.dispatchEvent(new ErrorEvent('error', {
    error: new TypeError(marker), message: marker, lineno: line, colno: 3,
    filename: location.origin + '/assets/index-a1BcD_47.js?' + marker,
  }));
}

describe('브라우저 오류 수집', () => {
  it('로그인 전은 제외하고 세션·CSRF를 사용하며 보고 실패로 세션을 바꾸거나 재귀하지 않는다', async () => {
    const logout = vi.fn();
    setUnauthenticatedListener(logout);
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    expect(startClientErrorReporting({})).toBeUndefined();
    reportRenderError(new TypeError(marker));
    expect(fetch).not.toHaveBeenCalled();
    const csrf = crypto.randomUUID();
    document.cookie = 'PLM_CSRF=' + csrf + '; path=/';
    stop = startClientErrorReporting({});
    history.replaceState({}, '', '/projects/' + marker + '/wbs?value=' + marker + '#' + marker);
    js();
    js();
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/client-errors');
    expect(request.headers['X-CSRF-Token']).toBe(csrf);
    expect(request.referrerPolicy).toBe('no-referrer');
    expect(JSON.parse(request.body)).toEqual({
      kind: 'JS', screen: 'WBS', version: 'dev', name: 'TypeError', bundle: 'MAIN', line: 1, column: 3,
    });
    expect(logout).not.toHaveBeenCalled();
    document.cookie = 'PLM_CSRF=; Max-Age=0; path=/';
    js(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('JSON·폼·파일의 5xx와 연결 오류만 구분하고 보고 실패가 업무 오류를 바꾸지 않는다', async () => {
    const bodies: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/client-errors')) {
        bodies.push(String(init.body));
        throw new TypeError(marker);
      }
      if (url.endsWith('/abort')) throw new DOMException(marker, 'AbortError');
      if (url.endsWith('/network')) throw new TypeError(marker);
      return new Response(marker, { status: url.endsWith('/bad') ? 400 : 500, headers: { 'X-Trace-Id': trace } });
    });
    vi.stubGlobal('fetch', fetch);
    stop = startClientErrorReporting({ demoUser: 'pm' });
    await expect(requestJson('/bad')).rejects.toMatchObject({ status: 400 });
    await expect(requestJson('/abort')).rejects.toMatchObject({ name: 'AbortError' });
    expect(bodies).toHaveLength(0);
    await expect(requestJson('/' + marker)).rejects.toMatchObject({ status: 500, traceId: trace });
    history.replaceState({}, '', '/pdm/bom');
    await expect(requestBlob('/file')).rejects.toMatchObject({ status: 500 });
    const form = new FormData();
    form.append('note', marker);
    await expect(requestForm('/network', form)).rejects.toMatchObject({ status: 0 });
    expect(bodies.map((body) => JSON.parse(body).kind)).toEqual(['API_5XX', 'API_5XX', 'NETWORK']);
    expect(JSON.parse(bodies[0]).originalTraceId).toBe(trace);
    expect(JSON.parse(bodies[2])).not.toHaveProperty('originalTraceId');
    expect(bodies.join('')).not.toContain(marker);
  });

  it('React 오류를 원문 없이 표시하고 사용자가 직접 다시 열 수 있다', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = vi.fn(async (_body: string) => {});
    stop = listenForClientErrors(send, () => false);
    function Broken(): never { throw new SyntaxError(marker); }
    render(<ClientErrorBoundary><Broken /></ClientErrorBoundary>);
    expect(screen.getByRole('button', { name: '이 화면 다시 열기' })).toHaveFocus();
    expect(document.body.textContent).not.toContain(marker);
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ kind: 'REACT', name: 'SyntaxError' });
  });

  it('세션이 바뀌면 대기열과 늦게 도착한 이전 오류를 버린다', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const ctrl = new AbortController();
    let finish!: (res: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetch);
    stop = startClientErrorReporting({ demoUser: 'pm', signal: ctrl.signal });
    js();
    const pending = requestJson('/late');
    ctrl.abort();
    stop = startClientErrorReporting({ demoUser: 'qa' });
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    finish(new Response(null, { status: 500 }));
    await expect(pending).rejects.toBeInstanceOf(ApiError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('오프라인은 5건·60초, 전송은 탭당 60초에 20건까지다', () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(minute);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const send = vi.fn(async () => {});
    stop = listenForClientErrors(send, () => false);
    js(99);
    vi.advanceTimersByTime(minute);
    window.dispatchEvent(new Event('online'));
    expect(send).not.toHaveBeenCalled();
    for (let i = 1; i <= 9; i++) js(i);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    expect(send).toHaveBeenCalledTimes(5);
    for (let i = 10; i <= 60; i++) js(i);
    expect(send).toHaveBeenCalledTimes(20);
    vi.advanceTimersByTime(minute);
    js();
    expect(send).toHaveBeenCalledTimes(21);
  });

  it('관리자 목록의 허용되지 않은 문자열은 화면에 전달하지 않는다', () => {
    expect(() => validateClientErrors({ storage: 'FILE', items: [{
      receiptTraceId: trace, receivedAt: '2026-12-26T00:00:00Z',
      report: { kind: 'JS', screen: marker, name: 'Error', version: 'dev' },
    }] })).toThrow();
  });
});

it('번호가 없거나 형식이 다른 요청에는 접수 번호나 원문을 대입하지 않는다', async () => {
  const reports: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/client-errors')) {
      reports.push(String(init.body));
      return new Response(null, { status: 202 });
    }
    return new Response(JSON.stringify({ code: 'INTERNAL_ERROR', message: marker, traceId: marker }), { status: 503 });
  }));
  stop = startClientErrorReporting({ demoUser: 'qa' });
  await expect(requestJson('/projects')).rejects.toMatchObject({ status: 503 });
  expect(reports).toHaveLength(1);
  expect(JSON.parse(reports[0])).not.toHaveProperty('originalTraceId');
  expect(reports[0]).not.toContain(marker);
});

it('비밀번호 변경으로 세션과 CSRF가 교체되면 동일 사용자도 새 인증으로 보고한다', async () => {
  const user = { id: crypto.randomUUID(), login: 'synthetic', displayName: '합성 사용자', systemRole: 'ADMIN' as const };
  document.cookie = 'PLM_CSRF=' + crypto.randomUUID() + '; path=/';
  const reports: RequestInit[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/demo/users')) return new Response(null, { status: 404 });
    if (url.endsWith('/auth/me')) return Response.json(user);
    if (url.endsWith('/client-errors')) reports.push(init);
    return Response.json({ items: [] });
  }));
  const { result } = renderHook(useSession, {
    wrapper: ({ children }) => <SessionProvider><ClientErrorSession />{children}</SessionProvider>,
  });
  await waitFor(() => expect(result.current.currentUser?.id).toBe(user.id));
  const next = crypto.randomUUID();
  document.cookie = 'PLM_CSRF=' + next + '; path=/';
  act(() => result.current.markPasswordChanged({ ...user, mustChangePassword: false }));
  reportRenderError(new Error(marker));
  expect(reports).toHaveLength(1);
  expect(new Headers(reports[0].headers).get('X-CSRF-Token')).toBe(next);
});
