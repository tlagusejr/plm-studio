import { afterEach, expect, it, vi } from 'vitest';
import type { RequestContext } from '../src/api/client';

const key = 'plm.clientErrors.sentAt';
let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function trigger(line: number) {
  window.dispatchEvent(new ErrorEvent('error', {
    filename: location.origin + '/assets/index-abcdefgh.js', lineno: line,
  }));
}

async function start(ctx: RequestContext = {}) {
  vi.resetModules();
  const { startClientErrorReporting } = await import('../src/api/client');
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  stop = startClientErrorReporting(ctx);
  return fetch;
}

it('헤더 준비가 실패하면 예약하지 않고 다음 정상 요청 20건을 모두 시도한다', async () => {
  const ctx = { get demoUser() { return 'pm'; } };
  const fetch = await start(ctx);
  vi.spyOn(ctx, 'demoUser', 'get').mockImplementationOnce(() => { throw new Error('SyntheticMarker'); });
  trigger(1);
  expect(fetch).not.toHaveBeenCalled();
  const afterFailure = sessionStorage.getItem(key);
  for (let i = 2; i <= 21; i++) trigger(i);
  expect(fetch).toHaveBeenCalledTimes(20);
  expect(afterFailure).toBeNull();
  trigger(22);
  expect(fetch).toHaveBeenCalledTimes(20);
});

it('요청마다 한 번 읽은 값으로 세션을 확인하고 같은 값을 헤더에 보낸다', async () => {
  const value = crypto.randomUUID();
  const cookie = vi.spyOn(document, 'cookie', 'get').mockReturnValue('PLM_CSRF=' + value);
  const fetch = await start();
  cookie.mockClear().mockReturnValueOnce('PLM_CSRF=' + value).mockReturnValue('PLM_CSRF=' + crypto.randomUUID());
  trigger(1);
  expect(cookie).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new Headers(fetch.mock.calls[0][1].headers).get('X-CSRF-Token') === value).toBe(true);
  trigger(2);
  expect(cookie).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toHaveLength(1);
});

it('다시 연결할 때 각 대기분의 상태를 확인하고 변경 뒤 폐기한 요청을 재전송하지 않는다', async () => {
  const initial = 'PLM_CSRF=' + crypto.randomUUID();
  const cookie = vi.spyOn(document, 'cookie', 'get').mockReturnValue(initial);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const fetch = await start();
  trigger(1);
  trigger(2);
  expect(fetch).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
  fetch.mockImplementationOnce(async () => {
    cookie.mockReturnValue('PLM_CSRF=' + crypto.randomUUID());
    throw new TypeError('SyntheticMarker');
  });
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  cookie.mockReturnValue(initial);
  window.dispatchEvent(new Event('online'));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toHaveLength(1);
  for (let i = 3; i <= 22; i++) trigger(i);
  expect(fetch).toHaveBeenCalledTimes(20);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).line)).toEqual(
    [1, ...Array.from({ length: 19 }, (_, i) => i + 3)],
  );
});

it('데모 사용자가 달라진 대기분은 폐기하고 준비한 사용자로만 전송한다', async () => {
  const ctx = { get demoUser() { return 'pm'; } };
  const user = vi.spyOn(ctx, 'demoUser', 'get');
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const fetch = await start(ctx);
  trigger(1);
  user.mockReturnValue('qa');
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  expect(fetch).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
  user.mockClear().mockReturnValueOnce('pm');
  trigger(2);
  expect(user).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new Headers(fetch.mock.calls[0][1].headers).get('X-Demo-User')).toBe('pm');
});
