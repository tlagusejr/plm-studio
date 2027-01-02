import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ProjectRole } from '../src/api/types';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 버전 충돌(409)로 거절된 작업 창을 비교하지 않고 닫은 뒤 같은 작업을 다시 연다.
 * 거절된 목록의 값과 버전으로 다시 편집하게 하지 않고, 새로 읽은 내용을 이용자가 직접 저장하게 한다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const PROJECT = /^\/projects\/pa$/;
const WBS = /^\/projects\/pa\/wbs$/;
const FRESH = { title: '서버 이름', progress: 40 };
const progress = () => query('task-progress-input');
const shown = () => ({
  title: (get('task-title-input') as HTMLInputElement).value,
  progress: (get('task-progress-input') as HTMLInputElement).valueAsNumber,
});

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
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  const reads = () => backend.calls.filter((c) => c.method === 'GET' && (PROJECT.test(c.path) || WBS.test(c.path))).length;
  return { state, backend, holdRead, app, user, remote, setTask, click, type, close, ifMatches, reads };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** v5로 편집하는 사이 다른 사용자가 v6으로 저장해, 서버가 실제 버전 비교로 거절한다. */
async function refuse(t: Opened) {
  await t.click('wbs-edit-pa-t1');
  await t.type('60');
  t.setTask(FRESH);
  await t.click('save-task-btn');
  expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
  expect(get('task-compare-btn')).toBeInTheDocument();
  expect(progress()).toHaveValue(60);
  expect(t.ifMatches()).toEqual(['"5"']);
}

/** 새로 읽은 값이 보이고, 직접 고쳐 저장해야만 그 버전으로 한 번 보낸다. */
async function saveFresh(t: Opened, version: number, title = FRESH.title) {
  expect(shown()).toEqual({ title, progress: 40 });
  expect(query('task-conflict')).toBeNull();
  expect(t.ifMatches()).toEqual(['"5"']);
  await t.type('70');
  await t.click('save-task-btn');
  expect(t.ifMatches()).toEqual(['"5"', `"${version}"`]);
  expect(t.state.tasks[0]).toMatchObject({ title, progress: 70 });
  expect(query('task-modal')).toBeNull();
}

describe('비교하지 않고 닫은 작업을 다시 열 때', () => {
  it.each([
    ['PM', '취소'], ['PM', '모달 닫기'], ['PM', 'Escape'], ['MEMBER', 'Escape'],
  ] as const)('%s가 %s로 닫으면 새 값과 새 버전으로 편집한다', async (role, how) => {
    const t = await open(role);
    await refuse(t);
    await t.close(how);
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(get('wbs-edit-pa-t1')).toHaveFocus();
    expect(t.ifMatches()).toEqual(['"5"']);

    await t.click('wbs-edit-pa-t1');
    const reopened = shown();
    await t.type('70');
    await t.click('save-task-btn');
    // 한 번에 비교해, 실패하면 다시 연 값과 실제로 보낸 버전이 함께 보이게 한다.
    expect({ reopened, sent: t.ifMatches(), saved: t.state.tasks[0].progress }).toEqual({
      reopened: FRESH, sent: ['"5"', '"6"'], saved: 70,
    });
    expect(t.state.tasks[0].title).toBe(FRESH.title);
    expect(query('task-modal')).toBeNull();
  });

  it('닫자마자 다시 열면 상세와 목록을 모두 새로 읽을 때까지 입력을 받지 않는다', async () => {
    const t = await open();
    await refuse(t);
    const [detail, list] = [t.holdRead(PROJECT), t.holdRead(WBS)];
    await t.close();
    expect(detail.arrived()).toBe(true);
    await t.click('wbs-edit-pa-t1');
    expect(progress()).toBeNull();
    await detail.succeed();
    expect(list.arrived()).toBe(true);
    expect(progress()).toBeNull();
    await list.succeed();
    await saveFresh(t, 6);
  });

  it('상세만 새로 읽은 사이에는 옛 목록으로 편집하거나 추가하지 못하게 한다', async () => {
    const t = await open();
    await refuse(t);
    const list = t.holdRead(WBS);
    await t.close();
    expect(list.arrived()).toBe(true);
    expect(query('wbs-edit-pa-t1')).toBeNull();
    // 목록은 가려지지만 도구 모음은 남는다. 옛 버전으로 추가를 시작하지 않는다.
    for (const id of ['open-add-task-btn', 'open-add-dependency-btn']) {
      await t.click(id);
      expect(screen.queryAllByRole('dialog')).toEqual([]);
    }
    await list.succeed();
    await t.click('open-add-task-btn');
    expect(get('task-modal')).toBeInTheDocument();
    await t.close();
    await t.click('wbs-edit-pa-t1');
    await saveFresh(t, 6);
  });

  it('상세와 목록 사이에 또 바뀌었으면 목록의 값과 같은 버전으로 저장한다', async () => {
    const t = await open();
    await refuse(t);
    const list = t.holdRead(WBS);
    await t.close();
    expect(list.arrived()).toBe(true);
    t.setTask({ title: '서버 이름 7' });
    await list.succeed();
    await t.click('wbs-edit-pa-t1');
    await saveFresh(t, 7, '서버 이름 7');
  });
});

describe('닫은 뒤 새로 읽은 권한과 상태', () => {
  it.each<[string, ProjectRole, (t: Opened) => void]>([
    ['PM이 아니게 됐으면', 'PM', (t) => t.remote(() => {
      t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
    })],
    ['담당자가 바뀌었으면', 'MEMBER', (t) => t.setTask({ assigneeId: 'u-pm' })],
    ['작업이 삭제됐으면', 'PM', (t) => t.remote(() => { t.state.tasks = t.state.tasks.slice(1); })],
    ['프로젝트가 완료됐으면', 'PM', (t) => t.remote(() => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; })],
  ])('%s 옛 행의 편집을 다시 열지 않는다', async (_name, role, change) => {
    const t = await open(role);
    await refuse(t);
    change(t);
    await t.close();
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(query('task-modal')).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v7');
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('프로젝트에서 빠졌으면 목록을 지운다', async () => {
    const t = await open();
    await refuse(t);
    t.remote(() => { t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa'); });
    await t.close();
    expect(get('project-detail-error')).toBeInTheDocument();
    expect(query('wbs-tab')).toBeNull();
    expect(screen.queryByText(/A 작업|서버 이름/)).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

describe('닫은 뒤 조회가 실패하거나 늦을 때', () => {
  it('상세를 일시적으로 읽지 못하면 직접 다시 읽은 뒤 새 버전으로 저장한다', async () => {
    const t = await open();
    await refuse(t);
    const detail = t.holdRead(PROJECT);
    await t.close();
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expect(query('wbs-edit-pa-t1')).toBeNull();
    await t.user.click(within(get('project-detail-error')).getByRole('button', { name: '다시 불러오기' }));
    await settle();
    expect(t.app.path()).toBe('/projects/pa?tab=wbs');
    expect(get('wbs-tab')).toBeInTheDocument();
    await t.click('wbs-edit-pa-t1');
    await saveFresh(t, 6);
  });

  it('목록을 일시적으로 읽지 못하면 직접 새로고침한 뒤 새 버전으로 저장한다', async () => {
    const t = await open();
    await refuse(t);
    const list = t.holdRead(WBS);
    await t.close();
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(within(get('wbs-tab')).getByText(/목록 조회 실패/)).toBeInTheDocument();
    expect(query('task-modal')).toBeNull();
    await t.user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
    await settle();
    await t.click('wbs-edit-pa-t1');
    await saveFresh(t, 6);
  });

  it.each(['다른 프로젝트', '다른 사용자'])('%s로 떠난 뒤의 늦은 거절은 새 화면을 바꾸지 않는다', async (to) => {
    const t = await open();
    await refuse(t);
    const detail = t.holdRead(PROJECT);
    await t.close();
    expect(detail.arrived()).toBe(true);
    if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await detail.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(query('project-detail-error')).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : FRESH.title);
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

describe('새로 읽을 이유가 없을 때', () => {
  it('비교 조회가 실패한 창을 닫으면 전처럼 다시 읽지 않는다', async () => {
    const t = await open();
    await refuse(t);
    const list = t.holdRead(WBS);
    await t.click('task-compare-btn');
    await list.fail(503, 'INTERNAL_ERROR', '비교 실패');
    expect(get('task-compare-failed')).toBeInTheDocument();
    expect(progress()).toHaveValue(60);
    const before = t.reads();
    await t.close();
    expect(t.reads()).toBe(before);
    expect(query('project-detail-error')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('저장하지 않고 취소하면 다시 읽지 않는다', async () => {
    const t = await open();
    await t.click('wbs-edit-pa-t1');
    await t.type('60');
    const before = t.reads();
    await t.close('취소');
    await t.click('wbs-edit-pa-t1');
    expect(shown()).toEqual({ title: 'A 작업1', progress: 25 });
    expect(t.reads()).toBe(before);
    expect(t.ifMatches()).toEqual([]);
  });

  it('일시 실패한 저장을 닫으면 다시 읽지 않는다', async () => {
    const t = await open();
    await t.click('wbs-edit-pa-t1');
    await t.type('60');
    const save = t.backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await t.click('save-task-btn');
    await save.fail(503, 'INTERNAL_ERROR', '저장 실패');
    const before = t.reads();
    await t.close();
    expect(query('task-modal')).toBeNull();
    expect(t.reads()).toBe(before);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('충돌한 창을 열어 둔 동안에는 읽거나 보내지 않고 입력을 지킨다', async () => {
    const t = await open();
    const before = t.reads();
    await refuse(t);
    await t.type('65');
    await t.user.keyboard('{Enter}');
    await settle();
    expect(progress()).toHaveValue(65);
    expect(get('task-title-input')).toHaveValue('A 작업1');
    expect(get('save-task-btn')).toBeDisabled();
    expect(t.reads()).toBe(before);
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});
