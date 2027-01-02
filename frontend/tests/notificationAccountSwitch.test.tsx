/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../src/App';
import type { AppNotification } from '../src/api/notifications';
import { apiErrorResponse, DEFAULT_DEMO_USERS, demoSessionResponse, jsonResponse, stubFetch, type MockRequest } from './httpMocks';

const COUNT = 'GET /notifications/unread-count';
const LIST = 'GET /notifications?limit=50';
const ME = 'GET /auth/me';
const SETTINGS = 'GET /settings/public';
const EXPECTED_USER = 'X-Expected-User-Id';

/** 서버가 로그인마다 새로 주는 값. 같은 로그인을 함께 쓰는 탭에서는 그대로다. 주지 않으면 화면은 로그인이 그대로인지 알 수 없다. */
const setLoginMark = (value: string | null) => {
  document.cookie = value === null ? 'PLM_CSRF=; max-age=0; path=/' : `PLM_CSRF=${value}; path=/`;
};

beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});
afterEach(() => {
  setLoginMark(null);
  vi.unstubAllGlobals();
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const account = (login: string) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'USER', mustChangePassword: false, authMode: 'SESSION' });
const notice = (id: string, targetId = `ap-${id}`): AppNotification => ({
  id, category: 'APPROVAL_REQUESTED', title: '서버 제목', message: '서버 내용', targetModule: 'PMS', targetType: 'APPROVAL',
  targetId, scopeId: 'p1', readAt: null, createdAt: '2026-12-26T01:02:03Z',
});

const Where = () => {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
};

/**
 * 이 탭의 화면과, 모든 탭이 함께 쓰는 쿠키를 가진 서버.
 *
 * [browser.cookie]를 바꾸면 다른 탭에서 로그아웃하고 그 사용자로 로그인한 것과 같다. 알림 경로는 실제 서버처럼
 * 화면의 사용자와 쿠키의 사용자가 다르면 401이다. 인증은 요청을 받을 때 끝나고, [browser.delay]는 그 뒤의 응답만 늦춘다.
 */
function openTab({ demo = false, start = '/projects' } = {}) {
  const browser = {
    cookie: 'pm' as string | null,
    boxes: { pm: [notice('x1')], qa: [notice('y1'), notice('y2'), notice('y3')] } as Record<string, AppNotification[]>,
    delay: undefined as ((call: string) => Promise<void> | undefined) | undefined,
    broken: undefined as ((call: string) => Response | undefined) | undefined,
  };
  const calls: string[] = [];
  /** 응답까지 끝난 요청. */
  const answers: string[] = [];
  const sentUsers: (string | null)[] = [];
  const reply = (req: MockRequest, call: string): Response | undefined => {
    if (req.apiPath === '/auth/login') {
      browser.cookie = req.body.login;
      return jsonResponse(account(req.body.login));
    }
    const login = demo ? req.demoUser : browser.cookie;
    if (req.apiPath.startsWith('/notifications')) {
      const sent = req.headers.get(EXPECTED_USER);
      sentUsers.push(sent);
      const broken = browser.broken?.(call);
      if (broken) return broken;
      if (!login || (sent !== null && sent !== `u-${login}`)) return apiErrorResponse(401, 'UNAUTHENTICATED');
      const box = browser.boxes[login] ?? [];
      if (call === COUNT) return jsonResponse({ count: box.filter((n) => !n.readAt).length });
      if (req.method === 'GET') return jsonResponse({ items: box });
      const id = /^\/notifications\/([^/]+)\/read$/.exec(req.apiPath)?.[1];
      if (id && !box.some((n) => n.id === id)) return apiErrorResponse(404, 'NOT_FOUND');
      for (const n of box) if (!id || n.id === id) n.readAt ??= '2026-12-26T02:00:00Z';
      return new Response(null, { status: 204 });
    }
    if (demo) return demoSessionResponse(req) ?? (req.method === 'GET' ? jsonResponse({ items: [] }) : undefined);
    if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (!login) return apiErrorResponse(401, 'UNAUTHENTICATED');
    if (call === ME) return jsonResponse(account(login));
    return req.method === 'GET' ? jsonResponse({ items: [] }) : undefined;
  };
  stubFetch(
    async (req) => {
      const call = `${req.method} ${req.apiPath}`;
      calls.push(call);
      const res = reply(req, call);
      await browser.delay?.(call);
      if (req.signal?.aborted) throw new DOMException('취소', 'AbortError');
      answers.push(call);
      return res;
    },
    { users: false },
  );
  render(
    <MemoryRouter initialEntries={[start]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
  return { browser, calls, answers, sentUsers, user: userEvent.setup() };
}

const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 50)));
const badge = (text: string) => waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent(text));
/** 화면을 열 때 나가는 요청 전부. 공개 설정 조회는 배지보다 늦을 수 있어, 모두 한 번씩 끝난 뒤를 기준으로 삼는다. */
const OPENING = ['GET /demo/users', ME, 'GET /projects', 'GET /auth/users', COUNT, 'GET /projects', SETTINGS].sort();
const opened = async ({ calls, answers }: ReturnType<typeof openTab>) => {
  await waitFor(() => expect([...answers].sort()).toEqual(OPENING));
  expect([...calls].sort()).toEqual(OPENING);
};
const activate = () => act(async () => void fireEvent.focus(window));
const openDrawer = async (user: ReturnType<typeof userEvent.setup>, count: number) => {
  await user.click(screen.getByTestId('notification-bell'));
  await waitFor(() => expect(screen.getAllByTestId('notification-item')).toHaveLength(count));
};
const firstNotice = () => within(screen.getAllByTestId('notification-item')[0]).getAllByRole('button')[0];
const unreadOf = (box: AppNotification[]) => box.filter((n) => !n.readAt).length;
const other = (calls: string[]) => calls.filter((c) => c.startsWith('POST'));

/** 이전 탭은 로그인 화면으로 비워지고, 새 사용자의 알림·세션은 그대로다. */
async function endedHere({ browser, calls }: ReturnType<typeof openTab>, cookie = 'qa') {
  expect(await screen.findByTestId('auth-expired-notice')).toBeInTheDocument();
  await settle();
  expect(screen.queryByTestId('notification-bell')).not.toBeInTheDocument();
  expect(screen.queryByTestId('notification-drawer')).not.toBeInTheDocument();
  expect(unreadOf(browser.boxes.qa)).toBe(3);
  expect(browser.cookie).toBe(cookie);
  expect(calls).not.toContain('POST /auth/logout');
}

describe('다른 탭에서 계정을 바꾼 뒤 이전 탭의 알림', () => {
  it('목록을 닫아 둔 채 다시 활성화하면 새 사용자의 수를 보이지 않고 이 탭만 끝낸다', async () => {
    const tab = openTab();
    await badge('1');
    await opened(tab);
    tab.browser.cookie = 'qa';
    const before = tab.calls.length;
    await activate();
    await endedHere(tab);
    // 수의 401은 전처럼 세션을 한 번만 확인한다.
    expect(tab.calls.slice(before)).toEqual([COUNT, ME]);
  });

  it('목록을 열면 새 사용자의 목록을 보이지 않는다', async () => {
    const tab = openTab();
    await badge('1');
    tab.browser.cookie = 'qa';
    const seen: string[] = [];
    const watch = new MutationObserver(() => screen.queryAllByTestId('notification-item').forEach((e) => seen.push(e.textContent ?? '')));
    watch.observe(document.body, { childList: true, subtree: true });
    await tab.user.click(screen.getByTestId('notification-bell'));
    await endedHere(tab);
    watch.disconnect();
    expect(seen).toEqual([]);
  });

  it('목록을 열어 둔 채 다시 활성화하면 목록까지 비운다', async () => {
    const tab = openTab();
    await badge('1');
    await openDrawer(tab.user, 1);
    tab.browser.cookie = 'qa';
    await activate();
    await endedHere(tab);
  });

  it.each([
    ['하나 읽음', () => screen.getByTestId('notification-read'), 'POST /notifications/x1/read'],
    ['모두 읽음', () => screen.getByTestId('notification-read-all'), 'POST /notifications/read-all'],
    ['안 읽은 알림 선택', firstNotice, 'POST /notifications/x1/read'],
  ])('열어 둔 목록에서 %s을 눌러도 새 사용자에게 쓰거나 옮기지 않는다', async (_name, target, request) => {
    const tab = openTab();
    // 두 사람이 같은 결재의 알림을 받았어도 대상이나 내용으로 판단하지 않는다.
    tab.browser.boxes.qa[0] = notice('y1', 'ap-x1');
    await badge('1');
    await openDrawer(tab.user, 1);
    tab.browser.cookie = 'qa';
    const before = tab.calls.length;
    await tab.user.click(target());
    await endedHere(tab);
    expect(tab.calls.slice(before)).toEqual([request]);
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');
  });

  it('이미 읽은 알림을 눌러도 새 사용자의 화면으로 옮기지 않는다', async () => {
    const tab = openTab();
    tab.browser.boxes.pm[0].readAt = '2026-12-26T01:30:00Z';
    await waitFor(() => expect(screen.getByTestId('notification-bell')).toBeEnabled());
    await openDrawer(tab.user, 1);
    tab.browser.cookie = 'qa';
    const before = tab.calls.length;
    await tab.user.click(firstNotice());
    await endedHere(tab);
    expect(tab.calls.slice(before)).toEqual([COUNT, ME]);
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');
  });

  it.each([
    ['활성화', () => activate()],
    ['알림 선택', async () => void fireEvent.click(firstNotice())],
  ])('%s의 응답이 늦어도 기다리는 동안 새 사용자의 것을 보이거나 옮기지 않는다', async (_name, act1) => {
    const tab = openTab();
    await badge('1');
    await openDrawer(tab.user, 1);
    tab.browser.cookie = 'qa';
    const slow = deferred();
    tab.browser.delay = (call) => (call.includes('/notifications') ? slow.promise : undefined);
    await act1();
    await settle();
    expect(screen.getByTestId('notification-badge')).toHaveTextContent('1');
    expect(screen.getAllByTestId('notification-item')).toHaveLength(1);
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');
    await act(async () => slow.resolve());
    await endedHere(tab);
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');
  });

  it('계정이 바뀌기 전에 인증된 늦은 응답은 이 화면의 사용자 것이고, 다음 활성화에서 끝난다', async () => {
    const tab = openTab();
    await badge('1');
    const slow = deferred();
    tab.browser.boxes.pm.push(notice('x2'));
    tab.browser.delay = (call) => (call === COUNT ? slow.promise : undefined);
    await activate();
    tab.browser.cookie = 'qa';
    tab.browser.delay = undefined;
    await act(async () => slow.resolve());
    await badge('2');
    await activate();
    await endedHere(tab);
  });

  it('끝난 탭에서 새 계정으로 로그인하면 이전 수·목록·초안·늦은 응답 없이 시작한다', async () => {
    const tab = openTab();
    await badge('1');
    await openDrawer(tab.user, 1);
    await tab.user.keyboard('{Escape}');
    await tab.user.click(screen.getByTestId('open-create-project-btn'));
    const draft = within(screen.getByRole('dialog')).getAllByRole('textbox')[0];
    await tab.user.type(draft, 'DRAFT-X');
    // 이전 사용자의 요청 하나는 새 로그인 뒤에야 끝난다.
    const slow = deferred();
    tab.browser.cookie = 'qa';
    let held = false;
    tab.browser.delay = (call) => {
      if (call !== ME || held) return undefined;
      held = true;
      return slow.promise;
    };
    await activate();
    await act(async () => slow.resolve());
    await endedHere(tab);
    expect(screen.queryByDisplayValue('DRAFT-X')).not.toBeInTheDocument();

    await tab.user.type(screen.getByTestId('login-username-input'), 'qa');
    await tab.user.type(screen.getByTestId('login-password-input'), 'synthetic1');
    await tab.user.click(screen.getByTestId('login-submit-btn'));
    await badge('3');
    expect(screen.queryByDisplayValue('DRAFT-X')).not.toBeInTheDocument();
    await openDrawer(tab.user, 3);
    expect(unreadOf(tab.browser.boxes.qa)).toBe(3);
    expect(tab.sentUsers.at(-1)).toBe('u-qa');
  });

  it('여러 번 오가다 원래 사용자로 돌아왔으면 그대로 쓰고, 다시 바뀌면 그때 끝낸다', async () => {
    const tab = openTab();
    await badge('1');
    await opened(tab);
    for (const back of ['qa', 'director']) {
      tab.browser.cookie = back;
      tab.browser.cookie = 'pm';
      const answered = tab.answers.length;
      await activate();
      await waitFor(() => expect(tab.answers.slice(answered)).toEqual([COUNT]));
      await settle();
      await badge('1');
      expect(screen.queryByTestId('auth-expired-notice')).not.toBeInTheDocument();
    }
    tab.browser.cookie = 'qa';
    await activate();
    await endedHere(tab);
    // 끝난 탭은 원래 사용자로 돌아와도 스스로 되살아나거나 요청하지 않는다.
    tab.browser.cookie = 'pm';
    const before = tab.calls.length;
    await activate();
    await endedHere(tab, 'pm');
    expect(tab.calls.slice(before)).toEqual([]);
  });

  it('다른 탭에서 로그아웃만 했으면 기존 만료 처리를 따른다', async () => {
    const tab = openTab();
    await badge('1');
    tab.browser.cookie = null;
    await activate();
    await endedHere(tab, null as unknown as string);
  });
});

describe('정상 사용', () => {
  it('같은 사용자의 다른 탭에서는 세션을 따로 확인하지 않고 읽음과 이동이 그대로 된다', async () => {
    setLoginMark('login-1');
    const tab = openTab();
    await badge('1');
    const checks = tab.calls.filter((c) => c === ME).length;
    tab.browser.cookie = 'pm';
    await activate();
    await openDrawer(tab.user, 1);
    await tab.user.click(firstNotice());
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-x1'));
    expect(unreadOf(tab.browser.boxes.pm)).toBe(0);
    expect(tab.calls.filter((c) => c === ME)).toHaveLength(checks);
    expect(new Set(tab.sentUsers)).toEqual(new Set(['u-pm']));
  });

  it('사용자를 확인하지 못하면 옮기지 않고 알리며, 화면과 로그인은 그대로다', async () => {
    const tab = openTab();
    await badge('1');
    await openDrawer(tab.user, 1);
    tab.browser.broken = () => apiErrorResponse(500, 'INTERNAL_ERROR');
    await tab.user.click(firstNotice());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('이동하지 않았습니다'));
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');
    tab.browser.broken = undefined;
    await tab.user.click(firstNotice());
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-x1'));
  });

  it('확인을 기다리는 동안 목록을 닫으면 옮기지 않고, 다른 알림을 누르면 마지막 것만 연다', async () => {
    const tab = openTab();
    tab.browser.boxes.pm.push(notice('x2'));
    await badge('2');
    await openDrawer(tab.user, 2);
    let slow = deferred();
    tab.browser.delay = (call) => (call.startsWith('POST') ? slow.promise : undefined);
    await tab.user.click(firstNotice());
    await tab.user.keyboard('{Escape}');
    await act(async () => slow.resolve());
    await settle();
    expect(screen.getByTestId('where')).toHaveTextContent('/projects');

    tab.browser.boxes.pm.forEach((n) => (n.readAt = null));
    tab.browser.boxes.pm.push(notice('x3'));
    await openDrawer(tab.user, 3);
    slow = deferred();
    const buttons = screen.getAllByTestId('notification-item').map((e) => within(e).getAllByRole('button')[0]);
    await tab.user.click(buttons[1]);
    await tab.user.click(buttons[2]);
    await act(async () => slow.resolve());
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-x3'));
    expect(other(tab.calls)).toHaveLength(3);
  });

  it('데모 모드에서는 고른 사용자의 알림을 그대로 쓰고 세션을 확인하지 않는다', async () => {
    const tab = openTab({ demo: true });
    await badge('1');
    await tab.user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await badge('3');
    await openDrawer(tab.user, 3);
    await tab.user.click(firstNotice());
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-y1'));
    await badge('2');
    expect(tab.sentUsers.at(0)).toBe(DEFAULT_DEMO_USERS[0].id);
    expect(tab.sentUsers.at(-1)).toBe('u-qa');
    expect(tab.calls).not.toContain(ME);
    expect(tab.calls).toContain(LIST);
  });
});
