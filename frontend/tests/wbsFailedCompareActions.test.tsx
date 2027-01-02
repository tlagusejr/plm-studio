import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 버전 충돌(409) 뒤의 비교 조회가 일시 실패한 작업 창을 닫고, 수정이 아닌 동작을 누른다(수정은 wbsFailedCompareEdit.test.tsx).
 * 닫을 때는 읽지 않는다. 다음에 누른 동작이 상세와 목록을 먼저 읽고, 옛 목록으로는 창을 열거나 보내지 않는다.
 * 읽은 뒤 창이 이어서 열리든 한 번 더 눌러야 열리든 통과한다. 쓰기는 언제나 그 창에서 직접 확정해야 한다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const dialogs = () => screen.queryAllByRole('dialog');
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const OLD = 'A 작업1';
const FRESH = '서버 이름';

async function open() {
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = 'PM';
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const close = async () => {
    await user.keyboard('{Escape}');
    await settle();
    expect(dialogs()).toEqual([]);
  };
  const sent = () => backend.writes().map((w) => `${w.method} ${w.ifMatch}`);
  const readsDuring = async (act: () => Promise<void>) => {
    const from = backend.calls.length;
    await act();
    const reads = backend.calls.slice(from).filter((c) => c.method === 'GET');
    return {
      project: reads.filter((c) => c.path === '/projects/pa').length,
      wbs: reads.filter((c) => c.path === '/projects/pa/wbs').length,
    };
  };
  return { state, backend, dependencies, holdRead, app, user, remote, click, close, sent, readsDuring };
}
type Opened = Awaited<ReturnType<typeof open>>;

interface Action {
  button: string;
  window: string;
  /** 이 창에서 쓰기를 확정하는 버튼. */
  confirm: string;
  fill: (t: Opened) => Promise<void>;
  write: string;
  /** 쓰기가 서버에 한 번 반영됐는지 본다. */
  result: (t: Opened) => unknown;
  expected: unknown;
}
const typeTitle = (t: Opened) => t.user.type(get('task-title-input'), '새 작업');
const added = (t: Opened) => t.state.tasks.filter((task) => task.title === '새 작업').map((task) => task.parentId);
const ACTIONS = {
  '작업 추가': {
    button: 'open-add-task-btn', window: 'task-modal', confirm: 'save-task-btn', write: 'POST',
    fill: typeTitle, result: added, expected: [null],
  },
  '하위 작업 추가': {
    button: 'wbs-add-child-pa-t1', window: 'task-modal', confirm: 'save-task-btn', write: 'POST',
    fill: async (t) => {
      expect(get('task-parent-select')).toHaveValue('pa-t1');
      await typeTitle(t);
    },
    result: added, expected: ['pa-t1'],
  },
  '행 삭제': {
    button: 'wbs-delete-pa-t1', window: 'delete-task-modal', confirm: 'confirm-delete-task-btn', write: 'DELETE',
    fill: async () => {}, result: (t) => t.state.tasks.map((task) => task.id), expected: ['pa-t2'],
  },
  '의존선 추가': {
    button: 'open-add-dependency-btn', window: 'dependency-modal', confirm: 'save-dep-btn', write: 'POST',
    fill: async (t) => {
      await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
      await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
    },
    result: (t) => (t.dependencies.pa ?? []).map((edge) => [edge.predecessorId, edge.successorId]),
    expected: [['pa-t1', 'pa-t2']],
  },
} satisfies Record<string, Action>;
type Name = keyof typeof ACTIONS;
const NAMES = Object.keys(ACTIONS) as Name[];
const actionOf = (name: Name): Action => ACTIONS[name];

/** v5로 보낸 저장이 거절되고, 비교 조회가 일시 실패한 창을 닫는다. 닫을 때는 아무것도 읽거나 보내지 않는다. */
async function failedCompare() {
  const t = await open();
  await t.click('wbs-edit-pa-t1');
  await t.user.clear(get('task-progress-input'));
  await t.user.type(get('task-progress-input'), '60');
  t.remote(() => {
    t.state.tasks = t.state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, title: FRESH } : task));
  });
  await t.click('save-task-btn');
  expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
  const list = t.holdRead(LIST);
  await t.click('task-compare-btn');
  await list.fail(503, 'INTERNAL_ERROR', '비교 실패');
  expect(get('task-compare-failed')).toHaveTextContent('비교 실패');
  expect(await t.readsDuring(t.close)).toEqual(NONE);
  expect(t.sent()).toEqual(['PATCH "5"']);
  return t;
}

/** 동작의 창이 열릴 때까지 누른다. 첫 누름이 읽기만 했으면 한 번 더 누른다. */
async function reach(t: Opened, { button, window }: Action) {
  await t.click(button);
  if (!query(window)) await t.click(button);
  expect(get(window)).toContainElement(document.activeElement as HTMLElement);
}

/** 창에 보이는 첫 작업의 이름. 추가 창에서는 상위 작업이나 의존선의 선택지다. */
const offered = ({ window }: Action) => [OLD, FRESH].filter((title) => get(window).textContent!.includes(title));

/** 창을 연 뒤 직접 확정해, 실패하면 읽은 횟수와 보인 값, 실제로 보낸 버전이 함께 보이게 한다. */
async function complete(t: Opened, action: Action) {
  const reads = await t.readsDuring(() => reach(t, action));
  const names = offered(action);
  await action.fill(t);
  const beforeConfirm = t.sent();
  await t.click(action.confirm);
  return { reads, names, beforeConfirm, sent: t.sent(), result: action.result(t) };
}
const completed = (action: Action, reads: typeof NONE) => ({
  reads, names: [FRESH], beforeConfirm: ['PATCH "5"'], sent: ['PATCH "5"', `${action.write} "6"`], result: action.expected,
});

describe('비교 조회가 실패한 창을 닫고 다른 동작을 누를 때', () => {
  it.each(NAMES)('%s: 상세와 목록을 한 번씩 읽고, 새 값을 보고 확정해야 새 버전으로 한 번 보낸다', async (name) => {
    const t = await failedCompare();
    const action = actionOf(name);
    expect(await complete(t, action)).toEqual(completed(action, ONCE));
    expect(dialogs()).toEqual([]);
  });

  it.each(NAMES)('%s: 상세와 목록이 모두 올 때까지 입력이나 확정을 받지 않는다', async (name) => {
    const t = await failedCompare();
    const action = actionOf(name);
    const [detail, list] = [t.holdRead(DETAIL), t.holdRead(LIST)];
    await t.click(action.button);
    expect(query(action.confirm)).toBeNull();
    expect(detail.arrived()).toBe(true);
    await detail.succeed();
    expect(list.arrived()).toBe(true);
    expect(query(action.confirm)).toBeNull();
    await list.succeed();
    expect(t.sent()).toEqual(['PATCH "5"']);
    if (!query(action.window)) await t.click(action.button);
    expect(offered(action)).toEqual([FRESH]);
  });

  it('그사이 삭제된 작업은 의존선의 선택지에 없다', async () => {
    const t = await failedCompare();
    t.remote(() => { t.state.tasks = t.state.tasks.slice(1); });
    await reach(t, actionOf('의존선 추가'));
    const choices = within(get('dep-pred-select')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(choices).toEqual(['', 'pa-t2']);
    expect(t.sent()).toEqual(['PATCH "5"']);
  });
});

describe('먼저 읽은 결과가 동작을 허용하지 않을 때', () => {
  const noLongerPm = (t: Opened) => t.remote(() => {
    t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
  });
  const closed = (t: Opened) => t.remote(() => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; });
  const gone = (t: Opened) => t.remote(() => { t.state.tasks = t.state.tasks.slice(1); });

  it.each<[Name, string, (t: Opened) => void]>([
    ['작업 추가', 'PM이 아니게 됐으면', noLongerPm],
    ['의존선 추가', '프로젝트가 완료됐으면', closed],
    ['하위 작업 추가', '상위 작업이 삭제됐으면', gone],
    ['하위 작업 추가', '프로젝트가 완료됐으면', closed],
    ['행 삭제', '작업이 이미 삭제됐으면', gone],
    ['행 삭제', 'PM이 아니게 됐으면', noLongerPm],
  ])('%s: %s 창을 열지 않고 버튼도 없앤다', async (name, _reason, change) => {
    const t = await failedCompare();
    change(t);
    await t.click(actionOf(name).button);
    expect(dialogs()).toEqual([]);
    expect(query(actionOf(name).button)).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v7');
    expect(t.sent()).toEqual(['PATCH "5"']);
  });
});

describe('먼저 읽은 조회가 실패할 때', () => {
  it.each<Name>(['작업 추가', '행 삭제'])('%s: 상세를 읽지 못하면 직접 다시 읽은 뒤에 연다', async (name) => {
    const t = await failedCompare();
    const action = actionOf(name);
    const detail = t.holdRead(DETAIL);
    await t.click(action.button);
    expect(detail.arrived()).toBe(true);
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expect(get('project-detail-error')).toHaveTextContent('상세 조회 실패');
    expect(dialogs()).toEqual([]);
    await t.click('project-detail-retry');
    expect(dialogs()).toEqual([]);
    expect(await complete(t, action)).toEqual(completed(action, NONE));
  });

  it.each<Name>(['하위 작업 추가', '의존선 추가'])('%s: 목록을 읽지 못하면 옛 목록으로 열지 않고, 다시 누르면 다시 읽는다', async (name) => {
    const t = await failedCompare();
    const action = actionOf(name);
    const list = t.holdRead(LIST);
    await t.click(action.button);
    expect(list.arrived()).toBe(true);
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(dialogs()).toEqual([]);
    expect(within(get('wbs-tab')).getByText(/목록 조회 실패/)).toBeInTheDocument();
    expect(await complete(t, action)).toEqual(completed(action, ONCE));
  });
});

it.each<Name>(['작업 추가', '행 삭제'])('%s: 읽는 사이 다른 프로젝트로 옮기면 늦은 응답이 창을 열지 않는다', async (name) => {
  const t = await failedCompare();
  const detail = t.holdRead(DETAIL);
  await t.click(actionOf(name).button);
  expect(detail.arrived()).toBe(true);
  if (dialogs().length) await t.close();
  await t.app.go('/projects/pb?tab=wbs');
  await settle();
  await detail.succeed();
  expect(dialogs()).toEqual([]);
  expect(get('wbs-tab')).toHaveTextContent('B 작업1');
  expect(t.sent()).toEqual(['PATCH "5"']);
});

it.each(NAMES)('%s: 직접 새로고침했으면 더 읽지 않고 바로 연다', async (name) => {
  const t = await failedCompare();
  const action = actionOf(name);
  await t.user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
  await settle();
  expect(await complete(t, action)).toEqual(completed(action, NONE));
});
