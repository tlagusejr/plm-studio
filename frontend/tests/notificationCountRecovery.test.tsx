/// <reference types="vitest/jsdom" />
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

afterEach(() => { vi.unstubAllGlobals(); });

it.each(['실패', '재이탈', '재시도 중 닫기'])('수 확인 %s 시 미확인 목록으로 이동하거나 읽지 않는다', async (mode) => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  const calls: string[] = [];
  let release!: () => void;
  let pause = false;
  let fail = false;
  stubFetch(async ({ apiPath }) => {
    if (!apiPath.startsWith('/notifications')) return undefined;
    if (apiPath.endsWith('unread-count')) {
      calls.push('count');
      if (pause) await new Promise<void>((resolve) => { release = resolve; });
      return fail ? apiErrorResponse(503, 'INTERNAL_ERROR') : jsonResponse({ count: 105 });
    }
    calls.push('list');
    return jsonResponse({ items: [{ id: '1', category: 'APPROVAL_REQUESTED', title: '결재', message: '결재 요청',
      targetModule: 'PMS', targetType: 'APPROVAL', targetId: '1', scopeId: 'p',
      createdAt: '2026-12-26T01:00:00Z', readAt: null }] });
  }, { emptyProjects: true });
  render(<MemoryRouter><SessionProvider initialLogin="pm"><I18nProvider><UnsavedChangesProvider>
    <AppShell><p>작업</p></AppShell>
  </UnsavedChangesProvider></I18nProvider></SessionProvider></MemoryRouter>);
  const user = userEvent.setup();
  const bell = screen.getByTestId('notification-bell');
  await screen.findByText('99+');
  await user.click(bell);
  (await screen.findByTestId('notification-read')).focus();
  calls.length = 0;
  pause = true;
  fail = mode !== '재이탈';
  fireEvent.focus(window);
  fireEvent(document, new Event('visibilitychange'));
  if (!fail) fireEvent.blur(window);
  await act(async () => release());
  expect(calls).toEqual(['count']);
  expect(screen.getByRole('alert')).toHaveTextContent('안 읽은 알림 수를 확인하지 못했습니다.');
  expect(screen.queryByText('안 읽은 알림이 없습니다')).toBeNull();
  expect(screen.queryByTestId('notification-item')).toBeNull();
  expect(screen.getByTestId('notification-read-all')).toBeDisabled();
  fail = false;
  await user.click(screen.getByRole('button', { name: '다시 시도' }));
  expect(calls).toEqual(['count', 'count']);
  expect(screen.queryByTestId('notification-item')).toBeNull();
  expect(screen.getByTestId('notification-read-all')).toBeDisabled();
  if (mode === '재시도 중 닫기') await user.keyboard('{Escape}');
  await act(async () => release());
  if (mode === '재시도 중 닫기') {
    expect(bell).toHaveFocus();
    expect(calls).toEqual(['count', 'count']);
  } else {
    await waitFor(() => expect(screen.getByTestId('notification-read')).toBeEnabled());
    expect(screen.getByTestId('notification-badge')).toHaveTextContent('99+');
    expect(calls).toEqual(['count', 'count', 'list']);
  }
});
