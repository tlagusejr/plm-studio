/// <reference types="vitest/jsdom" />
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { SessionProvider, useSession } from '../src/context/SessionContext';
import { UnsavedChangesProvider, useUnsavedGuard } from '../src/context/UnsavedChangesContext';
import { LoginPage } from '../src/features/auth/LoginPage';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

const COUNT = 'GET /notifications/unread-count';
const LIST = 'GET /notifications?limit=50';
const ME = 'GET /auth/me';
const READ = 'POST /notifications/x1/read';

/** 브라우저의 탭 사이 통로. */
class Channel {
  static open = new Set<Channel>();
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Channel.open.add(this);
  }
  postMessage(data: unknown) {
    for (const c of Channel.open) if (c !== this && c.name === this.name) c.onmessage?.({ data });
  }
  close() {
    Channel.open.delete(this);
  }
}

const setCookie = (value: string | null) => {
  document.cookie = value === null ? 'PLM_CSRF=; max-age=0; path=/' : `PLM_CSRF=${value}; path=/`;
};

beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  vi.stubGlobal('BroadcastChannel', Channel);
  Channel.open.clear();
  setCookie('login-1');
  window.history.replaceState(null, '', '/projects');
});
afterEach(() => {
  setCookie(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const account = (login: string) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'USER', mustChangePassword: false, authMode: 'SESSION' });
const Where = () => {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
};
/** 화면을 떠나거나 로그인 화면이 되면 사라지는 초안. */
const Draft = () => {
  const [text, setText] = useState('');
  useUnsavedGuard(text !== '', () => setText(''));
  return <input aria-label="초안" value={text} onChange={(e) => setText(e.target.value)} />;
};
const Screen = () => {
  const { currentUser, meLoading } = useSession();
  if (!currentUser) return meLoading ? null : <LoginPage />;
  return (
    <AppShell>
      <Draft />
    </AppShell>
  );
};

/** 인증은 요청을 받을 때 끝나고, hold는 그 응답의 도착만 붙잡는다. */
function openTab({ read = true } = {}) {
  const readAt = read ? '2026-12-26T01:30:00Z' : null;
  const server = { login: 'pm' as string | null, broken: null as string | null };
  const items = ['x1', 'x2'].map((id) => ({
    id, category: 'APPROVAL_REQUESTED', title: '서버 제목', message: '서버 내용', targetModule: 'PMS', targetType: 'APPROVAL',
    targetId: `ap-${id}`, scopeId: 'p1', readAt, createdAt: '2026-12-26T01:02:03Z',
  }));
  const calls: string[] = [];
  let held: { call: string; done: Promise<void>; arrived: boolean } | null = null;
  const hold = (call: string) => {
    let release!: () => void;
    const entry = { call, done: new Promise<void>((r) => (release = r)), arrived: false };
    held = entry;
    return { arrived: () => waitFor(() => expect(entry.arrived).toBe(true)), release: () => act(async () => release()) };
  };
  const reply = (call: string, headers: Headers): Response => {
    if (call === 'GET /demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (!server.login) return apiErrorResponse(401, 'UNAUTHENTICATED');
    if (call === ME) return jsonResponse(account(server.login));
    if (!call.includes('/notifications')) return jsonResponse({ items: [] });
    if (headers.get('X-Expected-User-Id') !== `u-${server.login}`) return apiErrorResponse(401, 'UNAUTHENTICATED');
    if (call === server.broken) return apiErrorResponse(500, 'INTERNAL_ERROR');
    if (call === COUNT) return jsonResponse({ count: items.filter((n) => !n.readAt).length });
    if (call === LIST) return jsonResponse({ items });
    items[0].readAt = '2026-12-26T02:00:00Z';
    return new Response(null, { status: 204 });
  };
  stubFetch(
    async (req) => {
      const call = `${req.method} ${req.apiPath}`;
      calls.push(call);
      const res = reply(call, req.headers);
      const entry = held;
      if (entry?.call === call) {
        held = null;
        entry.arrived = true;
        await entry.done;
      }
      if (req.signal?.aborted) throw new DOMException('취소', 'AbortError');
      return res;
    },
    { users: false },
  );
  render(
    <BrowserRouter>
      <SessionProvider>
        <I18nProvider>
          <UnsavedChangesProvider>
            <Screen />
          </UnsavedChangesProvider>
        </I18nProvider>
      </SessionProvider>
      <Where />
    </BrowserRouter>,
  );
  return { server, calls, hold, user: userEvent.setup() };
}
type Tab = ReturnType<typeof openTab>;

const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 30)));
const drawer = () => screen.queryByTestId('notification-drawer');
const notice = () => screen.queryByTestId('notification-canceled');
const row = () => within(screen.getAllByTestId('notification-item')[0]).getAllByRole('button')[0];
const openList = async ({ user }: Tab) => {
  await user.click(screen.getByTestId('notification-bell'));
  await waitFor(() => expect(screen.getAllByTestId('notification-item')).toHaveLength(2));
  await settle();
};
const writeDraft = async ({ user }: Tab) => {
  await waitFor(() => expect(screen.getByTestId('notification-bell')).toBeEnabled());
  await user.type(screen.getByLabelText('초안'), '쓰던 글');
};
/** 초안을 둔 채 알림을 누르고 "버리고 이동"을 골라 재확인을 기다린다. */
const recheck = async (tab: Tab) => {
  await writeDraft(tab);
  await openList(tab);
  await tab.user.click(row());
  await screen.findByTestId('unsaved-changes-modal');
  const late = tab.hold(COUNT);
  await tab.user.click(screen.getByTestId('unsaved-leave-btn'));
  await late.arrived();
  return late;
};
const kept = () => {
  expect(screen.getByTestId('where')).toHaveTextContent(/^\/projects$/);
  expect(screen.getByLabelText('초안')).toHaveValue('쓰던 글');
  expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
  expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
};
const signal = () => act(async () => new Channel('plm_studio_account_change').postMessage(null));
const blur = () => act(async () => void fireEvent.blur(window));
const focus = () => act(async () => void fireEvent.focus(window));
/** 다른 창에서 로그아웃하거나 로그인한다. 이 창에 보내는 신호는 따로 부른다. */
const sign = ({ server }: Tab, login: string | null) => {
  server.login = login;
  setCookie(login && `login-${Math.random()}`);
};

const orders: Record<string, (tab: Tab) => Promise<void>> = {
  '신호만': async (tab) => {
    sign(tab, null);
    await signal();
  },
  '신호 다음 blur': async (tab) => {
    sign(tab, null);
    await signal();
    await blur();
  },
  'blur 다음 신호': async (tab) => {
    await blur();
    sign(tab, null);
    await signal();
  },
  '로그아웃 뒤 blur, 늦은 신호': async (tab) => {
    sign(tab, null);
    await blur();
    await settle();
    await signal();
  },
};

describe('재확인을 기다리는 동안 다른 창에서 로그아웃한 경우', () => {
  const cases = Object.keys(orders).flatMap((order) => ['성공', '실패', '시간 초과'].map((end) => [order, end] as const));
  it.each(cases)('%s, 늦은 확인 %s: 조회하지 않고 초안을 지키며, 같은 사용자가 다시 로그인하면 이어서 쓴다', async (order, end) => {
    const tab = openTab();
    await writeDraft(tab);
    await openList(tab);
    await tab.user.click(row());
    await screen.findByTestId('unsaved-changes-modal');
    if (end === '실패') tab.server.broken = COUNT;
    const late = tab.hold(COUNT);
    if (end === '시간 초과') vi.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByTestId('unsaved-leave-btn')));
    expect(tab.calls.at(-1)).toBe(COUNT);
    tab.server.broken = null;
    const before = tab.calls.length;
    vi.useRealTimers();
    await orders[order](tab);
    await settle();
    kept();
    expect(screen.getByRole('alert')).toHaveTextContent('이동을 취소했습니다');
    if (end !== '시간 초과') await late.release();
    await settle();
    expect(tab.calls.slice(before)).toEqual([]);
    kept();

    sign(tab, 'pm');
    await signal();
    await settle();
    expect(tab.calls.slice(before)).toEqual([]);
    // 돌아오면 전처럼 수로 한 번 확인한다.
    await focus();
    await settle();
    expect(tab.calls.slice(before)).toEqual([COUNT]);
    kept();

    if (!drawer()) await openList(tab);
    await tab.user.click(row());
    await tab.user.click(await screen.findByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-x1'));
    expect(notice()).not.toBeInTheDocument();
  });

  it('신호로 취소하면 목록을 열지 않고 벨에 초점을 두며, 안내는 닫거나 목록을 열면 사라진다', async () => {
    const tab = openTab();
    const late = await recheck(tab);
    await signal();
    await late.release();
    await waitFor(() => expect(notice()).toHaveTextContent('이동을 취소했습니다'));
    expect(drawer()).not.toBeInTheDocument();
    expect(screen.getByTestId('notification-bell')).toHaveFocus();
    kept();
    await tab.user.click(within(notice()!).getByRole('button', { name: '안내 닫기' }));
    expect(notice()).not.toBeInTheDocument();
    expect(screen.getByTestId('notification-bell')).toHaveFocus();

    await openList(tab);
    await tab.user.click(row());
    await screen.findByTestId('unsaved-changes-modal');
    tab.hold(COUNT);
    await tab.user.click(screen.getByTestId('unsaved-leave-btn'));
    await signal();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    await openList(tab);
    expect(notice()).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['로그아웃', '다른 계정'])('%s 뒤에 사용자가 목록을 열면 전처럼 401로 끝낸다', async (who) => {
    const tab = openTab();
    const late = await recheck(tab);
    sign(tab, who === '로그아웃' ? null : 'qa');
    await signal();
    await late.release();
    kept();
    await tab.user.click(screen.getByTestId('notification-bell'));
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    expect(screen.queryByLabelText('초안')).not.toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
  });

  it.each(['로그아웃', '다른 계정'])('%s 뒤에 창을 다시 활성화하면 전처럼 확인하고 끝낸다', async (who) => {
    const tab = openTab();
    const late = await recheck(tab);
    sign(tab, who === '로그아웃' ? null : 'qa');
    await signal();
    await late.release();
    kept();
    const before = tab.calls.length;
    await focus();
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    expect(tab.calls.slice(before)).toEqual([COUNT, ME]);
    expect(notice()).not.toBeInTheDocument();
  });
});

describe('신호 없이 확인하지 못한 경우', () => {
  it.each(['성공', '실패', '시간 초과'])('그사이 로그아웃했고 늦은 확인이 %s여도 목록을 다시 조회해 초안을 지우지 않는다', async (end) => {
    const tab = openTab();
    await writeDraft(tab);
    await openList(tab);
    await tab.user.click(row());
    await screen.findByTestId('unsaved-changes-modal');
    if (end === '실패') tab.server.broken = COUNT;
    const late = tab.hold(COUNT);
    if (end === '시간 초과') vi.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByTestId('unsaved-leave-btn')));
    const before = tab.calls.length;
    sign(tab, null);
    if (end === '시간 초과') {
      await act(async () => vi.advanceTimersByTimeAsync(10_100));
      vi.useRealTimers();
    } else await late.release();
    await settle();
    kept();
    expect(within(drawer()!).getByRole('alert')).toHaveTextContent(end === '성공' ? '이동을 취소했습니다' : '이동하지 않았습니다');
    // 받아 둔 목록을 그대로 보여 준다.
    expect(screen.getAllByTestId('notification-item')).toHaveLength(2);
    expect(drawer()).toContainElement(document.activeElement as HTMLElement);
    expect(tab.calls.slice(before)).toEqual([]);

    // 사용자가 닫았다 다시 열면 새로 조회한다.
    sign(tab, 'pm');
    await tab.user.keyboard('{Escape}');
    await openList(tab);
    expect(tab.calls.slice(before).sort()).toEqual([COUNT, LIST].sort());
    kept();
  });
});

describe('첫 확인을 기다리는 동안', () => {
  it.each(['신호', 'blur'])('%s로 취소되면 늦게 끝난 읽음이 수를 다시 조회하지 않는다', async (how) => {
    const tab = openTab({ read: false });
    await writeDraft(tab);
    await openList(tab);
    const late = tab.hold(READ);
    await tab.user.click(row());
    await late.arrived();
    const before = tab.calls.length;
    sign(tab, null);
    await (how === '신호' ? signal() : blur());
    await late.release();
    await settle();
    expect(tab.calls.slice(before)).toEqual([]);
    kept();
    // 이미 끝난 읽음은 그대로 보여 준다.
    expect(screen.getAllByTestId('notification-item').map((n) => n.dataset.unread)).toEqual(['false', 'true']);

    sign(tab, 'pm');
    await focus();
    await waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent('1'));
    kept();
  });
});

it('초점을 잃어 다시 열린 목록은 늦은 로그아웃 신호가 오면 조회 없이 닫고 벨에 안내한다', async () => {
  const tab = openTab();
  const late = await recheck(tab);
  const before = tab.calls.length;
  await blur();
  await waitFor(() => expect(within(drawer()!).getByRole('alert')).toHaveTextContent('이동을 취소했습니다'));
  sign(tab, null);
  await signal();
  await late.release();
  await settle();
  kept();
  expect(tab.calls.slice(before)).toEqual([]);
  expect(drawer()).not.toBeInTheDocument();
  expect(notice()).toHaveTextContent('이동을 취소했습니다');
  expect(screen.getByTestId('notification-bell')).toHaveFocus();

  await focus();
  expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
  expect(tab.calls.slice(before)).toEqual([COUNT, ME]);
});

it.each(['이동', '한 건', '모두'])('신호 없이 로그아웃한 뒤 늦은 204만으로 초안을 지우지 않는다 (%s)', async (kind) => {
  const tab = openTab({ read: false });
  await writeDraft(tab);
  await openList(tab);
  const late = tab.hold(kind === '모두' ? 'POST /notifications/read-all' : READ);
  const button = kind === '이동' ? row() : kind === '모두' ? screen.getByTestId('notification-read-all') : screen.getAllByTestId('notification-read')[0];
  await tab.user.click(button);
  await late.arrived();
  const before = tab.calls.length;
  sign(tab, null);
  await late.release();
  await settle();
  expect(tab.calls.slice(before)).toEqual([]);
  kept();
  expect(screen.getAllByTestId('notification-item')[0]).toHaveAttribute('data-unread', 'false');
  await focus();
  expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
  expect(tab.calls.slice(before)).toEqual([COUNT, ME]);
});

it('계정 신호 없이 같은 사용자가 다시 로그인하면 늦은 읽음 뒤 활성화 시점에 수를 확인한다', async () => {
  const tab = openTab({ read: false });
  await writeDraft(tab);
  await openList(tab);
  const late = tab.hold(READ);
  await tab.user.click(row());
  await late.arrived();
  const before = tab.calls.length;
  sign(tab, 'pm');
  await late.release();
  await settle();
  kept();
  expect(tab.calls.slice(before)).toEqual([]);
  await focus();
  await waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent('1'));
  expect(tab.calls.slice(before)).toEqual([COUNT]);
  kept();
});
