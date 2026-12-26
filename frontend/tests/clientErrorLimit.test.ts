import { afterEach, expect, it, vi } from 'vitest';

const key = 'plm.clientErrors.sentAt';
let stop: (() => void) | undefined;

async function loadPage(send: () => Promise<void>) {
  stop?.();
  vi.resetModules();
  const { listenForClientErrors } = await import('../src/observability/clientErrors');
  stop = listenForClientErrors(send, () => false);
}

function trigger(line: number) {
  window.dispatchEvent(new ErrorEvent('error', {
    filename: location.origin + '/assets/index-abcdefgh.js', lineno: line, error: new Error('SyntheticMarker'),
  }));
}

afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
  vi.useRealTimers();
  sessionStorage.removeItem(key);
});

it('새로고침 뒤에도 최근 60초의 전송 20회만 허용하고 만료된 자리만 다시 쓴다', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => {});
  await loadPage(send);
  const start = Date.now();
  trigger(1);
  vi.advanceTimersByTime(1000);
  for (let i = 2; i <= 20; i++) trigger(i);
  expect(send).toHaveBeenCalledTimes(20);
  await loadPage(send);
  vi.advanceTimersByTime(58_999);
  trigger(21);
  expect(send).toHaveBeenCalledTimes(20);
  vi.advanceTimersByTime(1);
  trigger(22);
  trigger(23);
  expect(send).toHaveBeenCalledTimes(21);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual([...Array(19).fill(start + 1000), start + 60_000]);
});

it.each(['getItem', 'setItem'] as const)('저장소 %s 실패 시 메모리 한도를 유지한다', async (method) => {
  vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error(); });
  const send = vi.fn(async () => {});
  await loadPage(send);
  for (let i = 1; i <= 21; i++) trigger(i);
  expect(send).toHaveBeenCalledTimes(20);
});

it.each(['{', '{}', '["SyntheticMarker"]', '[1e99]', JSON.stringify(Array(21).fill(Date.now()))])(
  '손상된 기록 %s을 무시하고 전송 시각만 쓴다', async (raw) => {
    vi.useFakeTimers();
    sessionStorage.setItem(key, raw);
    const send = vi.fn(async () => {});
    await loadPage(send);
    trigger(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(key)).toBe(JSON.stringify([Date.now()]));
  },
);
