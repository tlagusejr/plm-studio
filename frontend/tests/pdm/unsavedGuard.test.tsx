import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  bomTreeOf,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
} from './testUtils';

const REVISION = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1 });
const HELD = { ownerId: 'u-pm', revision: REVISION, latestRevisionId: REVISION.revisionId };
const CHANGE = { reason: '처음 사유', ownerId: 'u-pm', status: 'DRAFT', items: [], lastApprovalId: null };

interface GuardCase {
  name: string;
  path: string;
  param: string;
  resource: string;
  row: string;
  /** BOM은 행을 고른 뒤 수량 칸을 쓴다. */
  field: string;
  save: string;
  before: string;
  after: string;
  item: (id: string) => object;
}

const PART: GuardCase = {
  name: '품목', path: '/pdm/parts', param: 'part', resource: '/parts', row: 'pdm-part-row-', field: 'pdm-part-edit-name', save: 'pdm-part-save-btn',
  before: '처음 item-1', after: '고친 내용',
  item: (id) => makePart({ ...HELD, id, number: `NO-${id}`, name: `처음 ${id}` }),
};
const CASES: GuardCase[] = [
  PART,
  {
    name: '문서', path: '/pdm/documents', param: 'doc', resource: '/documents', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title', save: 'pdm-doc-save-btn',
    before: '처음 item-1', after: '고친 내용',
    item: (id) => ({ ...HELD, id, number: `NO-${id}`, title: `처음 ${id}`, file: null, checkout: null }),
  },
  {
    name: 'ECR', path: '/pdm/ecr', param: 'ecr', resource: '/ecrs', row: 'pdm-ecr-row-', field: 'pdm-ecr-edit-title', save: 'pdm-ecr-save-btn',
    before: '처음 item-1', after: '고친 내용',
    item: (id) => ({ ...CHANGE, id, number: `NO-${id}`, title: `처음 ${id}`, draftRevision: 1, ecoId: null, ecoNumber: null, ecoStatus: null }),
  },
  {
    name: 'ECO', path: '/pdm/eco', param: 'eco', resource: '/ecos', row: 'pdm-eco-row-', field: 'pdm-eco-edit-title', save: 'pdm-eco-save-btn',
    before: '처음 item-1', after: '고친 내용',
    item: (id) => ({ ...CHANGE, id, number: `NO-${id}`, title: `처음 ${id}`, ecnId: null }),
  },
  {
    name: 'BOM', path: '/pdm/bom', param: 'bom', resource: '/boms', row: 'pdm-bom-row-', field: '', save: 'bom-save-btn',
    before: '1', after: '7',
    item: (id) => ({ ...makeBomDetail({ id, revision: REVISION }), source: null }),
  },
];

function setupServer({ resource, item }: GuardCase) {
  const state = { version: 5, saved: null as object | null, gate: null as Promise<void> | null };
  const writes: string[] = [];
  const logins = new Set<string | null>();
  installMockFetch(async (req) => {
    logins.add(req.demoUser);
    if (req.pathname === '/api/v1/pdm/scopes') {
      if (req.method === 'POST') return jsonResponse(makeScope({ id: 'scope-new', code: 'NEW' }), 201);
      return jsonResponse({
        items: [makeScope({ scopeVersion: state.version }), makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위' })],
      });
    }
    const path = req.pathname.replace(/^\/api\/v1\/pdm\/scopes\/[^/]+/, '');
    if (req.method !== 'GET') writes.push(`${req.method} ${path}`);
    const id = /\/(item-\d)$/.exec(path)?.[1];
    if (id && path === `${resource}/${id}`) {
      if (req.method === 'PUT') {
        const stale = req.headers.get('If-Match') !== `"${state.version}"`;
        await state.gate;
        if (stale) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
        state.version += 1;
        const lines = (item(id) as { lines?: object[] }).lines;
        state.saved = lines
          ? { ...item(id), lines: lines.map((line) => ({ ...line, quantity: req.body.lines[0].quantity })) }
          : { ...item(id), ...req.body };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.saved });
      }
      return jsonResponse({ scopeVersion: state.version, item: id === 'item-1' && state.saved ? state.saved : item(id) });
    }
    const treeId = /\/boms\/(item-\d)\/tree$/.exec(path)?.[1];
    if (treeId) {
      const bom = (treeId === 'item-1' && state.saved ? state.saved : item(treeId)) as ReturnType<typeof makeBomDetail>;
      return jsonResponse({ scopeVersion: state.version, item: bomTreeOf(bom) });
    }
    if (path === '/parts/part-root') {
      return jsonResponse({ scopeVersion: state.version, item: makePart({ ...HELD, id: 'part-root', number: 'P-ROOT' }) });
    }
    if (path === resource && req.method === 'POST') {
      await state.gate;
      state.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: item('item-3') }, 201);
    }
    if (path === resource) return jsonResponse({ scopeVersion: state.version, items: ['item-1', 'item-2'].map(item) });
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  return { state, writes, logins };
}

const Where = () => {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
};
const where = () => screen.getByTestId('where').textContent;
const dialog = () => screen.queryByTestId('unsaved-changes-modal');
const settle = (ms = 40) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

const urlOf = (testCase: GuardCase, id = 'item-1') => `${testCase.path}?scope=scope-1&${testCase.param}=${id}`;
const field = async (testCase: GuardCase) =>
  testCase.field ? await screen.findByTestId(testCase.field) : await screen.findByLabelText(/^수량/);

async function ready(testCase: GuardCase) {
  if (!testCase.field) fireEvent.click(await screen.findByText('P-2001'));
  const input = await field(testCase);
  await settle();
  return input;
}
const edit = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

async function open(testCase: GuardCase) {
  // BOM 화면은 지연 로드된다. 모듈을 처음 읽는 시간이 ready()의 첫 행 조회 제한에 들어가지 않도록 먼저 읽는다.
  // 화면은 그대로 AppRoutes의 React.lazy로 열고, 데이터 조회는 아래 렌더 뒤에 시작한다.
  // 검사 제한 20초의 절반을 넘기면 렌더 전에 멈춘다. 나머지 절반은 조회와 편집 확인에 남기고, 늦게 끝난 준비가 다음 검사의 서버와 화면을 바꾸지 않게 한다.
  if (!testCase.field) {
    const startedAt = performance.now();
    await import('../../src/features/pdm/bom/PdmBomPage');
    const elapsed = performance.now() - startedAt;
    if (elapsed > 10000) throw new Error(`BOM 화면 모듈 준비가 10000ms를 넘었습니다: ${elapsed.toFixed(0)}ms`);
  }
  const server = setupServer(testCase);
  renderWithProviders(<><AppRoutes /><Where /></>, { entries: [urlOf(testCase)], login: 'pm' });
  const input = await ready(testCase);
  return { ...server, input, user: userEvent.setup() };
}

describe.each(CASES)('$name 화면의 저장하지 않은 변경', (testCase) => {
  it('UNSAVED-01 다른 대상을 고르면 묻고, 계속 편집은 모두 그대로 두며, 버리고 이동만 옮긴다', async () => {
    const { writes, user, input } = await open(testCase);
    edit(input, testCase.after);
    expect(unload()).toBe(true);

    await user.click(screen.getByTestId(`${testCase.row}item-2`));
    expect(dialog()).toHaveAccessibleName('저장하지 않은 변경이 있습니다');
    expect(screen.getByTestId('unsaved-stay-btn')).toHaveFocus();
    expect(where()).toBe(urlOf(testCase));

    await user.keyboard('{Enter}');
    expect(dialog()).not.toBeInTheDocument();
    await settle();
    expect(where()).toBe(urlOf(testCase));
    expect(await field(testCase)).toBe(input);
    expect(input).toHaveValue(testCase.after);
    expect(document.body).toHaveTextContent(/기준 v5/);

    await user.click(screen.getByTestId(`${testCase.row}item-2`));
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe(urlOf(testCase, 'item-2')));
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(unload()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('UNSAVED-02 고치지 않았거나 되돌렸거나 저장했으면 묻지 않는다', async () => {
    const { writes, user, input } = await open(testCase);
    expect(unload()).toBe(false);
    edit(input, testCase.after);
    edit(input, testCase.before);
    expect(unload()).toBe(false);

    edit(input, testCase.after);
    await user.click(screen.getByTestId(testCase.save));
    await waitFor(() => expect(writes).toHaveLength(1));
    await settle();
    expect(unload()).toBe(false);
    await user.click(screen.getByTestId(`${testCase.row}item-2`));
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(urlOf(testCase, 'item-2'));
  });

  it('UNSAVED-03 메뉴, 범위, 프로젝트, 사용자를 바꿀 때도 묻고 고른 값은 되돌아온다', async () => {
    const { user, input } = await open(testCase);
    edit(input, testCase.after);
    const stay = async () => {
      expect(dialog()).toBeInTheDocument();
      await user.click(screen.getByTestId('unsaved-stay-btn'));
      expect(where()).toBe(urlOf(testCase));
      expect(input).toHaveValue(testCase.after);
    };

    await user.click(screen.getByRole('link', { name: '대시보드' }));
    await stay();
    await user.selectOptions(screen.getByTestId('pdm-scope-select'), 'scope-2');
    await stay();
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await stay();
    expect(screen.getByTestId('demo-user-select')).toHaveValue('pm');

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(screen.getByTestId('demo-user-select')).toHaveValue('qa'));
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(`${testCase.path}?scope=scope-1`);
    expect(unload()).toBe(false);
  });
});

describe('저장과 만들기 응답을 기다리는 동안', () => {
  const hold = (state: { gate: Promise<void> | null }) => {
    let release = () => {};
    state.gate = new Promise((resolve) => (release = resolve));
    return () => {
      state.gate = null;
      release();
    };
  };

  it('UNSAVED-04 묻는 동안 저장이 끝나면 창을 닫고 고른 곳으로 옮긴다', async () => {
    const { state, writes, user, input } = await open(PART);
    const release = hold(state);
    edit(input, '고친 내용');
    await user.click(screen.getByTestId(PART.save));
    await user.click(screen.getByTestId('pdm-part-row-item-2'));
    expect(dialog()).toBeInTheDocument();

    release();
    await waitFor(() => expect(where()).toBe(urlOf(PART, 'item-2')));
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(writes).toEqual(['PUT /parts/item-1']);
  });

  it('UNSAVED-12 저장을 기다리며 사용자를 바꾸려 할 때 저장이 끝나면 버린다는 안내를 거두고 바꾼다', async () => {
    const { state, writes, user, input } = await open(PART);
    const release = hold(state);
    edit(input, '고친 내용');
    await user.click(screen.getByTestId(PART.save));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    expect(dialog()).toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.getByTestId('demo-user-select')).toHaveValue('qa'));
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(writes).toEqual(['PUT /parts/item-1']);
    expect(screen.queryByText('고친 내용')).not.toBeInTheDocument();
  });

  it('UNSAVED-05 묻는 동안 409가 와도 창은 하나이고, 계속 편집하면 충돌 안내와 초안이 남는다', async () => {
    const { state, user, input } = await open(PART);
    const release = hold(state);
    edit(input, '고친 내용');
    state.version = 9;
    await user.click(screen.getByTestId(PART.save));
    await user.click(screen.getByTestId('pdm-part-row-item-2'));
    release();
    await waitFor(() => expect(screen.getByTestId('pdm-conflict-notice')).toHaveTextContent('v9'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(where()).toBe(urlOf(PART));

    await user.click(screen.getByTestId('unsaved-stay-btn'));
    expect(input).toHaveValue('고친 내용');
    expect(screen.getByTestId('pdm-part-edit-form')).toHaveTextContent('기준 v5');
    expect(screen.getByTestId('pdm-conflict-notice')).toBeInTheDocument();
  });

  it('UNSAVED-18 저장 대기 중 편집 불가(발행 등)로 바뀌어 실패하면 확인 창만 닫고 자동 이동하지 않는다', async () => {
    const { state, user, input } = await open(PART);
    const release = hold(state);
    edit(input, '고친 내용');
    // 다른 사용자가 먼저 발행해 편집 불가 상태가 되었다.
    state.version = 9;
    state.saved = makePart({
      ...HELD,
      id: 'item-1',
      number: 'NO-item-1',
      name: '발행된 품목',
      revision: makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' }),
    });
    await user.click(screen.getByTestId(PART.save));
    await user.click(screen.getByTestId('pdm-part-row-item-2'));
    expect(dialog()).toBeInTheDocument();

    release();
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    await settle();
    // 확인 창은 닫히되 자동 이동하지 않아 사용자가 읽기 전용으로 바뀐 현재 품목을 볼 수 있다.
    expect(where()).toBe(urlOf(PART, 'item-1'));
    expect(screen.queryByTestId('pdm-part-edit-form')).not.toBeInTheDocument();
    expect(screen.getByText('발행된 품목')).toBeInTheDocument();
  });

  it('UNSAVED-06 새 품목을 만든 응답이 와도 초안이 있으면 묻지 않고 그대로 머문다', async () => {
    const { state, writes, user, input } = await open(PART);
    edit(input, '고친 내용');
    const release = hold(state);
    await user.click(screen.getByTestId('pdm-open-create-part-btn'));
    await user.type(screen.getByTestId('pdm-part-number-input'), 'P-3');
    await user.type(screen.getByTestId('pdm-part-name-input'), '새 품목');
    await user.click(screen.getByTestId('pdm-create-part-submit'));
    release();
    await waitFor(() => expect(screen.queryByTestId('pdm-create-part-modal')).not.toBeInTheDocument());
    await settle();
    expect(writes).toEqual(['POST /parts']);
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(urlOf(PART));
    expect(input).toHaveValue('고친 내용');
  });

  it('UNSAVED-07 새 범위를 만든 뒤에도 초안이 있으면 범위를 옮기지 않는다', async () => {
    const { user, input } = await open(PART);
    edit(input, '고친 내용');
    await user.click(screen.getByTestId('pdm-open-create-scope-btn'));
    await user.type(screen.getByTestId('pdm-scope-code-input'), 'NEW');
    await user.type(screen.getByTestId('pdm-scope-name-input'), '새 범위');
    await user.click(screen.getByTestId('pdm-create-scope-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-create-scope-modal')).not.toBeInTheDocument());
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(urlOf(PART));
    expect(input).toHaveValue('고친 내용');
  });
});

it('UNSAVED-11 사용자를 바꾸려다 계속 편집하면 사용자와 선택 상자가 함께 그대로이고, 이어서 저장할 수 있다', async () => {
  const { writes, logins, user, input } = await open(PART);
  edit(input, '고친 내용');
  await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
  await user.click(screen.getByTestId('unsaved-stay-btn'));
  await settle();
  expect(screen.getByTestId('demo-user-select')).toHaveValue('pm');
  expect(window.sessionStorage.getItem('plm_studio_demo_user')).not.toBe('qa');

  await user.click(screen.getByTestId(PART.save));
  await waitFor(() => expect(screen.queryByTestId('pdm-part-dirty-indicator')).not.toBeInTheDocument());
  await settle();
  expect(writes).toEqual(['PUT /parts/item-1']);
  expect([...logins]).toEqual(['pm']);
});

it('UNSAVED-08 목록 검색은 대상을 바꾸지 않으므로 묻지 않고 초안도 남는다', async () => {
  const { user, input } = await open(PART);
  edit(input, '고친 내용');
  await user.type(screen.getByTestId('pdm-part-search-input'), 'NO{Enter}');
  await waitFor(() => expect(where()).toContain('q=NO'));
  await settle();
  expect(dialog()).not.toBeInTheDocument();
  expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('고친 내용');
});

describe('브라우저의 뒤로 가기', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  /** 대시보드 → 둘째 품목 → 첫째 품목으로 옮긴 뒤 첫째를 고친 화면. */
  async function openInBrowser() {
    setupServer(PART);
    window.history.pushState(null, '', urlOf(PART, 'item-2'));
    render(
      <BrowserRouter>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
          <Where />
        </SessionProvider>
      </BrowserRouter>,
    );
    const user = userEvent.setup();
    await screen.findByTestId('pdm-part-edit-form');
    await user.click(screen.getByTestId('pdm-part-row-item-1'));
    await waitFor(() => expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('처음 item-1'));
    const input = screen.getByTestId('pdm-part-edit-name');
    edit(input, '고친 내용');
    input.focus();
    return { user, input };
  }
  const address = () => window.location.pathname + window.location.search;

  it('UNSAVED-09 묻는 동안과 계속 편집 뒤에 주소가 그대로이고, 버리고 이동하면 한 번에 돌아간다', async () => {
    const { user, input } = await openInBrowser();
    act(() => window.history.back());
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    expect(address()).toBe(urlOf(PART));
    // 창이 떠 있을 때 다시 눌러도 창은 하나다.
    act(() => window.history.back());
    await settle(80);
    expect(screen.getAllByTestId('unsaved-changes-modal')).toHaveLength(1);
    expect(address()).toBe(urlOf(PART));

    await user.keyboard('{Escape}');
    expect(dialog()).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input).toHaveValue('고친 내용');
    expect(where()).toBe(urlOf(PART));

    act(() => window.history.back());
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe(urlOf(PART, 'item-2')));
    await settle(80);
    expect(address()).toBe(urlOf(PART, 'item-2'));
    expect(dialog()).not.toBeInTheDocument();

    // 앞으로 가기 기록도 남아 있다.
    act(() => window.history.forward());
    await waitFor(() => expect(where()).toBe(urlOf(PART)));
    expect(dialog()).not.toBeInTheDocument();
  });

  it('UNSAVED-10 다른 창이 열려 있어도 확인 창만 키보드를 받는다', async () => {
    const { user, input } = await openInBrowser();
    await user.click(screen.getByTestId('pdm-part-discard-btn'));
    const below = screen.getByTestId('pdm-part-discard-modal');
    act(() => window.history.back());
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    const stay = screen.getByTestId('unsaved-stay-btn');
    const leave = screen.getByTestId('unsaved-leave-btn');
    const close = within(dialog()!).getByRole('button', { name: '모달 닫기' });

    expect(stay).toHaveFocus();
    await user.tab();
    expect(leave).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(leave).toHaveFocus();
    act(() => within(below).getByRole('button', { name: '취소', hidden: true }).focus());
    expect(stay).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(dialog()).not.toBeInTheDocument();
    expect(below).toBeInTheDocument();
    expect(input).toHaveValue('고친 내용');
  });
});

describe('주소에 scope가 없을 때 범위 목록 재조회', () => {
  function setupScopeReloadServer(initialByUser: Record<string, ReturnType<typeof makeScope>[]>) {
    const byUser: Record<string, ReturnType<typeof makeScope>[]> = Object.fromEntries(
      Object.entries(initialByUser).map(([login, items]) => [login, [...items]]),
    );
    const sortByCode = (items: ReturnType<typeof makeScope>[]) =>
      [...items].sort((a, b) => a.code.localeCompare(b.code));
    let seq = 0;

    installMockFetch((req) => {
      const login = (req.demoUser ?? 'pm').toLowerCase();
      if (req.pathname === '/api/v1/pdm/scopes') {
        if (req.method === 'POST') {
          seq += 1;
          const created = makeScope({
            id: `scope-created-${seq}`,
            code: req.body.code,
            name: req.body.name,
            scopeVersion: 0,
          });
          byUser[login] = sortByCode([...(byUser[login] ?? []), created]);
          return jsonResponse(created, 201);
        }
        return jsonResponse({ items: sortByCode(byUser[login] ?? []) });
      }
      const match = /^\/api\/v1\/pdm\/scopes\/([^/]+)(\/.*)$/.exec(req.pathname);
      if (!match) return undefined;
      const [, scopeId, rest] = match;
      const scopeParts: Record<string, string[]> = {
        'scope-1': ['item-1', 'item-2'],
        'scope-2': ['item-b1'],
      };
      if (rest === '/parts') {
        const items = (scopeParts[scopeId] ?? []).map((id) => PART.item(id));
        return jsonResponse({ scopeVersion: 5, items });
      }
      const partMatch = /^\/parts\/([^/]+)$/.exec(rest);
      if (partMatch) {
        const partId = partMatch[1];
        if (!(scopeParts[scopeId] ?? []).includes(partId)) {
          return apiErrorResponse(404, 'NOT_FOUND', '품목을 찾을 수 없습니다.');
        }
        return jsonResponse({ scopeVersion: 5, item: PART.item(partId) });
      }
      if (rest === '/members') return jsonResponse({ scopeVersion: 5, items: [] });
      if (req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });

    return {
      setScopes: (login: string, items: ReturnType<typeof makeScope>[]) => {
        byUser[login] = sortByCode(items);
      },
      addScope: (login: string, scope: ReturnType<typeof makeScope>) => {
        byUser[login] = sortByCode([...(byUser[login] ?? []), scope]);
      },
    };
  }

  it('UNSAVED-13 주소에 scope가 없을 때 앞선 코드의 범위가 생겨도 초안이 남는다', async () => {
    const scope1 = makeScope({ id: 'scope-1', code: 'PDM-001', name: '첫 범위', scopeVersion: 5 });
    const scope2 = makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위', scopeVersion: 5 });
    const server = setupScopeReloadServer({ pm: [scope1, scope2] });

    renderWithProviders(<><AppRoutes /><Where /></>, { entries: ['/pdm/parts'], login: 'pm' });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-part-row-item-1'));
    const input = await screen.findByTestId('pdm-part-edit-name');
    await settle();
    expect(where()).toBe('/pdm/parts?part=item-1');
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');

    edit(input, '고친 내용');

    // 1) 새 범위 만들기: 앞선 코드(AAA-001)가 목록 맨 앞에 생겨도 초안과 범위가 그대로다.
    await user.click(screen.getByTestId('pdm-open-create-scope-btn'));
    await user.type(screen.getByTestId('pdm-scope-code-input'), 'AAA-001');
    await user.type(screen.getByTestId('pdm-scope-name-input'), '앞선 새 범위');
    await user.click(screen.getByTestId('pdm-create-scope-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-create-scope-modal')).not.toBeInTheDocument());
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');
    expect(where()).toBe('/pdm/parts?part=item-1');
    expect(screen.getByTestId('pdm-part-edit-name')).toBe(input);
    expect(input).toHaveValue('고친 내용');

    // 2) 범위 새로고침: 더 앞선 코드(000-002)가 추가돼도 초안과 범위가 그대로다.
    server.addScope('pm', makeScope({ id: 'scope-002', code: '000-002', name: '초대된 범위', scopeVersion: 1 }));
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await waitFor(() =>
      expect(within(screen.getByTestId('pdm-scope-select')).getByRole('option', { name: /000-002/ })).toBeInTheDocument(),
    );
    await settle();
    expect(dialog()).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');
    expect(screen.getByTestId('pdm-part-edit-name')).toBe(input);
    expect(input).toHaveValue('고친 내용');

    // 3) 멤버·감사 열기: 더 앞선 코드(000-001)가 추가돼도 초안과 범위가 그대로다.
    server.addScope('pm', makeScope({ id: 'scope-001', code: '000-001', name: '더 앞선 범위', scopeVersion: 1 }));
    await user.click(screen.getByTestId('pdm-open-manage-scope-btn'));
    const manageModal = await screen.findByTestId('pdm-scope-manage-modal');
    await waitFor(() =>
      expect(
        within(screen.getByTestId('pdm-scope-select')).getByRole('option', { name: /000-001/, hidden: true }),
      ).toBeInTheDocument(),
    );
    await settle();
    expect(manageModal).toHaveTextContent('PDM-001');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('pdm-scope-manage-modal')).not.toBeInTheDocument());
    expect(dialog()).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');
    expect(screen.getByTestId('pdm-part-edit-name')).toBe(input);
    expect(input).toHaveValue('고친 내용');
  });

  it('UNSAVED-14 사용자를 바꾸면 이전 사용자의 범위가 남지 않고 새 사용자의 첫 범위를 보여 준다', async () => {
    const scope0 = makeScope({ id: 'scope-0', code: 'AAA-001', name: 'QA 첫 범위', scopeVersion: 1 });
    const scope1 = makeScope({ id: 'scope-1', code: 'PDM-001', name: '공통 범위', scopeVersion: 5 });
    setupScopeReloadServer({
      pm: [scope1],
      qa: [scope0, scope1],
    });

    renderWithProviders(<><AppRoutes /><Where /></>, { entries: ['/pdm/parts'], login: 'pm' });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1'));

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-0'));
    expect(where()).toBe('/pdm/parts');
  });

  it('UNSAVED-15 보여 주던 범위가 목록에서 빠지면 남은 첫 범위로 옮기고, 범위가 없으면 빈 화면을 보여 준다', async () => {
    const scope1 = makeScope({ id: 'scope-1', code: 'PDM-001', name: '첫 범위', scopeVersion: 5 });
    const scope2 = makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위', scopeVersion: 5 });
    const server = setupScopeReloadServer({ pm: [scope1, scope2] });

    renderWithProviders(<><AppRoutes /><Where /></>, { entries: ['/pdm/parts'], login: 'pm' });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1'));

    server.setScopes('pm', [scope2]);
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));

    server.setScopes('pm', []);
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    expect(await screen.findByText('접근 가능한 PDM 범위가 없습니다.')).toBeInTheDocument();
  });

  it('UNSAVED-16 다른 범위로 전환한 뒤 scope 없는 주소로 뒤로 가면 원래 범위와 대상을 보여 준다', async () => {
    const scope1 = makeScope({ id: 'scope-1', code: 'PDM-001', name: '첫 범위', scopeVersion: 5 });
    const scope2 = makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위', scopeVersion: 5 });
    setupScopeReloadServer({ pm: [scope1, scope2] });

    window.history.replaceState(null, '', '/pdm/parts');
    try {
      render(
        <BrowserRouter>
          <SessionProvider initialLogin="pm">
            <AppRoutes />
            <Where />
          </SessionProvider>
        </BrowserRouter>,
      );
      const user = userEvent.setup();
      await user.click(await screen.findByTestId('pdm-part-row-item-1'));
      await waitFor(() => expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('처음 item-1'));
      await user.click(screen.getByTestId('pdm-part-row-item-2'));
      await waitFor(() => expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('처음 item-2'));

      await user.selectOptions(screen.getByTestId('pdm-scope-select'), 'scope-2');
      await waitFor(() => expect(where()).toBe('/pdm/parts?scope=scope-2'));
      expect(await screen.findByTestId('pdm-part-row-item-b1')).toBeInTheDocument();

      act(() => window.history.back());
      await waitFor(() => expect(where()).toBe('/pdm/parts?part=item-1'));
      await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1'));
      expect(await screen.findByTestId('pdm-part-edit-name')).toHaveValue('처음 item-1');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('UNSAVED-17 주소로 다른 범위를 고른 뒤 같은 메뉴를 다시 누르면 첫 범위로 돌아가 새로고침해도 대상이 유지된다', async () => {
    const scope1 = makeScope({ id: 'scope-1', code: 'PDM-001', name: '첫 범위', scopeVersion: 5 });
    const scope2 = makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위', scopeVersion: 5 });
    setupScopeReloadServer({ pm: [scope1, scope2] });

    const firstMount = renderWithProviders(<><AppRoutes /><Where /></>, {
      entries: ['/pdm/parts?scope=scope-2'],
      login: 'pm',
    });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    expect(await screen.findByTestId('pdm-part-row-item-b1')).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: '품목' }));
    await waitFor(() => expect(where()).toBe('/pdm/parts'));
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1'));

    await user.click(await screen.findByTestId('pdm-part-row-item-1'));
    await waitFor(() => expect(where()).toBe('/pdm/parts?part=item-1'));
    expect(await screen.findByTestId('pdm-part-edit-name')).toHaveValue('처음 item-1');

    // 새로고침을 흉내 내어 같은 주소(/pdm/parts?part=item-1)로 다시 열어도 같은 범위와 대상이 보인다.
    const addressAfterSelect = where()!;
    firstMount.unmount();
    renderWithProviders(<><AppRoutes /><Where /></>, { entries: [addressAfterSelect], login: 'pm' });
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1'));
    expect(await screen.findByTestId('pdm-part-edit-name')).toHaveValue('처음 item-1');
  });
});

describe('검색 중 생성 안내, 문서 체크인 이탈 보호, BOM canAutoLeave', () => {
  const DOC = CASES[1];
  const BOM = CASES[4];

  it('UNSAVED-19 초안을 둔 채 검색(q) 중 새 품목·문서를 만들면 현재 화면을 유지하고 안내 문구를 표시한다', async () => {
    const partSession = await open(PART);
    edit(partSession.input, '고친 품목 초안');
    await partSession.user.type(screen.getByTestId('pdm-part-search-input'), 'NO{Enter}');
    await waitFor(() => expect(where()).toContain('q=NO'));

    await partSession.user.click(screen.getByTestId('pdm-open-create-part-btn'));
    await partSession.user.type(screen.getByTestId('pdm-part-number-input'), 'P-3');
    await partSession.user.type(screen.getByTestId('pdm-part-name-input'), '새 품목');
    await partSession.user.click(screen.getByTestId('pdm-create-part-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-create-part-modal')).not.toBeInTheDocument());
    await settle();

    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toContain('part=item-1');
    expect(where()).toContain('q=NO');
    expect(partSession.input).toHaveValue('고친 품목 초안');
    expect(screen.getByTestId('pdm-part-created-notice')).toHaveTextContent(
      '새 품목을 만들었습니다. 저장하지 않은 초안이 있어 현재 화면을 유지합니다.',
    );

    await partSession.user.clear(screen.getByTestId('pdm-part-search-input'));
    await partSession.user.click(screen.getByTestId('pdm-part-search-btn'));
    await waitFor(() => expect(screen.queryByTestId('pdm-part-created-notice')).not.toBeInTheDocument());

    await partSession.user.click(screen.getByTestId('pdm-part-discard-btn'));
    await partSession.user.click(screen.getByTestId('pdm-part-discard-confirm'));
    await waitFor(() => expect(unload()).toBe(false));
  });

  it('UNSAVED-19B 문서도 초안을 둔 채 검색(q) 중 새 문서를 만들면 안내 문구를 표시하고 닫을 수 있다', async () => {
    const docSession = await open(DOC);
    edit(docSession.input, '고친 문서 초안');
    await docSession.user.type(screen.getByTestId('pdm-doc-search-input'), 'NO{Enter}');
    await waitFor(() => expect(where()).toContain('q=NO'));

    await docSession.user.click(screen.getByTestId('pdm-open-create-doc-btn'));
    await docSession.user.type(screen.getByTestId('pdm-doc-number-input'), 'DOC-3');
    await docSession.user.type(screen.getByTestId('pdm-doc-title-input'), '새 문서');
    await docSession.user.click(screen.getByTestId('pdm-create-doc-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-create-doc-modal')).not.toBeInTheDocument());
    await settle();

    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toContain('doc=item-1');
    expect(where()).toContain('q=NO');
    expect(docSession.input).toHaveValue('고친 문서 초안');
    expect(screen.getByTestId('pdm-doc-created-notice')).toHaveTextContent(
      '새 문서를 만들었습니다. 저장하지 않은 초안이 있어 현재 화면을 유지합니다.',
    );

    await docSession.user.click(screen.getByRole('button', { name: '생성 안내 닫기' }));
    expect(screen.queryByTestId('pdm-doc-created-notice')).not.toBeInTheDocument();
  });

  it('UNSAVED-20 문서 체크인 파일·메모 입력도 이탈 보호에 연결되고, 버리고 이동·체크인 완료·체크아웃 취소 시 정리된다', async () => {
    const setupDocCheckinServer = () => {
      let version = 5;
      let checkedOut = true;
      const makeDoc = (id: string) => ({
        ...HELD,
        id,
        number: `NO-${id}`,
        title: `처음 ${id}`,
        file: null,
        checkout:
          id === 'item-1' && checkedOut
            ? { userId: 'u-pm', checkedOutAt: '2026-12-23T00:00:00Z', baseRevisionId: REVISION.revisionId }
            : null,
      });
      installMockFetch((req) => {
        if (req.pathname === '/api/v1/pdm/scopes') {
          return jsonResponse({ items: [makeScope({ scopeVersion: version })] });
        }
        const path = req.pathname.replace(/^\/api\/v1\/pdm\/scopes\/[^/]+/, '');
        if (path === '/documents') {
          return jsonResponse({ scopeVersion: version, items: [makeDoc('item-1'), makeDoc('item-2')] });
        }
        if (path === '/documents/item-1/checkin' && req.method === 'POST') {
          version += 1;
          checkedOut = false;
          return jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: makeDoc('item-1') });
        }
        if (path === '/documents/item-1/cancel-checkout' && req.method === 'POST') {
          version += 1;
          checkedOut = false;
          return jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: makeDoc('item-1') });
        }
        const match = /^\/documents\/(item-\d)$/.exec(path);
        if (match) {
          return jsonResponse({ scopeVersion: version, item: makeDoc(match[1]) });
        }
        if (req.method === 'GET') return jsonResponse({ scopeVersion: version, items: [] });
        return undefined;
      });
      return {
        setCheckedOut: (next: boolean) => {
          checkedOut = next;
        },
      };
    };

    const server = setupDocCheckinServer();
    const user = userEvent.setup();
    renderWithProviders(<><AppRoutes /><Where /></>, { entries: [urlOf(DOC)], login: 'pm' });
    const noteInput = await screen.findByTestId('pdm-doc-checkin-note');
    await settle();
    expect(unload()).toBe(false);

    // 1) 메모와 파일을 입력하면 이탈 확인을 묻고, 계속 편집은 유지하며, 버리고 이동은 체크인 입력도 정리한다.
    await user.type(noteInput, '검토 의견 반영');
    const file = new File(['hello'], 'drawing.pdf', { type: 'application/pdf' });
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), file);
    expect(unload()).toBe(true);

    await user.click(screen.getByTestId('pdm-doc-row-item-2'));
    expect(dialog()).toBeInTheDocument();
    await user.click(screen.getByTestId('unsaved-stay-btn'));
    expect(where()).toBe(urlOf(DOC, 'item-1'));
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue('검토 의견 반영');
    expect(screen.getByText(/선택: drawing\.pdf/)).toBeInTheDocument();

    await user.click(screen.getByTestId('pdm-doc-row-item-2'));
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(() => expect(where()).toBe(urlOf(DOC, 'item-2')));
    await settle();
    expect(unload()).toBe(false);

    // 다시 item-1로 돌아와도 체크인 입력이 초기화돼 있다.
    await user.click(screen.getByTestId('pdm-doc-row-item-1'));
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue(''));
    expect(screen.queryByText(/선택: drawing\.pdf/)).not.toBeInTheDocument();
    expect(unload()).toBe(false);

    // 2) 체크인을 완료하면 dirty가 해제되어 이동 시 묻지 않는다.
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), file);
    await user.type(screen.getByTestId('pdm-doc-checkin-note'), '최종 파일');
    expect(unload()).toBe(true);
    await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-checkin-form')).not.toBeInTheDocument());
    await settle();
    expect(unload()).toBe(false);

    await user.click(screen.getByTestId('pdm-doc-row-item-2'));
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(urlOf(DOC, 'item-2'));

    // 3) 체크아웃 취소 후에도 dirty가 해제되어 이동 시 묻지 않는다.
    server.setCheckedOut(true);
    await user.click(screen.getByTestId('pdm-doc-row-item-1'));
    const cancelNote = await screen.findByTestId('pdm-doc-checkin-note');
    await user.type(cancelNote, '취소 전 메모');
    expect(unload()).toBe(true);
    await user.click(screen.getByTestId('pdm-doc-cancel-checkout-btn'));
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-checkin-form')).not.toBeInTheDocument());
    await settle();
    expect(unload()).toBe(false);

    await user.click(screen.getByTestId('pdm-doc-row-item-2'));
    expect(dialog()).not.toBeInTheDocument();
    expect(where()).toBe(urlOf(DOC, 'item-2'));
  });

  it('UNSAVED-21 BOM 저장 대기 중 편집 불가(발행 등)로 바뀌어 실패하면 확인 창만 닫고 자동 이동하지 않는다', async () => {
    const { state, user, input } = await open(BOM);
    let release = () => {};
    state.gate = new Promise((resolve) => {
      release = resolve;
    });
    edit(input, '7');
    state.version = 9;
    state.saved = {
      ...makeBomDetail({
        id: 'item-1',
        revision: makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' }),
      }),
      source: null,
    };

    await user.click(screen.getByTestId(BOM.save));
    await user.click(screen.getByTestId('pdm-bom-row-item-2'));
    expect(dialog()).toBeInTheDocument();

    state.gate = null;
    release();
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    await settle();

    expect(where()).toBe(urlOf(BOM, 'item-1'));
    expect(screen.queryByTestId(BOM.save)).not.toBeInTheDocument();
  });
});
