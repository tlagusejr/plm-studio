import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRole } from '../src/api/types';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/** 프로젝트 상세를 일시적으로 읽지 못하면 화면을 떠나지 않고 다시 읽는다. 읽을 수 없다는 답에는 다시 읽기를 권하지 않는다. */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const PROJECT = /^\/projects\/pa$/;
const MEMBERS = /^\/projects\/pa\/members$/;
const WBS = /^\/projects\/pa\/wbs$/;
const WBS_URL = '/projects/pa?tab=wbs&highlight=pa-t2';
const NAMES = { ko: '다시 불러오기', en: 'Try again' };
const retry = (locale: keyof typeof NAMES = 'ko') => screen.queryByRole('button', { name: NAMES[locale] });
const down = (held: Held) => held.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');

/** held의 조회는 화면을 그리기 전에 붙잡는다. */
function start(url: string, { role = 'MEMBER' as ProjectRole, locale = 'ko', held = [] as RegExp[] } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = role;
  state.tasks.forEach((task) => Object.assign(task, { assigneeId: 'u-qa', progress: 25 }));
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { holdRead } = serveInServerOrder(backend);
  const first = held.map(holdRead);
  const user = userEvent.setup();
  const assign = (id: string, assigneeId: string) => {
    state.tasks = state.tasks.map((task) => (task.id === id ? { ...task, assigneeId } : task));
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const edit = async (id: string, value: string) => {
    await user.click(await screen.findByTestId(`wbs-edit-${id}`));
    await user.clear(get('task-progress-input'));
    await user.type(get('task-progress-input'), value);
  };
  /** 키보드로 다시 읽는다. */
  const again = async (locale2: keyof typeof NAMES = 'ko') => {
    const button = retry(locale2);
    expect(button).toBeInTheDocument();
    button!.focus();
    await user.keyboard('{Enter}');
    await settle();
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  return { state, backend, holdRead, first, user, assign, click, edit, again, ifMatches, app: renderApp(url, 'qa') };
}
type Started = ReturnType<typeof start>;

/** 권한이 바뀐 저장이 거절된 뒤 창을 닫고, 이어지는 상세 조회가 일시 실패한 상태. */
async function refusedThenDown(t: Started) {
  await t.edit('pa-t1', '60');
  t.assign('pa-t1', 'u-pm');
  await t.click('save-task-btn');
  const held = t.holdRead(PROJECT);
  await t.user.keyboard('{Escape}');
  await settle();
  expect(held.arrived()).toBe(true);
  await down(held);
}

/** 읽지 못한 프로젝트의 이전 내용과 편집은 남지 않는다. */
function expectOnlyError() {
  const page = get('project-detail-error');
  expect(within(page).getByRole('link', { name: '프로젝트 목록으로 돌아가기' })).toBeInTheDocument();
  for (const id of ['wbs-tab', 'task-modal', 'project-header-version']) expect(query(id)).toBeNull();
  expect(screen.queryByText('A 작업1')).toBeNull();
  expect(screen.queryByDisplayValue('60')).toBeNull();
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('상세의 일시적인 조회 실패', () => {
  it.each(['ko', 'en'] as const)('%s: 거절된 편집 뒤의 503에서 같은 탭으로 다시 읽고, 새 권한과 버전으로만 직접 저장한다', async (locale) => {
    const t = start(WBS_URL, { locale });
    await refusedThenDown(t);
    expectOnlyError();
    expect(retry(locale)).toBeInTheDocument();
    await t.again(locale);
    expect(t.app.path()).toBe(WBS_URL);
    expect(query('project-detail-error')).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v6');
    expect(get('project-tab-wbs')).toHaveAttribute('aria-selected', 'true');
    expect(get('project-tab-wbs')).toHaveFocus();
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.edit('pa-t2', '30');
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks.map((task) => task.progress)).toEqual([25, 30]);
  });

  it('거듭 실패하면 다시 읽기 버튼으로 초점을 돌려주고, 누를 때마다 한 번만 읽는다', async () => {
    const t = start(WBS_URL);
    await refusedThenDown(t);
    const reads = () => t.backend.calls.filter((c) => c.method === 'GET' && c.path === '/projects/pa').length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = reads();
      const held = t.holdRead(PROJECT);
      await t.again();
      await down(held);
      expect(retry()).toHaveFocus();
      expect(reads()).toBe(before + 1);
      expectOnlyError();
    }
    await t.again();
    expect(get('wbs-tab')).toHaveTextContent('A 작업1');
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('상세만 다시 읽히고 목록이 실패하면 옛 편집을 열지 않고, 목록까지 읽은 뒤에 연다', async () => {
    const t = start(WBS_URL);
    await refusedThenDown(t);
    const list = t.holdRead(WBS);
    await t.again();
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(get('wbs-tab')).toHaveTextContent('목록 조회 실패');
    expect(screen.queryAllByTestId(/^wbs-edit-/)).toEqual([]);
    await t.user.click(screen.getByRole('button', { name: '새로고침' }));
    await settle();
    expect(screen.getAllByTestId(/^wbs-edit-/).map((el) => el.dataset.testid)).toEqual(['wbs-edit-pa-t2']);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('다시 읽을 때 권한이 없다고 확인되면 내용도 다시 읽기 버튼도 남기지 않는다', async () => {
    const t = start(WBS_URL);
    await refusedThenDown(t);
    t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa');
    await t.again();
    expectOnlyError();
    expect(get('project-detail-error')).toHaveTextContent('FORBIDDEN');
    expect(retry()).toBeNull();
    expect(document.body).not.toHaveFocus();
  });

  it('다른 탭에서도 주소와 탭을 지키고, 함께 읽는 멤버 조회의 실패와 늦은 옛 응답을 견딘다', async () => {
    const url = '/projects/pa?tab=deliverables';
    const t = start(url, { held: [PROJECT, MEMBERS] });
    const [project, members] = t.first;
    await settle();
    await down(members);
    expectOnlyError();
    await t.again();
    expect(t.app.path()).toBe(url);
    expect(get('project-tab-deliverables')).toHaveFocus();
    await project.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(screen.queryByText('늦은 거절')).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v5');
  });

  it('응답을 받지 못한 실패에서도 다시 읽는다', async () => {
    const t = start(WBS_URL);
    const spy = vi.mocked(globalThis.fetch);
    const next = spy.getMockImplementation()!;
    let broken = true;
    spy.mockImplementation(async (input, init) => {
      if (broken && PROJECT.test(parseMockRequest(input, init).apiPath)) throw new TypeError('Failed to fetch');
      return next(input, init);
    });
    const user = t.user;
    await screen.findByTestId('wbs-edit-pa-t1');
    await user.click(get('project-tab-overview'));
    await t.app.go('/projects/pb?tab=wbs');
    await t.app.go(WBS_URL);
    await settle();
    expectOnlyError();
    broken = false;
    await t.again();
    expect(get('wbs-tab')).toHaveTextContent('A 작업1');
  });

  it.each(['프로젝트', '사용자'])('%s를 바꾸면 늦은 다시 읽기 결과가 새 화면과 초점을 바꾸지 않는다', async (change) => {
    const t = start(WBS_URL);
    await refusedThenDown(t);
    const held = t.holdRead(PROJECT);
    await t.again();
    expect(held.arrived()).toBe(true);
    if (change === '프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    const focused = document.activeElement;
    const text = change === '프로젝트' ? 'B 작업1' : 'A 작업1';
    expect(get('wbs-tab')).toHaveTextContent(text);
    await down(held);
    expect(query('project-detail-error')).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent(text);
    expect(document.activeElement).toBe(focused);
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

it.each([
  [401, 'UNAUTHENTICATED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
])('%i에는 다시 읽기를 권하지 않는다', async (status, code) => {
  const t = start(WBS_URL, { held: [PROJECT] });
  await settle();
  await t.first[0].fail(status, code, '읽을 수 없음');
  expectOnlyError();
  expect(retry()).toBeNull();
});
