import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AdminMonitoringPage } from '../src/features/admin/AdminMonitoringPage';
import { I18nProvider } from '../src/i18n/I18nContext';

const query = vi.hoisted(() => ({ status: 'ready', data: null, error: null, reload: vi.fn() }));
vi.mock('../src/hooks', () => ({ useScopedQuery: () => query }));

it.each([true, false])('새로고침 완료 시 사용자의 초점 이동을 존중한다 (이동 %s)', (move) => {
  const page = () => (
    <I18nProvider>
      <button>다른 작업</button>
      <AdminMonitoringPage onForbidden={vi.fn()} />
    </I18nProvider>
  );
  const view = render(page());
  const refresh = screen.getByTestId('monitoring-refresh-btn');
  refresh.focus();
  fireEvent.click(refresh);
  query.status = 'refreshing';
  view.rerender(page());
  expect(refresh).toBeDisabled();
  // jsdom에서는 Chromium과 달리 disabled가 되어도 자동으로 blur 하지 않는다.
  refresh.blur();
  const other = screen.getByText('다른 작업');
  if (move) other.focus();
  query.status = 'ready';
  view.rerender(page());
  expect(move ? other : refresh).toHaveFocus();
});
