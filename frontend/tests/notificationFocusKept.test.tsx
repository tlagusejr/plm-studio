/// <reference types="vitest/jsdom" />
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

beforeEach(() => { vi.stubGlobal('localStorage', jsdom.window.localStorage); });
afterEach(() => { vi.unstubAllGlobals(); });

/** 읽음 응답과 그 뒤의 수 응답을 각각 붙잡는다. 첫 행은 이동 주소가 없는 대상이다. */
async function setup({ readFails = false } = {}) {
  const gates: Record<string, () => void> = {};
  const wait = (name: string) => new Promise<void>((resolve) => { gates[name] = resolve; });
  const calls: string[] = [];
  const read = new Set<string>();
  let hold = false;
  stubFetch(async ({ apiPath, method }) => {
    if (!apiPath.startsWith('/notifications')) return undefined;
    calls.push(`${method} ${apiPath}`);
    if (method === 'POST') {
      if (hold) await wait('read');
      if (readFails) return apiErrorResponse(503, 'INTERNAL_ERROR');
      (apiPath.endsWith('read-all') ? ['0', '1', '2', '3'] : [apiPath.split('/')[2]]).forEach((id) => read.add(id));
      return new Response(null, { status: 204 });
    }
    if (apiPath.endsWith('unread-count')) {
      const count = 4 - read.size;
      if (hold) await wait('count');
      return jsonResponse({ count });
    }
    return jsonResponse({ items: ['0', '1', '2', '3'].map((id) => ({
      id, category: 'ASSIGNED', title: '담당', message: '담당', targetModule: 'PMS', targetType: id === '0' ? 'UNKNOWN' : 'TASK',
      targetId: id, scopeId: 'p', createdAt: '2026-12-26T01:00:00Z', readAt: read.has(id) ? '2026-12-26T02:00:00Z' : null,
    })) });
  }, { emptyProjects: true });
  render(<MemoryRouter><SessionProvider initialLogin="pm"><I18nProvider><UnsavedChangesProvider>
    <AppShell><p>작업</p></AppShell>
  </UnsavedChangesProvider></I18nProvider></SessionProvider></MemoryRouter>);
  const user = userEvent.setup();
  await screen.findByTestId('notification-badge');
  await user.click(screen.getByTestId('notification-bell'));
  const rows = await screen.findAllByTestId('notification-item');
  await act(async () => {});
  const row = (i: number) => within(rows[i]).getAllByRole('button');
  calls.length = 0;
  hold = true;
  const release = (name: string) => act(async () => { gates[name](); });
  return { user, rows, row, calls, release, drawer: screen.getByTestId('notification-drawer') };
}

const readAll = () => screen.getByTestId('notification-read-all');

it.each(['같은 행 이동', '같은 행 읽음', '다른 행 이동', '다른 행 읽음', '모두 읽음', '닫기 버튼'])('읽음을 기다리다 %s 버튼으로 옮긴 초점을 목록 안에 남긴다', async (to) => {
  const { user, rows, row, calls, release, drawer } = await setup();
  row(1)[1].focus();
  await user.keyboard('{Enter}');
  expect(rows[1]).toHaveFocus();
  const close = within(drawer).getAllByRole('button')[0];
  const target = { '같은 행 이동': row(1)[0], '같은 행 읽음': row(1)[1], '다른 행 이동': row(2)[0], '다른 행 읽음': row(2)[1], '모두 읽음': readAll(), '닫기 버튼': close }[to]!;
  act(() => target.focus());
  await release('read');
  const expected = to.startsWith('같은') ? rows[1] : to.startsWith('다른') ? rows[2] : to === '닫기 버튼' ? close : readAll().closest('[tabindex="-1"]');
  expect(expected).toHaveFocus();
  await release('count');
  // 응답이 끝난 뒤에는 초점을 다시 옮기지 않는다.
  expect(expected).toHaveFocus();
  if (to.startsWith('다른')) {
    await user.tab();
    expect(row(2)[0]).toHaveFocus();
  }
  await user.keyboard('{Escape}');
  expect(screen.getByTestId('notification-bell')).toHaveFocus();
  expect(calls).toEqual(['POST /notifications/1/read', 'GET /notifications/unread-count']);
});

it('모두 읽음을 기다리다 행으로 옮긴 초점은 그 행에 남긴다', async () => {
  const { user, rows, row, release } = await setup();
  await user.click(readAll());
  act(() => row(2)[1].focus());
  await release('read');
  expect(rows[2]).toHaveFocus();
  await release('count');
  expect(rows[2]).toHaveFocus();
});

it('이동 주소가 없는 알림을 열어도 초점을 그 행에 남긴다', async () => {
  const { user, rows, row, calls, release } = await setup();
  row(0)[0].focus();
  await user.keyboard('{Enter}');
  await release('read');
  expect(rows[0]).toHaveFocus();
  await release('count');
  expect(rows[0]).toHaveFocus();
  await user.tab();
  expect(row(0)[0]).toHaveFocus();
  expect(calls).toEqual(['POST /notifications/0/read', 'GET /notifications/unread-count']);
});

it('읽음이 실패하면 옮긴 초점을 건드리지 않는다', async () => {
  const { user, row, calls, release } = await setup({ readFails: true });
  row(1)[1].focus();
  await user.keyboard('{Enter}');
  act(() => row(2)[1].focus());
  await release('read');
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(row(2)[1]).toHaveFocus();
  expect(calls).toHaveLength(1);
});

it('기다리는 동안 닫으면 늦은 응답이 초점을 가져가지 않는다', async () => {
  const { user, row, release } = await setup();
  row(1)[1].focus();
  await user.keyboard('{Enter}');
  act(() => row(2)[0].focus());
  await user.keyboard('{Escape}');
  await release('read');
  await release('count');
  expect(screen.getByTestId('notification-bell')).toHaveFocus();
  expect(screen.queryByTestId('notification-drawer')).toBeNull();
});

it('이동을 기다리다 창을 떠났다 돌아와 수만 확인할 때도 초점을 그 행에 남긴다', async () => {
  const { user, rows, row, calls, release } = await setup();
  row(1)[0].focus();
  await user.keyboard('{Enter}');
  fireEvent.blur(window);
  await act(async () => { fireEvent.focus(window); });
  expect(rows[1]).toHaveFocus();
  await release('count');
  expect(rows[1]).toHaveFocus();
  expect(calls).toEqual(['POST /notifications/1/read', 'GET /notifications/unread-count']);
});
