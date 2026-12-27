/// <reference types="vitest/jsdom" />
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

afterEach(() => { vi.unstubAllGlobals(); });

it.each(['한 건', '모두', '닫기', '초점 이동', '수 실패'])('읽음 뒤 수를 기다릴 때 초점을 보존한다 · %s', async (mode) => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  let read = false;
  stubFetch(async ({ apiPath }) => {
    if (!apiPath.startsWith('/notifications')) return undefined;
    calls.push(apiPath);
    if (apiPath.endsWith('unread-count')) {
      if (read) await pending;
      if (read && mode === '수 실패') return apiErrorResponse(503, 'INTERNAL_ERROR');
      return jsonResponse({ count: read ? 0 : 1 });
    }
    if (apiPath.includes('/read')) {
      read = true;
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ items: [{ id: 'a', category: 'APPROVAL_REQUESTED', title: '결재', message: '결재 요청',
      targetModule: 'PMS', targetType: 'APPROVAL', targetId: 'a', scopeId: 'p',
      createdAt: '2026-12-26T01:00:00Z', readAt: null }] });
  }, { emptyProjects: true });
  render(<MemoryRouter><SessionProvider initialLogin="pm"><I18nProvider><UnsavedChangesProvider>
    <AppShell><p>작업</p></AppShell>
  </UnsavedChangesProvider></I18nProvider></SessionProvider></MemoryRouter>);
  const user = userEvent.setup();
  const bell = screen.getByTestId('notification-bell');
  await screen.findByTestId('notification-badge');
  await user.click(bell);
  const row = await screen.findByTestId('notification-item');
  const drawer = screen.getByTestId('notification-drawer');
  const close = within(drawer).getAllByRole('button')[0];
  const all = mode === '모두';
  calls.length = 0;
  screen.getByTestId(all ? 'notification-read-all' : 'notification-read').focus();
  await user.keyboard('{Enter}');
  expect(calls).toEqual([all ? '/notifications/read-all' : '/notifications/a/read', '/notifications/unread-count']);
  expect(drawer).toContainElement(document.activeElement as HTMLElement);
  if (!all) expect(row).toHaveFocus();
  if (mode === '닫기') await user.keyboard('{Escape}');
  if (mode === '초점 이동') await user.tab();
  const focused = document.activeElement;
  await act(async () => release());
  expect(document.activeElement).toBe(focused);
  if (mode === '초점 이동') expect(close).toHaveFocus();
  if (mode === '한 건') {
    await user.tab();
    expect(within(row).getByRole('button')).toHaveFocus();
  }
  if (mode === '수 실패') expect(screen.getByRole('alert')).toBeInTheDocument();
  if (mode !== '닫기') await user.keyboard('{Escape}');
  expect(bell).toHaveFocus();
  expect(calls).toHaveLength(2);
});
