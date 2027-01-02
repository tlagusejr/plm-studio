import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 버전 충돌(409) 뒤의 비교 조회가 일시 실패한 작업 창을 닫고 의존선의 연결 삭제를 누른다.
 * 연결 삭제는 확인 창 없이 바로 보내므로, 읽지 못한 목록에서 처음 누른 것은 새로 읽기만 한다.
 * 삭제는 새 목록에 있는 의존선을 이용자가 다시 눌러야만 보낸다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const EDGE = { id: 'e1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' } as const;
const BUTTON = 'wbs-delete-dep-e1';
const SAVED = 'PATCH tasks/pa-t1 "5"';

async function open() {
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = 'PM';
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  dependencies.pa = [{ ...EDGE }];
  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId(BUTTON);
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string = BUTTON) => {
    await user.click(get(id));
    await settle();
  };
  const refresh = async () => {
    await user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
    await settle();
  };
  const sent = () => backend.writes().map((w) => `${w.method} ${w.path.replace('/projects/pa/', '')} ${w.ifMatch}`);
  const readsDuring = async (act: () => Promise<void>) => {
    const from = backend.calls.length;
    await act();
    const reads = backend.calls.slice(from).filter((c) => c.method === 'GET');
    return {
      project: reads.filter((c) => c.path === '/projects/pa').length,
      wbs: reads.filter((c) => c.path === '/projects/pa/wbs').length,
    };
  };
  const edges = () => dependencies.pa.map((edge) => edge.id);
  return { state, dependencies, holdRead, app, user, remote, click, refresh, sent, readsDuring, edges };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** v5로 보낸 저장이 거절되고, 비교 조회가 일시 실패한 창을 닫는다. 닫을 때는 아무것도 읽거나 보내지 않는다. */
async function failedCompare() {
  const t = await open();
  await t.click('wbs-edit-pa-t1');
  await t.user.clear(get('task-progress-input'));
  await t.user.type(get('task-progress-input'), '60');
  t.remote(() => {
    t.state.tasks = t.state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, title: '서버 이름' } : task));
  });
  await t.click('save-task-btn');
  const list = t.holdRead(LIST);
  await t.click('task-compare-btn');
  await list.fail(503, 'INTERNAL_ERROR', '비교 실패');
  expect(get('task-compare-failed')).toHaveTextContent('비교 실패');
  expect(await t.readsDuring(async () => {
    await t.user.keyboard('{Escape}');
    await settle();
  })).toEqual(NONE);
  expect(screen.queryAllByRole('dialog')).toEqual([]);
  expect(t.sent()).toEqual([SAVED]);
  return t;
}

/** 새 목록의 의존선을 다시 눌러야 새 버전으로 한 번 지운다. */
async function removeFresh(t: Opened) {
  expect(t.sent()).toEqual([SAVED]);
  expect(get('dep-row-e1')).toHaveTextContent('서버 이름');
  await t.click();
  expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
  expect(t.edges()).toEqual([]);
  expect(query('dep-row-e1')).toBeNull();
}

describe('비교 조회가 실패한 창을 닫고 연결 삭제를 누를 때', () => {
  it('처음에는 상세와 목록을 한 번씩 읽기만 하고, 다시 눌러야 새 버전으로 지운다', async () => {
    const t = await failedCompare();
    expect({ reads: await t.readsDuring(() => t.click()), sent: t.sent(), edges: t.edges() })
      .toEqual({ reads: ONCE, sent: [SAVED], edges: ['e1'] });
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(get(BUTTON)).toHaveFocus();
    await removeFresh(t);
  });

  it('읽는 동안 거듭 눌러도 더 읽거나 지우지 않는다', async () => {
    const t = await failedCompare();
    const [detail, list] = [t.holdRead(DETAIL), t.holdRead(LIST)];
    const reads = await t.readsDuring(async () => {
      await t.user.dblClick(get(BUTTON));
      await settle();
      expect(t.sent()).toEqual([SAVED]);
      await t.click();
      expect(detail.arrived()).toBe(true);
      await detail.succeed();
      expect(list.arrived()).toBe(true);
      expect(query(BUTTON)).toBeNull();
      await list.succeed();
    });
    expect(reads).toEqual(ONCE);
    await removeFresh(t);
  });

  it('두 번 클릭하는 사이 목록이 새로 와도 두 번째 클릭으로 지우지 않는다', async () => {
    const t = await failedCompare();
    fireEvent.click(get(BUTTON), { detail: 1 });
    await settle();
    fireEvent.click(get(BUTTON), { detail: 2 });
    await settle();
    await removeFresh(t);
  });

  it('누르고 있는 Enter로는 지우지 않고, 떼었다가 다시 눌러야 지운다', async () => {
    const t = await failedCompare();
    // 브라우저는 keydown을 막지 않으면 Enter가 반복될 때마다 버튼을 누른다.
    const enter = async (repeat: boolean) => {
      if (fireEvent.keyDown(get(BUTTON), { key: 'Enter', repeat })) fireEvent.click(get(BUTTON), { detail: 0 });
      await settle();
    };
    await enter(false);
    await enter(true);
    expect(t.sent()).toEqual([SAVED]);
    expect(get('dep-row-e1')).toHaveTextContent('서버 이름');
    await enter(false);
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
  });
});

describe('새로 읽은 결과가 달라졌을 때', () => {
  it('이미 삭제된 의존선은 보내지 않는다', async () => {
    const t = await failedCompare();
    t.remote(() => { t.dependencies.pa = []; });
    await t.click();
    expect(query('dep-row-e1')).toBeNull();
    expect(t.sent()).toEqual([SAVED]);
  });

  it('같은 작업을 잇는 다른 의존선으로 바뀌었으면 대신 지우지 않고, 그 행을 직접 눌러야 지운다', async () => {
    const t = await failedCompare();
    t.remote(() => { t.dependencies.pa = [{ ...EDGE, id: 'e2' }]; });
    await t.click();
    expect(query('dep-row-e1')).toBeNull();
    expect(t.sent()).toEqual([SAVED]);
    await t.click('wbs-delete-dep-e2');
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e2 "7"']);
  });

  it.each<[string, (t: Opened) => void]>([
    ['PM이 아니게 됐으면', (t) => {
      t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
    }],
    ['프로젝트가 완료됐으면', (t) => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; }],
  ])('%s 의존선은 남기고 삭제 버튼만 없앤다', async (_name, change) => {
    const t = await failedCompare();
    t.remote(() => change(t));
    await t.click();
    expect(get('dep-row-e1')).toBeInTheDocument();
    expect(query(BUTTON)).toBeNull();
    expect(t.sent()).toEqual([SAVED]);
  });
});

describe('새로 읽지 못하거나 떠날 때', () => {
  it('상세를 읽지 못하면 직접 다시 읽은 뒤 눌러야 지운다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click();
    expect(detail.arrived()).toBe(true);
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expect(get('project-detail-error')).toHaveTextContent('상세 조회 실패');
    await t.click('project-detail-retry');
    await removeFresh(t);
  });

  it('목록을 읽지 못하면 오류를 알리고, 다시 눌러도 읽기만 한다', async () => {
    const t = await failedCompare();
    const list = t.holdRead(LIST);
    await t.click();
    expect(list.arrived()).toBe(true);
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(within(get('wbs-tab')).getByText(/목록 조회 실패/)).toBeInTheDocument();
    expect(t.sent()).toEqual([SAVED]);
    expect(await t.readsDuring(() => t.click())).toEqual(ONCE);
    await removeFresh(t);
  });

  it.each(['다른 프로젝트', '다른 사용자'])('%s로 바뀐 뒤의 늦은 응답은 아무것도 지우지 않는다', async (to) => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click();
    expect(detail.arrived()).toBe(true);
    if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await detail.succeed();
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : '서버 이름');
    expect(t.sent()).toEqual([SAVED]);
    expect(t.edges()).toEqual(['e1']);
  });
});

describe('먼저 읽을 이유가 없을 때', () => {
  it('충돌이 없었으면 한 번 눌러 바로 지우고, 두 번 클릭해도 한 번만 보낸다', async () => {
    const t = await open();
    await t.user.dblClick(get(BUTTON));
    await settle();
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    expect(t.edges()).toEqual([]);
  });

  it('직접 새로고침했으면 한 번 눌러 바로 지운다', async () => {
    const t = await failedCompare();
    await t.refresh();
    await removeFresh(t);
  });

  it('직접 새로고침한 뒤의 새 변경은 실제 충돌로 알리고 다시 보내지 않는다', async () => {
    const t = await failedCompare();
    await t.refresh();
    t.remote(() => {});
    await t.click();
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
    expect(within(get('wbs-tab')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
    expect(t.edges()).toEqual(['e1']);
  });
});
