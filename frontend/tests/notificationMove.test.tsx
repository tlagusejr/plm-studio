/// <reference types="vitest/jsdom" />
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../src/App';
import type { AppNotification } from '../src/api/notifications';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider, useUnsavedGuard } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, demoSessionResponse, jsonResponse, stubFetch, type MockRequest } from './httpMocks';

const COUNT = 'GET /notifications/unread-count';
const LIST = 'GET /notifications?limit=50';
const ME = 'GET /auth/me';

/** 브라우저의 탭 사이 통로. 보낸 내용을 모두 적는다. */
class Channel {
  static open = new Set<Channel>();
  static sent: unknown[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Channel.open.add(this);
  }
  postMessage(data: unknown) {
    Channel.sent.push([this.name, data]);
    for (const c of Channel.open) if (c !== this && c.name === this.name) c.onmessage?.({ data });
  }
  close() {
    Channel.open.delete(this);
  }
}

const setCookie = (value: string | null) => {
  document.cookie = value === null ? 'PLM_CSRF=; max-age=0; path=/' : `PLM_CSRF=${value}; path=/`;
};
let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  vi.stubGlobal('BroadcastChannel', Channel);
  Channel.open.clear();
  Channel.sent = [];
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  setCookie('login-1');
});
afterEach(() => {
  setCookie(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const account = (login: string) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'USER', mustChangePassword: false, authMode: 'SESSION' });
/** own은 이 사용자만의 결재, shared는 두 사용자가 함께 받은 결재. */
const notice = (id: string, targetId: string, readAt: string | null = null): AppNotification => ({
  id, category: 'APPROVAL_REQUESTED', title: '서버 제목', message: '서버 내용', targetModule: 'PMS', targetType: 'APPROVAL',
  targetId, scopeId: 'p1', readAt, createdAt: '2026-12-26T01:02:03Z',
});

const Where = () => {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
};
const discard = vi.fn();
/** 화면의 초안. 저장이 끝나거나 새 초안이 생기는 일을 테스트가 일으킨다. */
let setDrafts: (next: { first: boolean; second: boolean }) => void;
const Draft = () => {
  const [drafts, set] = useState({ first: true, second: false });
  setDrafts = set;
  useUnsavedGuard(drafts.first, discard);
  useUnsavedGuard(drafts.second, discard);
  return <p>초안</p>;
};

/** 모든 탭이 함께 쓰는 쿠키를 가진 서버. 인증은 요청을 받을 때 끝나고, hold는 그 응답의 도착만 붙잡는다. */
function openTab({ demo = false, draft = false, read = false } = {}) {
  const readAt = read ? '2026-12-26T01:30:00Z' : null;
  const server = {
    login: 'pm' as string | null,
    boxes: { pm: [notice('x1', 'own', readAt), notice('x2', 'shared', readAt)], qa: [notice('y1', 'shared'), notice('y2', 'other'), notice('y3', 'other2')] } as Record<string, AppNotification[]>,
    broken: null as ((call: string) => Response | undefined) | null,
  };
  const calls: string[] = [];
  const holds: { match: (call: string) => boolean; done: Promise<void>; arrived: boolean }[] = [];
  const hold = (match: (call: string) => boolean) => {
    let release!: () => void;
    const entry = { match, done: new Promise<void>((r) => (release = r)), arrived: false };
    holds.push(entry);
    return {
      arrived: () => waitFor(() => expect(entry.arrived).toBe(true)),
      release: () => act(async () => {
        release();
        await new Promise((r) => setTimeout(r, 20));
      }),
    };
  };
  const reply = (req: MockRequest, call: string): Response | undefined => {
    if (call === 'POST /auth/login') {
      if (req.body.password === 'wrong') return apiErrorResponse(401, 'UNAUTHENTICATED');
      server.login = req.body.login;
      return jsonResponse(account(req.body.login));
    }
    if (call === 'POST /auth/logout') return server.broken?.(call) ?? new Response(null, { status: 204 });
    const login = demo ? req.demoUser : server.login;
    if (req.apiPath.startsWith('/notifications')) {
      const broken = server.broken?.(call);
      if (broken) return broken;
      if (!login || req.headers.get('X-Expected-User-Id') !== `u-${login}`) return apiErrorResponse(401, 'UNAUTHENTICATED');
      const box = server.boxes[login] ?? [];
      if (call === COUNT) return jsonResponse({ count: box.filter((n) => !n.readAt).length });
      if (call === LIST) return jsonResponse({ items: box });
      const id = /^\/notifications\/([^/]+)\/read$/.exec(req.apiPath)?.[1];
      for (const n of box) if (n.id === id) n.readAt ??= '2026-12-26T02:00:00Z';
      return new Response(null, { status: 204 });
    }
    if (demo) return demoSessionResponse(req) ?? jsonResponse({ items: [] });
    if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (!login) return apiErrorResponse(401, 'UNAUTHENTICATED');
    return call === ME ? jsonResponse(account(login)) : jsonResponse({ items: [] });
  };
  stubFetch(
    async (req) => {
      const call = `${req.method} ${req.apiPath}`;
      calls.push(call);
      const res = reply(req, call);
      const at = holds.findIndex((h) => h.match(call));
      if (at >= 0) {
        const [entry] = holds.splice(at, 1);
        entry.arrived = true;
        await entry.done;
      }
      if (req.signal?.aborted) throw new DOMException('취소', 'AbortError');
      return res;
    },
    { users: false },
  );
  const Router = ({ children }: { children: React.ReactNode }) => (draft ? <BrowserRouter>{children}</BrowserRouter> : <MemoryRouter initialEntries={['/projects']}>{children}</MemoryRouter>);
  if (draft) window.history.replaceState(null, '', '/projects');
  render(
    <Router>
      {draft ? (
        <SessionProvider>
          <I18nProvider>
            <UnsavedChangesProvider>
              <AppShell>
                <Draft />
              </AppShell>
            </UnsavedChangesProvider>
          </I18nProvider>
        </SessionProvider>
      ) : (
        <App />
      )}
      <Where />
    </Router>,
  );
  return { server, calls, hold, user: userEvent.setup() };
}
type Tab = ReturnType<typeof openTab>;

const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 30)));
const where = () => screen.getByTestId('where').textContent;
const stayed = ({ calls }: Tab) => {
  expect(where()).toBe('/projects');
  expect(calls.filter((c) => c.includes('/approvals'))).toEqual([]);
};
const canceled = () => waitFor(() => expect(within(screen.getByTestId('notification-drawer')).getByRole('alert')).toHaveTextContent('이동을 취소했습니다'));
const openList = async ({ user }: Tab) => {
  await waitFor(() => expect(screen.getByTestId('notification-bell')).toBeEnabled());
  await user.click(screen.getByTestId('notification-bell'));
  await waitFor(() => expect(screen.getAllByTestId('notification-item')).toHaveLength(2));
  await settle();
};
const row = (i: number) => within(screen.getAllByTestId('notification-item')[i]).getAllByRole('button')[0];
const isConfirm = (read: boolean) => (call: string) => (read ? call === COUNT : call.endsWith('/read'));

/** 다른 창에서 로그아웃하고 그 사용자로 로그인한다. 이 창에는 초점 사건이 없다. */
const switchAccount = ({ server }: Tab, login: string, { signal = true } = {}) => act(async () => {
  server.login = login;
  setCookie(`login-${login}-${Math.random()}`);
  if (signal) new Channel('plm_studio_account_change').postMessage(null);
});
const blur = () => act(async () => void fireEvent.blur(window));
const focus = () => act(async () => void fireEvent.focus(window));
const show = (state: DocumentVisibilityState) => act(async () => {
  visibility = state;
  fireEvent(document, new Event('visibilitychange'));
});

describe('이동을 기다리는 동안 다른 창에서 계정이 바뀐 경우', () => {
  const leave: Record<string, (tab: Tab) => Promise<void>> = {
    '나란히 둔 창, 신호 있음': (tab) => switchAccount(tab, 'qa'),
    '나란히 둔 창, 신호 없음': (tab) => switchAccount(tab, 'qa', { signal: false }),
    '초점을 잃음': async (tab) => {
      await blur();
      await switchAccount(tab, 'qa', { signal: false });
    },
    '뒤 탭으로 숨음': async (tab) => {
      await show('hidden');
      await switchAccount(tab, 'qa', { signal: false });
    },
  };
  const cases = Object.keys(leave).flatMap((how) => [true, false].flatMap((read) => [0, 1].map((target) => [how, read ? '읽은' : '안 읽은', target ? '공동' : '단독', read, target] as const)));

  it.each(cases)('%s: %s %s 결재의 늦은 확인으로 옮기거나 결재를 조회하지 않는다', async (how, _read, _target, read, target) => {
    const tab = openTab({ read });
    await openList(tab);
    const late = tab.hold(isConfirm(read));
    await tab.user.click(row(target));
    await late.arrived();
    await leave[how](tab);
    await late.release();
    await settle();
    stayed(tab);
    if (read) await canceled();
    // 바뀌기 전에 끝난 읽음은 그대로 남고, 새 사용자의 알림은 그대로다.
    expect(tab.server.boxes.pm.map((n) => n.readAt !== null)).toEqual([read || target === 0, read || target === 1]);
    expect(tab.server.boxes.qa.every((n) => n.readAt === null)).toBe(true);

    await focus();
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    stayed(tab);
    expect(tab.calls.filter((c) => c === ME)).toHaveLength(2);
  });

  it('취소한 알림을 다시 누르면 새로 확인해 새 사용자에게 옮기지 않는다', async () => {
    const tab = openTab({ read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(1));
    await late.arrived();
    await switchAccount(tab, 'qa');
    await canceled();
    await tab.user.click(row(1));
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    await late.release();
    stayed(tab);
  });

  it('늦은 응답이 500이어도 옮기지 않는다', async () => {
    const tab = openTab({ read: true });
    await openList(tab);
    tab.server.broken = (call) => (call === COUNT ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await late.arrived();
    await switchAccount(tab, 'qa', { signal: false });
    await late.release();
    expect(await screen.findByRole('alert')).toHaveTextContent('이동하지 않았습니다');
    stayed(tab);
  });

  it('BroadcastChannel을 만들 수 없는 브라우저에서도 옮기지 않고, 화면은 정상으로 열린다', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const tab = openTab({ read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(1));
    await late.arrived();
    await act(async () => {
      tab.server.login = 'qa';
      setCookie('login-2');
    });
    await late.release();
    await canceled();
    stayed(tab);
  });
});

describe('로그인이 그대로인지 이 탭에서 비교할 수 없는 브라우저', () => {
  const unreadable = () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => {
      throw new DOMException('막힘', 'SecurityError');
    });
  };
  const slow = () => act(async () => new Promise<void>((r) => setTimeout(r, 320)));

  it.each([true, false])('늦은 응답은 믿지 않고 서버에 다시 물어, 계정이 바뀌었으면 옮기지 않는다 (읽음: %s)', async (read) => {
    unreadable();
    const tab = openTab({ read });
    await openList(tab);
    // CSRF 값도 읽지 못해 읽음은 보내기 전에 실패하고, 수를 물어 확인한다.
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(1));
    await late.arrived();
    await slow();
    tab.server.login = 'qa';
    await late.release();
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    stayed(tab);
    expect(tab.server.boxes.qa.every((n) => n.readAt === null)).toBe(true);
  });

  it('계정이 그대로면 한 번만 더 묻고 옮기며, 빠른 응답은 다시 묻지 않는다', async () => {
    unreadable();
    const tab = openTab({ read: true });
    await openList(tab);
    let before = tab.calls.length;
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await slow();
    await late.release();
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
    expect(tab.calls.slice(before).filter((c) => c === COUNT)).toHaveLength(2);
    await openList(tab);
    before = tab.calls.length;
    await tab.user.click(row(1));
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(tab.calls.slice(before).filter((c) => c === COUNT)).toHaveLength(1);
  });

  it('다시 물은 응답도 늦거나 실패하면 옮기지 않고 알리며, 다시 누르면 옮긴다', async () => {
    unreadable();
    const tab = openTab({ read: true });
    await openList(tab);
    for (const again of ['늦음', '실패']) {
      const first = tab.hold(isConfirm(true));
      await tab.user.click(row(0));
      await slow();
      const second = tab.hold(isConfirm(true));
      if (again === '실패') tab.server.broken = (call) => (call === COUNT ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined);
      await first.release();
      await second.arrived();
      if (again === '늦음') await slow();
      await second.release();
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('이동하지 않았습니다'));
      stayed(tab);
      tab.server.broken = null;
    }
    await tab.user.click(row(0));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
  });
});

describe('계정이 그대로인 경우', () => {
  it.each([true, false])('응답이 늦어도 창을 떠나지 않았으면 옮긴다 (읽음: %s)', async (read) => {
    const tab = openTab({ read });
    await openList(tab);
    const late = tab.hold(isConfirm(read));
    await tab.user.click(row(0));
    await late.arrived();
    await late.release();
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
    expect(tab.calls.filter((c) => c === ME)).toHaveLength(1);
  });

  it('창을 떠났다 돌아오면 취소하고 로그인은 유지하며, 다시 누르면 옮긴다', async () => {
    const tab = openTab({ read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await late.arrived();
    await blur();
    await show('hidden');
    const before = tab.calls.length;
    // 탭을 되찾으면 두 사건이 이어서 온다.
    await act(async () => {
      visibility = 'visible';
      fireEvent(document, new Event('visibilitychange'));
      fireEvent.focus(window);
    });
    await late.release();
    await canceled();
    stayed(tab);
    // 돌아올 때 확인은 한 번이다.
    expect(tab.calls.slice(before)).toEqual([COUNT]);
    await tab.user.click(row(0));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
  });

  it('신호만으로는 조회하거나 로그아웃하지 않는다', async () => {
    const tab = openTab();
    await openList(tab);
    const before = tab.calls.length;
    await switchAccount(tab, 'pm');
    await settle();
    expect(tab.calls.slice(before)).toEqual([]);
    expect(screen.getAllByTestId('notification-item')).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('창을 떠나기 전에 보낸 수 조회는 돌아온 뒤의 확인으로 쓰지 않는다', async () => {
    const tab = openTab();
    await waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent('2'));
    const old = tab.hold((c) => c === COUNT);
    await focus();
    await old.arrived();
    await blur();
    await switchAccount(tab, 'qa', { signal: false });
    await focus();
    expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
    await old.release();
    expect(screen.getByTestId('auth-expired-notice')).toBeInTheDocument();
    expect(tab.calls.filter((c) => c === ME)).toHaveLength(2);
  });

  it('데모 모드에서는 다른 탭의 로그인과 무관하게 옮긴다', async () => {
    setCookie(null);
    const tab = openTab({ demo: true });
    await openList(tab);
    await tab.user.click(row(1));
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(tab.calls).not.toContain(ME);
  });
});

describe('기다리는 동안의 조작', () => {
  it('여는 중임을 알리고, 취소하면 목록에 남아 늦은 응답으로 옮기지 않는다', async () => {
    const tab = openTab();
    await openList(tab);
    const late = tab.hold(isConfirm(false));
    await tab.user.click(row(0));
    expect(screen.queryByTestId('notification-cancel-open')).not.toBeInTheDocument();
    const cancel = await screen.findByTestId('notification-cancel-open');
    expect(cancel.closest('[role="status"]')).toHaveTextContent('알림을 여는 중입니다');
    await tab.user.click(cancel);
    expect(screen.queryByTestId('notification-cancel-open')).not.toBeInTheDocument();
    expect(screen.getByTestId('notification-drawer')).toContainElement(document.activeElement as HTMLElement);
    await late.release();
    stayed(tab);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tab.server.boxes.pm[0].readAt).not.toBeNull();
  });

  it.each([true, false])('응답이 끝내 오지 않으면 10초 뒤 그만두고 알리며, 다시 누르면 옮긴다 (읽음: %s)', async (read) => {
    const tab = openTab({ read });
    await openList(tab);
    const never = tab.hold(isConfirm(read));
    vi.useFakeTimers();
    try {
      await act(async () => void fireEvent.click(row(0)));
      await act(async () => vi.advanceTimersByTimeAsync(9_900));
      expect(screen.getByTestId('notification-cancel-open')).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(screen.getByRole('alert')).toHaveTextContent('이동하지 않았습니다');
      expect(screen.queryByTestId('notification-cancel-open')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    await never.release();
    stayed(tab);
    await tab.user.click(row(0));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
  });

  it('0.3초가 지나야, 그리고 지나자마자 여는 중임을 알린다', async () => {
    const tab = openTab({ read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    vi.useFakeTimers();
    try {
      await act(async () => void fireEvent.click(row(0)));
      await act(async () => vi.advanceTimersByTimeAsync(299));
      expect(screen.queryByTestId('notification-cancel-open')).not.toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByTestId('notification-cancel-open')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    await late.release();
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
  });

  it('빠르게 열리면 여는 중이라고 알리지 않는다', async () => {
    const tab = openTab();
    await openList(tab);
    const seen = vi.fn();
    const watch = new MutationObserver(() => screen.queryByTestId('notification-cancel-open') && seen());
    watch.observe(document.body, { childList: true, subtree: true });
    await tab.user.click(row(0));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
    await new Promise((r) => setTimeout(r, 350));
    watch.disconnect();
    expect(seen).not.toHaveBeenCalled();
  });

  it('목록을 닫았다 다시 열어도 먼저 누른 이동은 일어나지 않는다', async () => {
    const tab = openTab({ read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await late.arrived();
    await tab.user.keyboard('{Escape}');
    await openList(tab);
    await late.release();
    stayed(tab);
    expect(screen.getByTestId('notification-drawer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['먼저', '나중에'])('다른 알림을 누르면 앞선 응답이 %s 와도 마지막에 누른 것만 연다', async (order) => {
    const tab = openTab();
    await openList(tab);
    const first = tab.hold((c) => c === 'POST /notifications/x1/read');
    const second = tab.hold((c) => c === 'POST /notifications/x2/read');
    await tab.user.click(row(0));
    await first.arrived();
    await tab.user.click(row(1));
    await second.arrived();
    if (order === '먼저') {
      await first.release();
      stayed(tab);
      await second.release();
    } else {
      await second.release();
      await first.release();
    }
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    await settle();
    expect(where()).toBe('/approvals?id=shared');
  });
});

describe('저장하지 않은 초안이 있는 화면', () => {
  const ask = async (tab: Tab) => {
    discard.mockClear();
    await openList(tab);
    await tab.user.click(row(1));
    return screen.findByTestId('unsaved-changes-modal');
  };

  it('계정이 그대로면 묻고, 취소하면 초안을 두고, 버리면 옮긴다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    await tab.user.click(screen.getByTestId('unsaved-stay-btn'));
    stayed(tab);
    expect(discard).not.toHaveBeenCalled();
    await ask(tab);
    await blur();
    await focus();
    await tab.user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(discard).toHaveBeenCalledOnce();
  });

  const leave = () => screen.getByTestId('unsaved-leave-btn');
  const modalClosed = () => expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
  const kept = (tab: Tab) => {
    stayed(tab);
    expect(discard).not.toHaveBeenCalled();
    expect(screen.getByText('초안')).toBeInTheDocument();
  };

  it.each([true, false])('묻는 동안 계정이 바뀌면 버리고 이동을 눌러도 초안을 버리거나 옮기지 않는다 (신호: %s)', async (signal) => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    await switchAccount(tab, 'qa', { signal });
    await tab.user.click(leave());
    await waitFor(modalClosed);
    stayed(tab);
    expect(discard).not.toHaveBeenCalled();
  });

  it('묻는 동안 같은 계정으로 다시 로그인했으면 새로 확인해 한 번만 버리고 옮긴다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    await switchAccount(tab, 'pm');
    await tab.user.click(leave());
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(discard).toHaveBeenCalledOnce();
  });

  it('확인이 실패하면 초안을 두고 목록에서 알리며, 다시 시도하면 옮긴다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    tab.server.broken = (call) => (call === COUNT ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined);
    await tab.user.click(leave());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('이동하지 않았습니다'));
    kept(tab);
    modalClosed();
    expect(screen.getByTestId('notification-drawer')).toContainElement(document.activeElement as HTMLElement);
    tab.server.broken = null;
    await tab.user.click(row(1));
    await tab.user.click(await screen.findByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(discard).toHaveBeenCalledOnce();
  });

  it('확인하는 동안 초안을 지키고, 여러 번 눌러도 한 번만 확인하고 옮긴다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const before = tab.calls.length;
    const late = tab.hold(isConfirm(true));
    await tab.user.click(leave());
    await tab.user.click(leave());
    expect(within(screen.getByTestId('unsaved-changes-modal')).getByRole('status')).toHaveTextContent('확인하는 중');
    expect(leave()).toHaveFocus();
    kept(tab);
    await late.release();
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(tab.calls.slice(before).filter((c) => c === COUNT)).toHaveLength(1);
    expect(discard).toHaveBeenCalledOnce();
    act(() => window.history.back());
    await waitFor(() => expect(where()).toBe('/projects'));
  });

  it.each<[string, (tab: Tab) => Promise<void>]>([
    ['계속 편집', async (tab) => tab.user.click(screen.getByTestId('unsaved-stay-btn'))],
    ['Escape', async (tab) => tab.user.keyboard('{Escape}')],
  ])('확인하는 동안 %s으로 취소하면 늦은 응답이 초안을 버리거나 옮기지 않는다', async (_name, cancel) => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(leave());
    await cancel(tab);
    modalClosed();
    await late.release();
    kept(tab);
    expect(screen.queryByTestId('notification-drawer')).not.toBeInTheDocument();
  });

  it('확인하는 동안 창을 떠나면 초안을 두고 취소하며, 늦은 응답으로 옮기지 않는다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(leave());
    await blur();
    await canceled();
    await late.release();
    kept(tab);
    modalClosed();
  });

  it('확인 응답이 오지 않으면 10초 뒤 초안을 두고 알린다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const never = tab.hold(isConfirm(true));
    vi.useFakeTimers();
    try {
      await act(async () => void fireEvent.click(leave()));
      await act(async () => vi.advanceTimersByTimeAsync(10_100));
      expect(screen.getByRole('alert')).toHaveTextContent('이동하지 않았습니다');
    } finally {
      vi.useRealTimers();
    }
    await never.release();
    kept(tab);
    modalClosed();
  });

  it('확인하는 동안 뒤로 가기를 누르면 그 이동만 묻고, 앞선 이동은 일어나지 않는다', async () => {
    const tab = openTab({ draft: true, read: true });
    window.history.replaceState({ idx: 0, key: 'a', usr: null }, '', '/dashboard');
    await act(async () => {
      window.history.pushState({ idx: 1, key: 'b', usr: null }, '', '/projects');
      setDrafts({ first: false, second: false });
    });
    // 라우터가 두 기록을 알도록 한 번 오간다.
    act(() => window.history.back());
    await waitFor(() => expect(where()).toBe('/dashboard'));
    act(() => window.history.forward());
    await waitFor(() => expect(where()).toBe('/projects'));
    act(() => setDrafts({ first: true, second: false }));
    await ask(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(leave());
    act(() => window.history.back());
    await waitFor(() => expect(within(screen.getByTestId('unsaved-changes-modal')).queryByRole('status')).not.toBeInTheDocument());
    await late.release();
    kept(tab);
    await tab.user.click(leave());
    await waitFor(() => expect(where()).toBe('/dashboard'));
    expect(discard).toHaveBeenCalledOnce();
    expect(tab.calls.filter((c) => c.includes('/approvals'))).toEqual([]);
  });

  it.each(['묻는 동안', '확인하는 동안'])('%s 앞선 저장이 끝나 초안이 없어져도 확인한 뒤 한 번만 옮긴다', async (when) => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const before = tab.calls.length;
    const late = tab.hold(isConfirm(true));
    if (when === '확인하는 동안') await tab.user.click(leave());
    await act(async () => setDrafts({ first: false, second: false }));
    await late.arrived();
    stayed(tab);
    await late.release();
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(tab.calls.slice(before).filter((c) => c === COUNT)).toHaveLength(1);
    expect(discard).not.toHaveBeenCalled();
  });

  it('앞선 저장이 끝났을 때 계정이 바뀌어 있으면 스스로 옮기지 않는다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    await switchAccount(tab, 'qa', { signal: false });
    await act(async () => setDrafts({ first: false, second: false }));
    await waitFor(modalClosed);
    await settle();
    stayed(tab);
  });

  it('확인하는 동안 새로 생긴 초안은 버리지 않고 다시 묻는다', async () => {
    const tab = openTab({ draft: true, read: true });
    await ask(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(leave());
    await act(async () => setDrafts({ first: true, second: true }));
    await late.release();
    await waitFor(() => expect(within(screen.getByTestId('unsaved-changes-modal')).queryByRole('status')).not.toBeInTheDocument());
    kept(tab);
    await tab.user.click(leave());
    await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
    expect(discard).toHaveBeenCalledTimes(2);
  });

  it('기다리다 취소되면 묻지 않고 초안을 그대로 둔다', async () => {
    const tab = openTab({ draft: true, read: true });
    discard.mockClear();
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await late.arrived();
    await switchAccount(tab, 'pm');
    await late.release();
    await canceled();
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
    expect(discard).not.toHaveBeenCalled();
    expect(screen.getByText('초안')).toBeInTheDocument();
  });
});

describe('로그인 상태가 바뀌었다는 신호', () => {
  it('로그인과 로그아웃이 성공했을 때만 아무 내용 없이 한 번씩 보낸다', async () => {
    const tab = openTab();
    await waitFor(() => expect(screen.getByTestId('notification-badge')).toBeInTheDocument());
    expect(Channel.sent).toEqual([]);

    tab.server.broken = (call) => (call === 'POST /auth/logout' ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined);
    await tab.user.click(screen.getByTestId('logout-btn'));
    await settle();
    expect(Channel.sent).toEqual([]);
    tab.server.broken = null;
    await tab.user.click(screen.getByTestId('logout-btn'));
    await tab.user.type(await screen.findByTestId('login-username-input'), 'qa');
    const signal = ['plm_studio_account_change', null];
    expect(Channel.sent).toEqual([signal]);

    await tab.user.type(screen.getByTestId('login-password-input'), 'wrong');
    await tab.user.click(screen.getByTestId('login-submit-btn'));
    await settle();
    expect(Channel.sent).toEqual([signal]);
    await tab.user.clear(screen.getByTestId('login-password-input'));
    await tab.user.type(screen.getByTestId('login-password-input'), 'synthetic1');
    await tab.user.click(screen.getByTestId('login-submit-btn'));
    await waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent('3'));
    expect(Channel.sent).toEqual([signal, signal]);
  });
});

describe('알림 확인과 다른 이동이 겹치는 순간', () => {
  it.each([
    ['성공', true, true], ['실패', true, true], ['성공', false, true], ['실패', false, true],
    ['성공', true, false], ['실패', true, false], ['성공', false, false], ['실패', false, false],
  ] as const)('첫 확인 중 뒤로 가기 후 늦은 %s 응답이 목적지를 바꾸지 않는다 (진행 %s, 읽음 %s)', async (response, proceed, read) => {
    const tab = openTab({ draft: true, read });
    window.history.replaceState({ idx: 0, key: 'previous', usr: null }, '', '/dashboard');
    window.history.pushState({ idx: 1, key: 'current', usr: null }, '', '/projects');
    act(() => setDrafts({ first: false, second: false }));
    act(() => window.history.back());
    await waitFor(() => expect(where()).toBe('/dashboard'));
    act(() => window.history.forward());
    await waitFor(() => expect(where()).toBe('/projects'));
    act(() => setDrafts({ first: true, second: false }));
    discard.mockClear();
    await openList(tab);
    if (response === '실패') tab.server.broken = (call) => (isConfirm(read)(call) ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined);
    const late = tab.hold(isConfirm(read));
    await tab.user.click(row(0));
    await late.arrived();
    act(() => window.history.back());
    await screen.findByTestId('unsaved-changes-modal');
    if (!proceed) await tab.user.click(screen.getByTestId('unsaved-stay-btn'));
    tab.server.broken = null;
    await late.release();
    stayed(tab);
    expect(discard).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    if (!proceed) {
      expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
      await tab.user.click(row(1));
      await tab.user.click(await screen.findByTestId('unsaved-leave-btn'));
      await waitFor(() => expect(where()).toBe('/approvals?id=shared'));
      expect(discard).toHaveBeenCalledOnce();
      return;
    }
    const before = tab.calls.length;
    await tab.user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe('/dashboard'));
    expect(tab.calls.slice(before)).not.toContain(COUNT);
    expect(discard).toHaveBeenCalledOnce();
  });

  it('데모에서도 일반 로그인이 생기면 이전 응답을 버리고 다시 누를 때 확인한다', async () => {
    const tab = openTab({ demo: true, read: true });
    await openList(tab);
    const late = tab.hold(isConfirm(true));
    await tab.user.click(row(0));
    await late.arrived();
    await switchAccount(tab, 'qa');
    await late.release();
    await canceled();
    stayed(tab);
    await tab.user.click(row(0));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
    expect(tab.calls).not.toContain(ME);
  });
});

describe('알림 성공 응답의 형식 확인', () => {
  const invalid = {
    HTML: () => new Response('<html>login</html>'),
    빈본문: () => new Response(null),
    빈객체: () => jsonResponse({}),
    음수: () => jsonResponse({ count: -1 }),
    소수: () => jsonResponse({ count: 0.5 }),
    다른상태: () => jsonResponse({ count: 0 }, 201),
  };
  for (const stage of ['읽음', '첫 확인', '재확인', '다른 계정에서 재확인']) {
    it.each(Object.entries(invalid))(`${stage} 중 %s 응답이면 읽음과 이동을 확정하지 않는다`, async (_, response) => {
      discard.mockClear();
      const tab = openTab({ draft: true, read: stage !== '읽음' });
      await openList(tab);
      const verify = stage.includes('재확인');
      if (verify) {
        await tab.user.click(row(0));
        await screen.findByTestId('unsaved-changes-modal');
        if (stage.startsWith('다른')) await switchAccount(tab, 'qa', { signal: false });
      }
      const before = tab.calls.length;
      const expected = stage === '읽음' ? 'POST /notifications/x1/read' : COUNT;
      tab.server.broken = (call) => call === expected ? response() : undefined;
      await tab.user.click(verify ? screen.getByTestId('unsaved-leave-btn') : row(0));
      await settle();
      expect(tab.calls.slice(before)).toEqual([expected]);
      expect(discard).not.toHaveBeenCalled();
      stayed(tab);
      expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      if (stage === '읽음') expect(screen.getAllByTestId('notification-item')[0]).toHaveAttribute('data-unread', 'true');
    });
  }

  it.each([0, 3])('정상 수 %i로 두 번 확인하면 한 번만 이동한다', async (count) => {
    discard.mockClear();
    const tab = openTab({ draft: true, read: true });
    await openList(tab);
    tab.server.broken = (call) => call === COUNT ? jsonResponse({ count }) : undefined;
    await tab.user.click(row(0));
    await tab.user.click(await screen.findByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe('/approvals?id=own'));
    expect(discard).toHaveBeenCalledOnce();
  });

  it('목록의 null 항목은 오류 안내로 처리하고 화면은 유지한다', async () => {
    const tab = openTab();
    tab.server.broken = (call) => call === LIST ? jsonResponse({ items: [null] }) : undefined;
    await waitFor(() => expect(screen.getByTestId('notification-bell')).toBeEnabled());
    await tab.user.click(screen.getByTestId('notification-bell'));
    expect(await screen.findByText(/알림을 불러오지 못했습니다/)).toBeInTheDocument();
    stayed(tab);
  });
});

it.each(['한 건', '모두'])('읽음 %s의 잘못된 200은 읽음으로 표시하지 않고 204로 재시도한다', async (kind) => {
  const tab = openTab();
  await openList(tab);
  const button = () => kind === '모두' ? screen.getByTestId('notification-read-all') : screen.getAllByTestId('notification-read')[0];
  tab.server.broken = (call) => call.startsWith('POST ') ? jsonResponse({ count: 0 }) : undefined;
  const before = tab.calls.length;
  await tab.user.click(button());
  expect(await screen.findByRole('alert')).toHaveTextContent('읽음으로 바꾸지 못했습니다');
  expect(tab.calls.slice(before)).toHaveLength(1);
  expect(screen.getAllByTestId('notification-read')).toHaveLength(2);
  tab.server.broken = null;
  await tab.user.click(button());
  await waitFor(() => expect(screen.queryAllByTestId('notification-read')).toHaveLength(kind === '모두' ? 0 : 1));
  stayed(tab);
});
