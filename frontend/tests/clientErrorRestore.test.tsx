import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '../src/i18n/I18nContext';
import { ClientErrorPanel } from '../src/features/admin/ClientErrorPanel';
import { startClientErrorReporting } from '../src/api/client';

const key = 'plm.clientErrors.sentAt';
let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function trigger(line: number) {
  window.dispatchEvent(new ErrorEvent('error', {
    filename: location.origin + '/assets/index-abcdefgh.js', lineno: line,
  }));
}

it('복원한 문서에서 다른 문서의 동일 밀리초 전송 횟수까지 한 번씩 센다', async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const { listenForClientErrors } = await import('../src/observability/clientErrors');
  const send = vi.fn(async () => {});
  stop = listenForClientErrors(send, () => false);
  trigger(1);
  const at = Date.now();
  sessionStorage.setItem(key, JSON.stringify(Array(19).fill(at)));
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  trigger(2);
  trigger(3);
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(Array(20).fill(at));
  sessionStorage.setItem(key, '{');
  trigger(4);
  expect(send).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(60_000);
  trigger(5);
  expect(send).toHaveBeenCalledTimes(3);
});

it('저장 실패로 메모리에만 남은 시각도 다른 문서의 시각과 함께 유지한다', async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const { listenForClientErrors } = await import('../src/observability/clientErrors');
  const send = vi.fn(async () => {});
  stop = listenForClientErrors(send, () => false);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error(); });
  trigger(1);
  vi.advanceTimersByTime(1);
  sessionStorage.setItem(key, JSON.stringify(Array(19).fill(Date.now())));
  trigger(2);
  expect(send).toHaveBeenCalledTimes(1);
});

it('첫 쿠키 조회 예외는 수집만 중단하고 전송을 예약하지 않는다', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => { throw new DOMException('', 'SecurityError'); });
  for (const ctx of [{}, { demoUser: 'pm' }]) expect(startClientErrorReporting(ctx)).toBeUndefined();
  trigger(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('재시도 버튼이 사라지면 토글로 이동하고 이후 사용자가 옮긴 초점을 유지한다', () => {
  const panel = (error: Error | null) => (
    <I18nProvider>
      <button>다른 작업</button>
      <ClientErrorPanel open toggle={vi.fn()} query={{ error, data: null, status: error ? 'error' : 'loading', reload: vi.fn() }} />
    </I18nProvider>
  );
  const view = render(panel(new Error()));
  const retry = screen.getByText('브라우저 오류 다시 읽기');
  retry.focus();
  fireEvent.click(retry);
  view.rerender(panel(null));
  expect(screen.getByText('브라우저 오류 닫기')).toHaveFocus();
  screen.getByText('다른 작업').focus();
  view.rerender(panel(new Error()));
  expect(screen.getByText('다른 작업')).toHaveFocus();
});
