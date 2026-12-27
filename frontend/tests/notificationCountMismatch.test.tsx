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

const bell = () => screen.getByTestId('notification-bell');
const badge = () => screen.queryByTestId('notification-badge')?.textContent ?? '0';
const rows = () => screen.queryAllByTestId('notification-item');
const fresh = () => rows().filter((row) => row.dataset.unread === 'true');
const readAll = () => screen.getByTestId('notification-read-all');
const activate = () => act(async () => { fireEvent.focus(window); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

/** 서버의 알림은 최신순이고 true가 안 읽은 것이다. beforeList는 수를 준 뒤 목록을 만들기 직전의 다른 창을 흉내 낸다. */
async function setup(total: number, { open = true } = {}) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = {
    unread: Array.from({ length: total }, () => true),
    ids: Array.from({ length: total }, (_, i) => `n${i}`),
    beforeList: null as (() => void) | null,
    recheck: '' as '' | 'fail' | 'pause',
    slowList: false,
    calls: [] as string[],
  };
  let listed = false;
  stubFetch(async ({ apiPath, method }) => {
    if (!apiPath.startsWith('/notifications')) return undefined;
    const kind = method === 'POST' ? 'write' : apiPath.endsWith('unread-count') ? 'count' : 'list';
    server.calls.push(kind);
    if (kind === 'write') {
      server.unread = server.unread.map((value, i) => value && !apiPath.endsWith('read-all') && !apiPath.includes(`/${server.ids[i]}/`));
      return new Response(null, { status: 204 });
    }
    if (kind === 'count') {
      const count = server.unread.filter(Boolean).length;
      const again = listed;
      listed = false;
      if (again && server.recheck === 'pause') await gate;
      if (again && server.recheck === 'fail') return apiErrorResponse(503, 'INTERNAL_ERROR');
      return jsonResponse({ count });
    }
    if (server.slowList) await new Promise((resolve) => setTimeout(resolve, 10));
    server.beforeList?.();
    server.beforeList = null;
    listed = true;
    return jsonResponse({ items: server.ids.slice(0, 50).map((id, i) => ({
      id, category: 'APPROVAL_REQUESTED', title: '결재', message: '결재 요청',
      targetModule: 'PMS', targetType: 'APPROVAL', targetId: id, scopeId: 'p',
      createdAt: '2026-12-26T01:00:00Z', readAt: server.unread[i] ? null : '2026-12-26T02:00:00Z',
    })) });
  }, { emptyProjects: true });
  render(<MemoryRouter><SessionProvider initialLogin="pm"><I18nProvider><UnsavedChangesProvider>
    <AppShell><p>작업</p></AppShell>
  </UnsavedChangesProvider></I18nProvider></SessionProvider></MemoryRouter>);
  const user = userEvent.setup();
  await screen.findByTestId('notification-badge');
  if (open) {
    await user.click(bell());
    await waitFor(() => expect(fresh()).toHaveLength(Math.min(50, total)));
    await settle();
  }
  server.calls.length = 0;
  listed = false;
  return { server, user, release: () => act(async () => release()) };
}

const readEverything = (server: { unread: boolean[] }) => () => { server.unread = server.unread.map(() => false); };
const readOnly = (server: { unread: boolean[] }, ...at: number[]) => () => {
  server.unread = server.unread.map((value, i) => value && !at.includes(i));
};

it.each([[4, '0'], [50, '0'], [60, '0'], [120, '0']])('수를 받은 뒤 다른 창이 모두 읽으면 수를 한 번만 다시 확인한다 (안 읽음 %i건)', async (total, expected) => {
  const { server } = await setup(total);
  server.beforeList = readEverything(server);
  await activate();
  await waitFor(() => expect(server.calls).toEqual(['count', 'list', 'count']));
  await waitFor(() => expect(badge()).toBe(expected));
  expect(screen.getByText('안 읽은 알림이 없습니다')).toBeInTheDocument();
  expect(fresh()).toHaveLength(0);
  expect(rows()).toHaveLength(Math.min(50, total));
  expect(readAll()).toBeDisabled();
  await settle();
  expect(server.calls).toEqual(['count', 'list', 'count']);
});

it('일부만 읽었으면 다시 확인한 수를 보여 주고 전체 읽음을 유지한다', async () => {
  const { server } = await setup(4);
  server.beforeList = readOnly(server, 1);
  await activate();
  await waitFor(() => expect(badge()).toBe('3'));
  expect(fresh()).toHaveLength(3);
  expect(readAll()).toBeEnabled();
  expect(server.calls).toEqual(['count', 'list', 'count']);
});

it('보이는 50건만 읽었으면 목록 밖의 안 읽은 수를 서버 값으로 보여 준다', async () => {
  const { server } = await setup(170);
  server.beforeList = () => { server.unread = server.unread.map((_, i) => i >= 50); };
  await activate();
  await waitFor(() => expect(server.calls).toEqual(['count', 'list', 'count']));
  await waitFor(() => expect(readAll()).toBeEnabled());
  expect(badge()).toBe('99+');
  expect(fresh()).toHaveLength(0);
});

it('이 창에서 모두 읽은 뒤 도착한 알림을 다른 창이 읽어도 수를 맞춘다', async () => {
  const { server, user } = await setup(60);
  await user.click(readAll());
  await waitFor(() => expect(badge()).toBe('0'));
  await settle();
  server.calls.length = 0;
  server.unread.unshift(true, true);
  server.ids.unshift('new1', 'new2');
  server.beforeList = readEverything(server);
  await activate();
  await waitFor(() => expect(server.calls).toEqual(['count', 'list', 'count']));
  await waitFor(() => expect(badge()).toBe('0'));
});

it.each([
  ['변화 없음', 4, () => {}],
  ['목록이 가득 찬 채 변화 없음', 120, () => {}],
  ['떠난 사이 모두 읽음', 60, (s: any) => readEverything(s)()],
  ['떠난 사이 한 건 읽음', 120, (s: any) => readOnly(s, 3)()],
  ['떠난 사이 목록 밖의 알림 읽음', 120, (s: any) => readOnly(s, 90)()],
  ['떠난 사이 보이는 50건만 읽음', 120, (s: any) => { s.unread = s.unread.map((_: boolean, i: number) => i >= 50); }],
  ['떠난 사이 한 건 읽고 두 건 도착', 120, (s: any) => { readOnly(s, 3)(); s.unread.unshift(true, true); s.ids.unshift('new1', 'new2'); }],
])('수와 목록이 맞으면 다시 묻지 않는다 (%s)', async (_name, total, change) => {
  const { server } = await setup(total);
  change(server);
  await activate();
  await waitFor(() => expect(readAll().hasAttribute('disabled')).toBe(!server.unread.some(Boolean)));
  await settle();
  expect(server.calls).toEqual(['count', 'list']);
});

it('이 창에서 읽은 뒤 돌아와도 맞는 수를 다시 묻지 않는다', async () => {
  const { server, user } = await setup(120);
  await user.click(screen.getAllByTestId('notification-read')[2]);
  await waitFor(() => expect(readAll()).toBeEnabled());
  server.calls.length = 0;
  await activate();
  await settle();
  expect(server.calls).toEqual(['count', 'list']);
});

it('목록을 처음 여는 사이 다른 창이 모두 읽어도 닫지 않고 수를 맞춘다', async () => {
  const { server, user } = await setup(4, { open: false });
  // 열 때는 두 조회를 함께 보낸다. 서버가 목록을 나중에 만들면 어긋난다.
  server.slowList = true;
  server.beforeList = readEverything(server);
  await user.click(bell());
  await waitFor(() => expect(rows()).toHaveLength(4));
  await settle();
  expect(server.calls).toEqual(['list', 'count', 'count']);
  expect(badge()).toBe('0');
  expect(readAll()).toBeDisabled();
});

it.each(['실패', '재이탈', '닫기'])('다시 확인하는 중 %s하면 추측한 수로 동작을 허용하지 않는다', async (mode) => {
  const { server, user, release } = await setup(4);
  server.beforeList = readEverything(server);
  server.recheck = mode === '실패' ? 'fail' : 'pause';
  await activate();
  await waitFor(() => expect(server.calls).toEqual(['count', 'list', 'count']));
  if (mode !== '실패') {
    expect(readAll()).toBeDisabled();
    expect(screen.getByText('알림을 갱신하고 있습니다.')).toBeInTheDocument();
  }
  if (mode === '재이탈') fireEvent.blur(window);
  if (mode === '닫기') await user.keyboard('{Escape}');
  await release();
  await settle();
  expect(server.calls).toEqual(['count', 'list', 'count']);
  if (mode === '닫기') {
    expect(bell()).toHaveFocus();
    expect(badge()).toBe('0');
    return;
  }
  expect(screen.getByRole('alert')).toHaveTextContent('안 읽은 알림 수를 확인하지 못했습니다.');
  expect(rows()).toHaveLength(0);
  expect(readAll()).toBeDisabled();
  server.recheck = '';
  if (mode === '실패') await user.click(screen.getByRole('button', { name: '다시 시도' }));
  else await activate();
  await waitFor(() => expect(rows()).toHaveLength(4));
  await settle();
  expect(badge()).toBe('0');
  expect(fresh()).toHaveLength(0);
  expect(server.calls).toEqual(['count', 'list', 'count', 'count', 'list']);
});

it('목록을 받기 전에 다시 떠났으면 자동으로 묻지 않고 돌아왔을 때 새로 확인한다', async () => {
  const { server } = await setup(4);
  server.beforeList = () => { readEverything(server)(); fireEvent.blur(window); };
  await activate();
  await settle();
  expect(server.calls).toEqual(['count', 'list']);
  await activate();
  await settle();
  expect(server.calls).toEqual(['count', 'list', 'count', 'list']);
  expect(badge()).toBe('0');
  expect(readAll()).toBeDisabled();
});
