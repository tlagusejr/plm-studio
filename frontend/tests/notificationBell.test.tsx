/// <reference types="vitest/jsdom" />
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { notificationUrl, type AppNotification } from '../src/api/notifications';
import { SessionProvider } from '../src/context/SessionContext';
import { UnsavedChangesProvider, useUnsavedGuard } from '../src/context/UnsavedChangesContext';
import { I18nProvider } from '../src/i18n/I18nContext';
import { AppShell } from '../src/shell/AppShell';
import { apiErrorResponse, demoSessionResponse, jsonResponse, stubFetch, type MockRequest } from './httpMocks';

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  localStorage.removeItem('plm_studio_locale');
  vi.unstubAllGlobals();
  document.documentElement.lang = 'ko';
});

function item(id: string, patch: Partial<AppNotification> = {}): AppNotification {
  return {
    id, category: 'APPROVAL_REQUESTED', title: '서버 제목', message: '서버 내용', targetModule: 'PMS', targetType: 'APPROVAL',
    targetId: `ap-${id}`, scopeId: 'p1', readAt: null, createdAt: '2026-12-26T01:02:03Z', ...patch,
  };
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** 사용자별 알림을 가진 서버. 읽음 처리까지 흉내 낸다. */
function server(boxes: Record<string, AppNotification[]>, override: (req: MockRequest) => Response | Promise<Response> | undefined = () => undefined) {
  const calls: string[] = [];
  stubFetch(
    (req) => {
      if (!req.apiPath.startsWith('/notifications')) return undefined;
      calls.push(`${req.demoUser} ${req.method} ${req.apiPath}`);
      const custom = override(req);
      if (custom) return custom;
      const box = boxes[req.demoUser ?? ''] ?? [];
      if (req.apiPath === '/notifications/unread-count') return jsonResponse({ count: box.filter((n) => !n.readAt).length });
      if (req.method === 'GET') return jsonResponse({ items: box });
      const id = /^\/notifications\/([^/]+)\/read$/.exec(req.apiPath)?.[1];
      for (const n of box) if (!id || n.id === id) n.readAt ??= '2026-12-26T02:00:00Z';
      return new Response(null, { status: 204 });
    },
    { emptyProjects: true },
  );
  return calls;
}

const Where: React.FC = () => {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
};

const discard = vi.fn();
const Draft: React.FC = () => {
  useUnsavedGuard(true, discard);
  return <p>초안</p>;
};

function renderShell(content: React.ReactNode = null) {
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <SessionProvider initialLogin="pm">
        <I18nProvider>
          <UnsavedChangesProvider>
            <AppShell>
              <Where />
              {content}
            </AppShell>
          </UnsavedChangesProvider>
        </I18nProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  return userEvent.setup();
}

const bell = () => screen.getByTestId('notification-bell');
const badge = (text: string) => waitFor(() => expect(screen.getByTestId('notification-badge')).toHaveTextContent(new RegExp(`^${text.replace('+', '\\+')}$`)));
const noBadge = () => expect(screen.queryByTestId('notification-badge')).not.toBeInTheDocument();
const drawer = () => screen.getByTestId('notification-drawer');
const closed = () => expect(screen.queryByTestId('notification-drawer')).not.toBeInTheDocument();
/** 알림을 누르면 사용자를 확인한 뒤 목록을 닫고 옮긴다. */
const moved = () => waitFor(closed);

describe('이동 주소', () => {
  const target = (category: string, targetModule: string, targetType: string) =>
    notificationUrl({ category, targetModule, targetType, targetId: 't 1', scopeId: 's/1' });

  it.each([
    ['APPROVAL_REQUESTED', 'PMS', 'APPROVAL', '/approvals?id=t%201'],
    ['APPROVAL_REQUESTED', 'PDM', 'APPROVAL', '/approvals?id=t%201'],
    ['APPROVAL_APPROVED', 'PMS', 'APPROVAL', '/approvals?box=sent&id=t%201'],
    ['APPROVAL_REJECTED', 'PDM', 'APPROVAL', '/approvals?box=sent&id=t%201'],
    ['ASSIGNED', 'PMS', 'PROJECT', '/projects/s%2F1'],
    ['ASSIGNED', 'PMS', 'TASK', '/projects/s%2F1?tab=wbs&highlight=t%201'],
    ['ASSIGNED', 'PMS', 'DELIVERABLE', '/projects/s%2F1?tab=deliverables&highlight=t%201'],
    ['ASSIGNED', 'PMS', 'TICKET', '/projects/s%2F1?tab=tickets&highlight=t%201'],
    ['ASSIGNED', 'PDM', 'SCOPE', '/pdm/parts?scope=s%2F1'],
    ['ASSIGNED', 'PDM', 'PART', '/pdm/parts?scope=s%2F1&part=t%201'],
    ['ASSIGNED', 'PDM', 'BOM', '/pdm/bom?scope=s%2F1&bom=t%201'],
    ['ASSIGNED', 'PDM', 'DOCUMENT', '/pdm/documents?scope=s%2F1&doc=t%201'],
    ['ASSIGNED', 'PDM', 'ECR', '/pdm/ecr?scope=s%2F1&ecr=t%201'],
    ['ASSIGNED', 'PDM', 'ECO', '/pdm/eco?scope=s%2F1&eco=t%201'],
    ['ASSIGNED', 'PMS', 'UNKNOWN', null],
    ['ASSIGNED', 'ETC', 'PART', null],
  ])('%s %s/%s', (category, module, type, url) => {
    expect(target(category, module, type)).toBe(url);
  });
});

describe('조회 시점', () => {
  it('/me가 끝나기 전에는 부르지 않고, 끝난 뒤 수만 한 번 조회한다', async () => {
    const me = deferred<Response>();
    const calls: string[] = [];
    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/me') return me.promise;
        if (req.pathname === '/api/v1/demo/users') return demoSessionResponse(req);
        if (req.apiPath.startsWith('/notifications')) {
          calls.push(req.apiPath);
          return jsonResponse({ count: 3 });
        }
        return undefined;
      },
      { users: false },
    );
    renderShell();
    await screen.findByText('박피엠 (pm)');
    expect(bell()).toBeDisabled();
    fireEvent.focus(window);
    expect(calls).toEqual([]);

    await act(async () => me.resolve(jsonResponse({ id: 'u-pm', login: 'pm', displayName: '박피엠', systemRole: 'USER' })));
    await badge('3');
    expect(calls).toEqual(['/notifications/unread-count']);
  });

  it('창이 다시 활성화되면 수를 다시 읽고, 시간이 지나는 것만으로는 읽지 않는다', async () => {
    const box = [item('a')];
    const calls = server({ pm: box });
    renderShell();
    await badge('1');
    box.push(item('b'));
    vi.useFakeTimers();
    try {
      await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toHaveLength(1);

    // 탭을 되찾으면 두 사건이 이어서 오지만 한 번만 조회한다.
    act(() => {
      fireEvent(document, new Event('visibilitychange'));
      fireEvent.focus(window);
    });
    await badge('2');
    expect(calls).toHaveLength(2);
  });

  it('목록을 열 때 수와 목록을 함께 읽는다', async () => {
    const box = [item('a')];
    const calls = server({ pm: box });
    const user = renderShell();
    await badge('1');
    box.unshift(item('b', { category: 'ASSIGNED', targetType: 'TASK' }));
    await user.click(bell());
    await waitFor(() => expect(within(drawer()).getAllByTestId('notification-item')).toHaveLength(2));
    await badge('2');
    expect(calls.slice(1).sort()).toEqual(['pm GET /notifications/unread-count', 'pm GET /notifications?limit=50']);
    expect(within(drawer()).getByText('담당자로 지정되었습니다')).toBeInTheDocument();
    expect(within(drawer()).getAllByText('2026-12-26 01:02:03Z')).toHaveLength(2);
    expect(within(drawer()).queryByText('서버 제목')).not.toBeInTheDocument();
  });
});

describe('수 표시', () => {
  it.each([
    [99, '99'],
    [100, '99+'],
  ])('%i건은 %s로 보인다', async (count, text) => {
    server({}, (req) => (req.apiPath.endsWith('unread-count') ? jsonResponse({ count }) : undefined));
    renderShell();
    await badge(text);
    expect(bell()).toHaveAccessibleName(`알림, 안 읽은 알림 ${text}건`);
  });

  it.each([
    ['수가 없는 응답', () => jsonResponse({ items: [] })],
    ['404', () => apiErrorResponse(404, 'NOT_FOUND')],
    ['500', () => apiErrorResponse(500, 'INTERNAL_ERROR')],
    ['빈 본문', () => new Response('', { status: 200 })],
    ['네트워크 실패', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('%s이면 0으로 조용히 두고 화면을 막지 않는다', async (_name, reply) => {
    const calls = server({}, reply);
    const user = renderShell(<p>본문</p>);
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(bell()).toBeEnabled());
    noBadge();
    expect(bell()).toHaveAccessibleName('알림');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('본문')).toBeInTheDocument();
    await user.click(bell());
    expect(await within(drawer()).findByText(/받은 알림이 없습니다|불러오지 못했습니다/)).toBeInTheDocument();
  });
});

describe('사용자 전환', () => {
  it('이전 사용자의 수를 바로 지우고 늦게 온 수와 목록을 버린다', async () => {
    const lateCount = deferred<Response>();
    const lateList = deferred<Response>();
    const newCount = deferred<Response>();
    let hold = false;
    server({ pm: [item('a')], qa: [item('q', { category: 'ASSIGNED', targetType: 'TICKET' })] }, (req) => {
      if (req.demoUser === 'qa' && req.apiPath.endsWith('unread-count')) return newCount.promise;
      if (!hold || req.demoUser !== 'pm') return undefined;
      return req.apiPath.endsWith('unread-count') ? lateCount.promise : lateList.promise;
    });
    const user = renderShell();
    await badge('1');
    hold = true;
    await user.click(bell());
    await user.keyboard('{Escape}');
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    noBadge();
    await act(async () => newCount.resolve(jsonResponse({ count: 5 })));
    await badge('5');
    await act(async () => {
      lateCount.resolve(jsonResponse({ count: 77 }));
      lateList.resolve(jsonResponse({ items: [item('late'), item('late2')] }));
    });
    await badge('5');
    await user.click(bell());
    await waitFor(() => expect(within(drawer()).getAllByTestId('notification-item')).toHaveLength(1));
    expect(within(drawer()).getByText('담당자로 지정되었습니다')).toBeInTheDocument();
  });

  it('이전 사용자의 읽음 요청이 늦게 끝나도 새 사용자의 수를 다시 읽거나 바꾸지 않는다', async () => {
    const lateRead = deferred<Response>();
    const calls = server({ pm: [item('a')], qa: [item('a'), item('b')] }, (req) => (req.method === 'POST' ? lateRead.promise : undefined));
    const user = renderShell();
    await badge('1');
    await user.click(bell());
    await user.click(await within(drawer()).findByTestId('notification-read'));
    await user.keyboard('{Escape}');
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await badge('2');
    const before = calls.length;
    await act(async () => lateRead.resolve(new Response(null, { status: 204 })));
    expect(calls).toHaveLength(before);
    await user.click(bell());
    await waitFor(() => expect(within(drawer()).getAllByTestId('notification-read')).toHaveLength(2));
  });
});

describe('읽음과 이동', () => {
  it('누르면 읽음으로 바꾸고 대상 화면으로 옮긴 뒤 벨로 초점을 돌린다', async () => {
    const calls = server({ pm: [item('a'), item('b')] });
    const user = renderShell();
    await badge('2');
    await user.click(bell());
    await user.click((await within(drawer()).findAllByRole('button', { name: /결재 요청이 도착했습니다/ }))[0]);
    await moved();
    expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-a');
    expect(calls).toContain('pm POST /notifications/a/read');
    await badge('1');
    expect(bell()).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('옮긴 뒤 다시 열면 새 목록을 받기 전에도 읽은 알림을 안 읽음으로 보이지 않는다', async () => {
    const reopened = deferred<Response>();
    let hold = false;
    server({ pm: [item('a')] }, (req) => (hold && req.apiPath.includes('?limit=') ? reopened.promise : undefined));
    const user = renderShell();
    await badge('1');
    await user.click(bell());
    await user.click(await within(drawer()).findByRole('button', { name: /결재 요청/ }));
    await moved();
    await waitFor(noBadge);
    hold = true;
    await user.click(bell());
    expect(within(drawer()).getByTestId('notification-item')).toHaveAttribute('data-unread', 'false');
    await act(async () => reopened.resolve(jsonResponse({ items: [item('b'), item('a', { readAt: '2026-12-26T02:00:00Z' })] })));
    await waitFor(() => expect(within(drawer()).getAllByTestId('notification-read')).toHaveLength(1));
  });

  it('이미 읽은 알림은 다시 읽음 처리하지 않고 옮긴다', async () => {
    const calls = server({ pm: [item('a', { readAt: '2026-12-26T01:30:00Z', category: 'APPROVAL_REJECTED' })] });
    const user = renderShell();
    await waitFor(() => expect(calls).toHaveLength(1));
    await user.click(bell());
    await user.click(await within(drawer()).findByRole('button', { name: /반려되었습니다/ }));
    await moved();
    expect(screen.getByTestId('where')).toHaveTextContent('/approvals?box=sent&id=ap-a');
    expect(calls.filter((c) => c.includes('POST'))).toEqual([]);
  });

  it('읽음 처리가 실패해도 옮긴다', async () => {
    server({ pm: [item('a')] }, (req) => (req.method === 'POST' ? apiErrorResponse(500, 'INTERNAL_ERROR') : undefined));
    const user = renderShell();
    await badge('1');
    await user.click(bell());
    await user.click(await within(drawer()).findByRole('button', { name: /결재 요청/ }));
    await moved();
    expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-a');
    await badge('1');
  });

  it('하나씩 또는 모두 읽음으로 바꾸며, 목록과 초점은 그대로 둔다', async () => {
    const calls = server({ pm: [item('a'), item('b'), item('c')] });
    const user = renderShell();
    await badge('3');
    await user.click(bell());
    await user.click((await within(drawer()).findAllByTestId('notification-read'))[1]);
    await badge('2');
    expect(calls).toContain('pm POST /notifications/b/read');
    expect(within(drawer()).getAllByTestId('notification-item')[1]).toContainElement(document.activeElement as HTMLElement);

    await user.click(within(drawer()).getByTestId('notification-read-all'));
    await waitFor(noBadge);
    expect(calls).toContain('pm POST /notifications/read-all');
    expect(within(drawer()).queryAllByTestId('notification-read')).toEqual([]);
    expect(within(drawer()).getAllByTestId('notification-item')).toHaveLength(3);
    expect(within(drawer()).getByTestId('notification-read-all')).toBeDisabled();
    expect(drawer()).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
  });

  it('모두 읽음이 실패하면 목록 안에서 알린다', async () => {
    server({ pm: [item('a')] }, (req) => (req.method === 'POST' ? apiErrorResponse(409, 'LOCK_CONFLICT') : undefined));
    const user = renderShell();
    await badge('1');
    await user.click(bell());
    await user.click(await within(drawer()).findByTestId('notification-read-all'));
    expect(await within(drawer()).findByRole('alert')).toHaveTextContent('읽음으로 바꾸지 못했습니다');
    await badge('1');
  });

  it('저장하지 않은 초안이 있으면 묻고, 취소하면 초안과 화면이 그대로 남는다', async () => {
    discard.mockClear();
    server({ pm: [item('a')] });
    const user = renderShell(<Draft />);
    await badge('1');
    await user.click(bell());
    await user.click(await within(drawer()).findByRole('button', { name: /결재 요청/ }));
    const confirm = await screen.findByTestId('unsaved-changes-modal');
    expect(within(confirm).getByTestId('unsaved-stay-btn')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(discard).not.toHaveBeenCalled();
    expect(bell()).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();

    await user.click(bell());
    await user.click(await within(drawer()).findByRole('button', { name: /결재 요청/ }));
    await user.click(await screen.findByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/approvals?id=ap-a'));
    expect(discard).toHaveBeenCalledOnce();
  });
});

describe('키보드와 언어', () => {
  it('목록 안에서만 초점이 돌고 뒤 화면은 막히며 Escape와 배경으로 닫힌다', async () => {
    server({ pm: [item('a')] });
    const user = renderShell(<button type="button">본문 버튼</button>);
    await badge('1');
    act(() => bell().focus());
    await user.keyboard('{Enter}');
    const close = within(drawer()).getByRole('button', { name: '알림 목록 닫기' });
    expect(close).toHaveFocus();
    const last = await within(drawer()).findByTestId('notification-read');
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    for (const hidden of [bell(), screen.getByText('본문 버튼'), screen.getByTestId('language-toggle')]) {
      expect(hidden.closest('[inert]')).not.toBeNull();
    }
    await user.keyboard('{Escape}');
    closed();
    expect(bell()).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(drawer().firstElementChild as HTMLElement);
    closed();
    expect(bell()).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('영어 화면에서는 문구를 번역하고, 모르는 분류는 서버의 한국어 문구를 한국어로 표시한다', async () => {
    localStorage.setItem('plm_studio_locale', 'en');
    server({ pm: [item('a'), item('b', { category: 'NEW_KIND', targetType: 'NEW_TYPE' })] });
    const user = renderShell();
    await badge('2');
    expect(bell()).toHaveAccessibleName('Notifications, 2 unread');
    await user.click(bell());
    expect(drawer()).toHaveAccessibleName('Notifications');
    expect(drawer()).toHaveAttribute('lang', 'en');
    expect(await within(drawer()).findByText('Your approval is requested')).toBeInTheDocument();
    expect(within(drawer()).getByText('서버 제목')).toHaveAttribute('lang', 'ko');
    await user.click(within(drawer()).getByText('서버 제목'));
    expect(drawer()).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
  });
});
