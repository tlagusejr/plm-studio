import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ProjectRole } from '../src/api/types';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 버전 충돌(409) 뒤의 비교 조회가 일시 실패한 작업 창을 닫고 다시 수정한다.
 * 닫을 때는 읽지 않는다(wbsStaleClose.test.tsx). 다음에 수정을 누르면 상세와 목록을 먼저 읽고, 새 값이 온 뒤에만 입력을 받는다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const PROJECT = '/projects/pa';
const WBS = '/projects/pa/wbs';
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const FRESH = { title: '서버 이름', progress: 40 };
const input = () => query('task-progress-input');
const shown = () => input() && {
  title: (get('task-title-input') as HTMLInputElement).value,
  progress: (get('task-progress-input') as HTMLInputElement).valueAsNumber,
};

async function open(role: ProjectRole = 'PM') {
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = role;
  Object.assign(state.tasks[0], { assigneeId: 'u-qa', progress: 25 });
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { holdRead } = serveInServerOrder(backend);
  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const setTask = (patch: object) => remote(() => {
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, ...patch } : task));
  });
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const type = async (value: string) => {
    await user.clear(get('task-progress-input'));
    await user.type(get('task-progress-input'), value);
  };
  const close = async (how: string = 'Escape') => {
    if (how === 'Escape') await user.keyboard('{Escape}');
    else await user.click(within(get('task-modal')).getByRole('button', { name: how }));
    await settle();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
  };
  const refresh = async () => {
    await user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
    await settle();
  };
  const sent = () => backend.writes().map((w) => w.ifMatch);
  /** 하는 동안 이 프로젝트의 상세와 목록을 읽은 횟수. 다른 프로젝트나 사용자로는 읽지 않아야 한다. */
  const readsDuring = async (act: () => Promise<void>) => {
    const from = backend.calls.length;
    await act();
    const reads = backend.calls.slice(from).filter((c) => c.method === 'GET');
    expect(reads.filter((c) => c.user !== 'qa' || /^\/projects\/(?!pa(\/|$))/.test(c.path))).toEqual([]);
    return { project: reads.filter((c) => c.path === PROJECT).length, wbs: reads.filter((c) => c.path === WBS).length };
  };
  return { state, backend, holdRead, app, user, remote, setTask, click, type, close, refresh, sent, readsDuring };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** 지금 목록의 버전으로 보낸 저장이 실제 버전 비교로 거절된다. */
async function save60(t: Opened) {
  await t.click('wbs-edit-pa-t1');
  await t.type('60');
  if (t.state.project.projectVersion === 5) t.setTask(FRESH);
  await t.click('save-task-btn');
  expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
}

/** 비교 조회가 일시 실패한다. 입력은 그대로 있고, 닫아도 아무것도 읽거나 보내지 않는다. */
async function failAndClose(t: Opened, failing: RegExp = LIST, how = 'Escape') {
  const before = t.sent();
  const read = t.holdRead(failing);
  await t.click('task-compare-btn');
  await read.fail(503, 'INTERNAL_ERROR', '비교 실패');
  expect(get('task-compare-failed')).toHaveTextContent('비교 실패');
  expect(input()).toHaveValue(60);
  expect(get('save-task-btn')).toBeDisabled();
  expect(await t.readsDuring(() => t.close(how))).toEqual(NONE);
  expect(query('project-detail-error')).toBeNull();
  expect(t.sent()).toEqual(before);
}

async function failedCompare(role: ProjectRole = 'PM', failing?: RegExp, how?: string) {
  const t = await open(role);
  await save60(t);
  await failAndClose(t, failing, how);
  expect(t.sent()).toEqual(['"5"']);
  return t;
}

/** 새 값이 보이고, 직접 고쳐 저장해야만 그 버전으로 한 번 보낸다. */
async function saveFresh(t: Opened, before: string[] = ['"5"'], version = 6) {
  expect(shown()).toEqual(FRESH);
  expect(query('task-conflict')).toBeNull();
  expect(t.sent()).toEqual(before);
  await t.type('70');
  await t.click('save-task-btn');
  expect(t.sent()).toEqual([...before, `"${version}"`]);
  expect(t.state.tasks[0]).toMatchObject({ title: FRESH.title, progress: 70 });
  expect(query('task-modal')).toBeNull();
}

describe('비교 조회가 실패한 창을 닫고 다시 수정할 때', () => {
  it.each([
    ['PM', '목록', LIST, 'Escape'], ['PM', '상세', DETAIL, '취소'], ['MEMBER', '목록', LIST, '모달 닫기'],
  ] as const)('%s: %s 조회가 실패했으면 상세와 목록을 한 번씩 읽고 새 값으로 편집한다', async (role, _name, failing, how) => {
    const t = await failedCompare(role, failing, how);
    const reads = await t.readsDuring(() => t.click('wbs-edit-pa-t1'));
    const reopened = shown();
    expect(t.state.project.projectVersion).toBe(6);
    await t.type('70');
    await t.click('save-task-btn');
    // 한 번에 비교해, 실패하면 다시 연 값과 실제로 보낸 버전이 함께 보이게 한다.
    expect({ reads, reopened, sent: t.sent(), saved: t.state.tasks[0].progress }).toEqual({
      reads: ONCE, reopened: FRESH, sent: ['"5"', '"6"'], saved: 70,
    });
    expect(query('task-modal')).toBeNull();
  });

  it('상세와 목록이 모두 올 때까지 입력을 받지 않는다', async () => {
    const t = await failedCompare();
    const [detail, list] = [t.holdRead(DETAIL), t.holdRead(LIST)];
    await t.click('wbs-edit-pa-t1');
    expect(get('task-modal')).toBeInTheDocument();
    expect(input()).toBeNull();
    expect(detail.arrived()).toBe(true);
    await detail.succeed();
    expect(list.arrived()).toBe(true);
    expect(input()).toBeNull();
    await list.succeed();
    await saveFresh(t);
  });

  it('다른 작업을 눌러도 먼저 읽고, 누른 작업을 새 버전으로 연다', async () => {
    const t = await failedCompare();
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t2'))).toEqual(ONCE);
    expect(shown()).toEqual({ title: 'A 작업2', progress: 0 });
    await t.type('30');
    await t.click('save-task-btn');
    expect(t.sent()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks.map((task) => task.progress)).toEqual([40, 30]);
  });

  it('앞서 목록만 읽지 못해 상세가 이미 새 버전이어도 목록까지 새로 읽는다', async () => {
    const t = await open();
    await save60(t);
    const list = t.holdRead(LIST);
    await t.close();
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    await save60(t);
    expect(t.sent()).toEqual(['"5"', '"5"']);
    await failAndClose(t);
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(ONCE);
    await saveFresh(t, ['"5"', '"5"']);
  });
});

describe('다시 수정하려고 읽은 조회가 실패할 때', () => {
  it('상세를 읽지 못하면 같은 주소에서 직접 다시 읽은 뒤 편집한다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click('wbs-edit-pa-t1');
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expect(get('project-detail-error')).toHaveTextContent('상세 조회 실패');
    expect(query('task-modal')).toBeNull();
    await t.click('project-detail-retry');
    expect(t.app.path()).toBe('/projects/pa?tab=wbs');
    expect(query('task-modal')).toBeNull();
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(NONE);
    await saveFresh(t);
  });

  it('목록을 읽지 못하면 옛 값으로 열지 않고, 다시 누르면 다시 읽는다', async () => {
    const t = await failedCompare();
    const list = t.holdRead(LIST);
    await t.click('wbs-edit-pa-t1');
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(within(get('wbs-tab')).getByText(/목록 조회 실패/)).toBeInTheDocument();
    expect(get('wbs-edit-pa-t1')).toHaveFocus();
    expect(t.sent()).toEqual(['"5"']);
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(ONCE);
    await saveFresh(t);
  });
});

describe('다시 수정하려고 읽은 권한과 상태', () => {
  it.each<[string, ProjectRole, (t: Opened) => void]>([
    ['PM이 아니게 됐으면', 'PM', (t) => t.remote(() => {
      t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
    })],
    ['담당자가 바뀌었으면', 'MEMBER', (t) => t.setTask({ assigneeId: 'u-pm' })],
    ['작업이 삭제됐으면', 'PM', (t) => t.remote(() => { t.state.tasks = t.state.tasks.slice(1); })],
    ['프로젝트가 완료됐으면', 'PM', (t) => t.remote(() => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; })],
  ])('%s 창을 열지 않는다', async (_name, role, change) => {
    const t = await failedCompare(role);
    change(t);
    await t.click('wbs-edit-pa-t1');
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v7');
    expect(t.sent()).toEqual(['"5"']);
  });

  it('프로젝트에서 빠졌으면 창과 목록을 지운다', async () => {
    const t = await failedCompare();
    t.remote(() => { t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa'); });
    await t.click('wbs-edit-pa-t1');
    expect(get('project-detail-error')).toBeInTheDocument();
    expect(query('project-detail-retry')).toBeNull();
    for (const id of ['task-modal', 'wbs-tab']) expect(query(id)).toBeNull();
    expect(screen.queryByText(/A 작업|서버 이름/)).toBeNull();
    expect(t.sent()).toEqual(['"5"']);
  });
});

describe('읽는 사이 떠날 때', () => {
  it('기다리던 창을 닫으면 늦은 응답이 창을 다시 열지 않는다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click('wbs-edit-pa-t1');
    expect(detail.arrived()).toBe(true);
    await t.close();
    await detail.succeed();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(t.sent()).toEqual(['"5"']);
    await t.click('wbs-edit-pa-t1');
    await saveFresh(t);
  });

  it.each(['다른 프로젝트', '다른 사용자'])('%s의 화면을 늦은 거절이 바꾸지 않는다', async (to) => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click('wbs-edit-pa-t1');
    expect(detail.arrived()).toBe(true);
    await t.close();
    if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await detail.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(query('project-detail-error')).toBeNull();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : FRESH.title);
    expect(t.sent()).toEqual(['"5"']);
  });
});

describe('먼저 읽을 이유가 없을 때', () => {
  it('직접 새로고침했으면 바로 열고, 그 뒤의 새 변경은 실제 충돌로 알린다', async () => {
    const t = await failedCompare();
    await t.refresh();
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(NONE);
    expect(shown()).toEqual(FRESH);
    await t.type('70');
    t.setTask({ progress: 45 });
    await t.click('save-task-btn');
    expect(t.sent()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks[0].progress).toBe(45);
    expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
    expect(input()).toHaveValue(70);
  });

  it('실패한 비교를 다시 해 저장하면 다음 수정은 바로 연다', async () => {
    const t = await open();
    await save60(t);
    const read = t.holdRead(LIST);
    await t.click('task-compare-btn');
    await read.fail(503, 'INTERNAL_ERROR', '비교 실패');
    await t.click('task-compare-btn');
    await t.click('task-conflict-progress-mine');
    await t.click('task-conflict-apply');
    expect(t.sent()).toEqual(['"5"']);
    await t.click('save-task-btn');
    expect(t.sent()).toEqual(['"5"', '"6"']);
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(NONE);
    expect(shown()).toEqual({ title: FRESH.title, progress: 60 });
  });
});
