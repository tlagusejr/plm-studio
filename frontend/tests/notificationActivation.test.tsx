/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

beforeEach(() => { vi.stubGlobal('localStorage', jsdom.window.localStorage); });
afterEach(() => { vi.unstubAllGlobals(); });

const count = '/notifications/unread-count';
const list = '/notifications?limit=50';
const bell = () => screen.getByTestId('notification-bell');
const fresh = () => screen.queryAllByTestId('notification-read');
const activate = () => act(async () => {
  fireEvent(document, new Event('visibilitychange'));
  fireEvent.focus(window);
});

async function setup() {
  const server = { unread: 4, pause: '', fail: '', calls: [] as string[] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  stubFetch(async ({ apiPath }) => {
    if (!apiPath.startsWith('/notifications')) return undefined;
    server.calls.push(apiPath);
    if (apiPath === '/notifications/2/read') return new Response(null, { status: 204 });
    const unread = server.unread;
    if (server.pause === apiPath) await gate;
    if (server.fail === apiPath) return apiErrorResponse(500, 'INTERNAL_ERROR');
    if (apiPath === count) return jsonResponse({ count: unread });
    return jsonResponse({ items: Array.from({ length: 4 }, (_, i) => ({
      id: String(i), category: 'APPROVAL_REQUESTED', title: '결재', message: '결재 요청',
      targetModule: 'PMS', targetType: 'APPROVAL', targetId: String(i), scopeId: 'p',
      createdAt: '2026-12-26T01:00:00Z', readAt: i < unread ? null : '2026-12-26T02:00:00Z',
    })) });
  }, { emptyProjects: true });
  render(<MemoryRouter><SessionProvider initialLogin="pm"><I18nProvider><UnsavedChangesProvider>
    <AppShell><p>작업</p></AppShell>
  </UnsavedChangesProvider></I18nProvider></SessionProvider></MemoryRouter>);
  const user = userEvent.setup();
  await screen.findByTestId('notification-badge');
  await user.click(bell());
  await waitFor(() => expect(fresh()).toHaveLength(4));
  server.calls.length = 0;
  return { server, user, release: () => act(async () => release()) };
}

it.each([0, 3, 105])('활성화 두 사건에 열린 목록과 수를 한 번씩 갱신한다 (전체 미열람 %i)', async (unread) => {
  const { server } = await setup();
  server.unread = unread;
  await activate();
  await waitFor(() => expect(server.calls).toEqual([count, list]));
  await waitFor(() => expect(fresh()).toHaveLength(Math.min(4, unread)));
  if (unread > 99) expect(screen.getByTestId('notification-badge')).toHaveTextContent('99+');
});

it.each(['재개', '활성화'])('%s 후 목록 대기 중 이전 미열람을 숨기고 닫으면 늦은 결과를 버린다', async (kind) => {
  const { server, user, release } = await setup();
  server.unread = 0;
  server.pause = list;
  if (kind === '재개') {
    await user.keyboard('{Escape}');
    await user.click(bell());
  } else await activate();
  await screen.findByText('알림을 갱신하고 있습니다.');
  expect(fresh()).toHaveLength(0);
  expect(screen.getByTestId('notification-read-all')).toBeDisabled();
  await user.keyboard('{Escape}');
  await release();
  expect(bell()).toHaveFocus();
  expect(screen.queryByTestId('notification-drawer')).not.toBeInTheDocument();
});

it('수 확인이 끝나기 전에 닫으면 목록을 다시 요청하지 않는다', async () => {
  const { server, user, release } = await setup();
  server.pause = count;
  await activate();
  await user.keyboard('{Escape}');
  await release();
  expect(server.calls).toEqual([count]);
});

it('활성화 시 목록 조회가 실패해도 다시 시도할 수 있다', async () => {
  const { server, user } = await setup();
  server.fail = list;
  await activate();
  const retry = await screen.findByRole('button', { name: '다시 시도' });
  expect(fresh()).toHaveLength(0);
  server.fail = '';
  await user.click(retry);
  await waitFor(() => expect(fresh()).toHaveLength(4));
  expect(server.calls).toEqual([count, list, count, list]);
});

it('수 확인 중에는 이전 행의 동작을 막고 실패하면 목록을 강제로 조회하지 않는다', async () => {
  const { server, release } = await setup();
  server.pause = count;
  server.fail = count;
  fresh()[0].focus();
  await activate();
  expect(fresh()[0]).toBeDisabled();
  expect(screen.getByTestId('notification-read-all')).toBeDisabled();
  expect(screen.getByTestId('notification-drawer')).toContainElement(document.activeElement as HTMLElement);
  await release();
  expect(server.calls).toEqual([count]);
  expect(screen.queryByTestId('notification-badge')).not.toBeInTheDocument();
});

it('창을 다시 떠난 뒤 도착한 수 확인은 새 목록을 열지 않는다', async () => {
  const { server, release } = await setup();
  server.pause = count;
  await activate();
  fireEvent.blur(window);
  await release();
  expect(server.calls).toEqual([count]);
});

it('재개할 때 임시로 맨 위에 표시한 읽은 행은 새 목록의 이동 버튼으로 사용하지 않는다', async () => {
  const { server, user, release } = await setup();
  await user.click(fresh()[2]);
  await waitFor(() => expect(fresh()).toHaveLength(3));
  await user.keyboard('{Escape}');
  server.pause = list;
  await user.click(bell());
  const pending = screen.getByTestId('notification-item');
  expect(pending).toHaveAttribute('data-unread', 'false');
  expect(pending.querySelector('button')).toBeNull();
  await release();
  const rows = screen.getAllByTestId('notification-item');
  expect(rows).toHaveLength(4);
  expect(rows[0]).toHaveAttribute('data-unread', 'true');
  expect(rows[2]).toHaveAttribute('data-unread', 'false');
  expect(rows[2].querySelector('button')).toBeEnabled();
});
