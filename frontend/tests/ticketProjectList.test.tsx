import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../src/App';
import { SessionProvider, useSession } from '../src/context/SessionContext';
import { apiErrorResponse, jsonResponse } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle, USERS } from './lateWriteHarness';

/** 티켓 메뉴는 세션의 프로젝트 목록을 쓴다. 읽지 못한 목록을 접근할 프로젝트가 없는 것으로 말하지 않는다. */

const LIST = /^\/projects$/;
const ROW = 'ticket-row-pa-k1';
const down = ['INTERNAL_ERROR', '잠시 응답할 수 없습니다'] as const;
const FAILED = '프로젝트 목록을 불러오지 못했습니다.';
const NONE = '선택된 프로젝트가 없습니다.';
const LOADING = '프로젝트 목록을 불러오는 중입니다...';

let user: UserEvent;
let backend: FakeBackend;
const get = (id: string) => screen.getByTestId(id);
const select = () => get('tickets-project-select');
const retry = () => screen.queryByRole('button', { name: '다시 시도' });
const switchTo = (login: string) => user.selectOptions(get('demo-user-select'), login);

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 3)).install();
});

const open = async (path = '/tickets') => {
  const list = backend.hold('GET', LIST);
  const app = renderApp(path);
  await waitFor(() => expect(list.arrived()).toBe(true));
  await settle();
  return { list, app };
};
const expectNothingFalse = () => {
  expect(screen.queryByText(NONE)).not.toBeInTheDocument();
  expect(select()).not.toHaveTextContent('접근 가능한 프로젝트 없음');
};

it('목록을 읽는 동안 화면과 선택란이 불러오는 중이라고 한다', async () => {
  const { list } = await open();
  expectNothingFalse();
  expect(screen.getByText(LOADING)).toBeInTheDocument();
  expect(select()).toHaveTextContent('불러오는 중');
  await list.succeed();
  expect(get(ROW)).toBeInTheDocument();
  expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
});

it('읽지 못하면 그렇게 말하고, 다시 시도하면 처음부터 읽힌 것처럼 열린다', async () => {
  const { list } = await open();
  await list.fail(503, ...down);
  expectNothingFalse();
  expect(screen.getByText(FAILED)).toBeInTheDocument();
  expect(select()).toHaveTextContent('불러오지 못함');
  expect(screen.queryByText(LOADING)).not.toBeInTheDocument();

  const again = backend.hold('GET', LIST);
  await user.click(retry()!);
  await user.click(retry()!);
  expectNothingFalse();
  expect(screen.getByText(LOADING)).toBeInTheDocument();
  await again.fail(503, ...down);
  expect(screen.getByText(FAILED)).toBeInTheDocument();
  expect(retry()).toHaveFocus();

  await user.click(retry()!);
  await settle();
  expect(get(ROW)).toBeInTheDocument();
  expect(select()).toHaveValue('pa');
  expect(within(select()).getAllByRole('option')).toHaveLength(2);
  expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
  expect(retry()).not.toBeInTheDocument();
  expect(select()).toHaveFocus();
  expect(backend.calls.filter((c) => LIST.test(c.path))).toHaveLength(3);
});

it('다시 읽어도 같은 실패에는 다시 시도가 없다', async () => {
  const { list } = await open();
  await list.fail(403, 'FORBIDDEN', '볼 권한이 없습니다');
  expectNothingFalse();
  expect(screen.getByText(FAILED)).toBeInTheDocument();
  expect(retry()).not.toBeInTheDocument();
});

it('읽어 보니 없을 때만 없다고 한다', async () => {
  backend.projects = {};
  const { list } = await open();
  await list.succeed();
  expect(screen.getByText(NONE)).toBeInTheDocument();
  expect(screen.getByText('접근 가능한 프로젝트가 있어야 티켓을 관리할 수 있습니다.')).toBeInTheDocument();
  expect(select()).toHaveTextContent('접근 가능한 프로젝트 없음');
  expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
});

describe('세션의 목록을 나중에 다시 읽을 때', () => {
  let refresh!: () => Promise<unknown>;
  const Grab = () => {
    refresh = useSession().refreshProjects;
    return null;
  };
  const start = async () => {
    render(
      <MemoryRouter initialEntries={['/tickets']}>
        <SessionProvider initialLogin="pm">
          <Grab />
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );
    await settle();
  };

  it('실패해도 아는 프로젝트는 남고 새 안내가 없다', async () => {
    await start();
    const later = backend.hold('GET', LIST);
    let result: unknown;
    await act(async () => void refresh().then((items) => (result = items)));
    expect(get(ROW)).toBeInTheDocument();
    await later.fail(503, ...down);
    expect(result).toEqual([]);
    expect(get(ROW)).toBeInTheDocument();
    expect(within(select()).getAllByRole('option')).toHaveLength(2);
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();
  });

  it('없던 목록을 다시 읽지 못하면 지금도 없다고 하지 않는다', async () => {
    backend.projects = {};
    await start();
    const later = backend.hold('GET', LIST);
    await act(async () => void refresh());
    // 다시 읽는 동안에는 마지막으로 확인한 대로 둔다.
    expect(screen.getByText(NONE)).toBeInTheDocument();
    await later.fail(503, ...down);
    expectNothingFalse();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
  });

  it('겹친 조회에서는 늦게 온 앞선 실패가 뒤의 결과를 가리지 않는다', async () => {
    backend.projects = {};
    const first = backend.hold('GET', LIST);
    await start();
    await act(async () => void refresh());
    await settle();
    expect(screen.getByText(NONE)).toBeInTheDocument();
    await first.fail(503, ...down);
    expect(screen.getByText(NONE)).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
  });
});

describe('사용자가 바뀔 때', () => {
  it('앞선 사용자의 오류를 지우고 새 목록을 읽는 중이라고 한다', async () => {
    const { list } = await open();
    await list.fail(503, ...down);
    const mine = backend.hold('GET', LIST);
    await switchTo('qa');
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();
    expect(screen.getByText(LOADING)).toBeInTheDocument();
    await mine.succeed();
    expect(get(ROW)).toBeInTheDocument();
  });

  it.each(['성공', '실패'])('앞선 사용자의 늦은 응답(%s)은 아무것도 바꾸지 않는다', async (outcome) => {
    const { list: old } = await open();
    const mine = backend.hold('GET', LIST);
    await switchTo('qa');
    await settle();
    if (outcome === '성공') await old.succeed();
    else await old.fail(503, ...down);
    expect(screen.getByText(LOADING)).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    expect(within(select()).queryByRole('option', { name: /CODE-pa/ })).not.toBeInTheDocument();
    await mine.fail(503, ...down);
    expect(screen.getByText(FAILED)).toBeInTheDocument();
  });

  it('다시 시도하는 중에 바꾸면 앞선 사용자의 버튼이 남지 않는다', async () => {
    const { list } = await open();
    await list.fail(503, ...down);
    const again = backend.hold('GET', LIST);
    await user.click(retry()!);
    const mine = backend.hold('GET', LIST);
    await switchTo('qa');
    await settle();
    expect(retry()).not.toBeInTheDocument();
    await again.fail(503, ...down);
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    await mine.succeed();
    expect(get(ROW)).toBeInTheDocument();
  });

  it('로그아웃하고 다른 사용자로 로그인하면 앞선 오류가 남지 않는다', async () => {
    const inner = globalThis.fetch;
    let me: (typeof USERS)[number] | null = USERS[0];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace('/api/v1', '');
      if (path === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND', '없음');
      if (path === '/auth/me') return me ? jsonResponse(me) : apiErrorResponse(401, 'UNAUTHENTICATED', '로그인 필요');
      if (path === '/auth/logout') {
        me = null;
        return new Response(null, { status: 204 });
      }
      if (path === '/auth/login') {
        me = USERS[1];
        return jsonResponse(me);
      }
      return inner(input, init);
    }) as typeof fetch;
    const list = backend.hold('GET', LIST);
    render(
      <MemoryRouter initialEntries={['/tickets']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(list.arrived()).toBe(true));
    await list.fail(503, ...down);
    expect(screen.getByText(FAILED)).toBeInTheDocument();

    fireEvent.click(get('logout-btn'));
    await settle();
    const mine = backend.hold('GET', LIST);
    await user.type(get('login-username-input'), 'qa');
    await user.type(get('login-password-input'), 'synthetic-value');
    await user.click(get('login-submit-btn'));
    await settle();
    expect(screen.getByText(LOADING)).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    await mine.succeed();
    expect(get(ROW)).toBeInTheDocument();
  });
});

it('주소에 프로젝트가 있으면 목록만 실패해도 그 프로젝트의 티켓이 열리고, 목록은 다시 읽을 수 있다', async () => {
  const { list } = await open('/tickets?projectId=pb');
  expect(get('ticket-row-pb-k1')).toBeInTheDocument();
  expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
  await list.fail(503, ...down);
  expect(get('ticket-row-pb-k1')).toBeInTheDocument();
  expect(select()).toHaveTextContent('불러오지 못함');
  await user.click(retry()!);
  await settle();
  expect(select()).toHaveValue('pb');
  expect(get('ticket-row-pb-k1')).toBeInTheDocument();
  expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
});
