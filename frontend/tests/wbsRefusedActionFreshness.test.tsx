import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 의존선 추가나 목록에서 누른 삭제가 버전 충돌(409)로 거절되면, 화면의 목록이 옛것임을 이미 안다.
 * 거절되거나 창을 닫을 때는 읽지 않는다. 다음에 누른 동작이 상세와 목록을 먼저 읽고, 쓰기는 새 값을 보고 다시 확정해야 보낸다.
 * 작업 창을 닫고 읽은 목록 조회만 실패한 경우는 바꾸지 않는다(wbsCompareClose, wbsFailedCompareEdit, wbsSnapshotMismatch).
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const dialogs = () => screen.queryAllByRole('dialog');
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const OLD = 'A 작업3';
const FRESH = '서버 이름';
const EDGE = { id: 'e1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' } as const;
const UNLINK = 'wbs-delete-dep-e1';

async function open() {
  const state = makeProjectState('pa', 'A', 5);
  const other = makeProjectState('pb', 'B', 3);
  state.members[1].role = 'PM';
  other.members[1].role = 'PM';
  // 의존선이 없어 지울 수 있는 작업. 수정·삭제·하위 작업 추가의 대상이다.
  state.tasks.push({ ...state.tasks[0], id: 'pa-t3', title: OLD, sortNo: 30 });
  const backend = new FakeBackend(state, other).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  dependencies.pa = [{ ...EDGE }];

  // 서버는 바로 판단했지만 응답이 늦게 오는 쓰기 한 건.
  const spy = vi.mocked(globalThis.fetch);
  const serve = spy.getMockImplementation()!;
  let gate: Promise<void> | null = null;
  spy.mockImplementation(async (input, init) => {
    const answer = await serve(input, init);
    if (!gate || parseMockRequest(input, init).method === 'GET') return answer;
    const opened = gate;
    gate = null;
    await opened;
    return answer;
  });
  const holdAnswer = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    return async () => {
      release();
      await settle();
    };
  };

  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId(UNLINK);
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const rename = () => remote(() => {
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t3' ? { ...task, title: FRESH } : task));
  });
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const close = async () => {
    await user.keyboard('{Escape}');
    await settle();
    expect(dialogs()).toEqual([]);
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
      project: reads.filter((c) => /^\/projects\/p[ab]$/.test(c.path)).length,
      wbs: reads.filter((c) => /^\/projects\/p[ab]\/wbs$/.test(c.path)).length,
    };
  };
  const edges = () => dependencies.pa.map((edge) => edge.id);
  return { state, dependencies, holdRead, holdAnswer, app, user, remote, rename, click, close, refresh, sent, readsDuring, edges };
}
type Opened = Awaited<ReturnType<typeof open>>;

const pickDependency = async (t: Opened) => {
  await t.user.selectOptions(get('dep-pred-select'), 'pa-t2');
  await t.user.selectOptions(get('dep-succ-select'), 'pa-t3');
};

/** 옛 목록(v5)에서 보내 거절되는 쓰기. start는 보내기 직전까지, send는 보내는 누름이다. */
const REFUSALS = {
  '의존선 추가': {
    write: 'POST dependencies "5"',
    start: async (t: Opened) => {
      await t.click('open-add-dependency-btn');
      await pickDependency(t);
    },
    send: (t: Opened) => t.click('save-dep-btn'),
  },
  '작업 삭제': {
    write: 'DELETE tasks/pa-t3 "5"',
    start: (t: Opened) => t.click('wbs-delete-pa-t3'),
    send: (t: Opened) => t.click('confirm-delete-task-btn'),
  },
  '연결 삭제': {
    write: 'DELETE dependencies/e1 "5"',
    start: async () => {},
    send: (t: Opened) => t.click(UNLINK),
  },
};
type Refusal = keyof typeof REFUSALS;
const REFUSED = Object.keys(REFUSALS) as Refusal[];

const pageConflict = () => within(get('wbs-tab')).queryByTestId('stale-version-banner');

/** 실제 버전 비교로 거절된다. 거절과 닫기는 아무것도 읽지 않고, 화면에 충돌과 직접 다시 읽는 버튼을 남긴다. */
async function refuse(t: Opened, how: Refusal) {
  const { start, send, write } = REFUSALS[how];
  await start(t);
  t.rename();
  expect(await t.readsDuring(async () => {
    await send(t);
    if (how === '의존선 추가') {
      expect(within(get('dependency-modal')).getByTestId('stale-version-banner')).toBeInTheDocument();
      expect(get('save-dep-btn')).toBeDisabled();
      await t.close();
    }
  })).toEqual(NONE);
  expect(dialogs()).toEqual([]);
  expect(pageConflict()).toBeInTheDocument();
  expect(t.sent()).toEqual([write]);
}
async function refused(how: Refusal) {
  const t = await open();
  await refuse(t, how);
  return t;
}

interface Action {
  button: string;
  window: string;
  confirm: string;
  fill: (t: Opened) => Promise<void>;
  write: string;
  result: (t: Opened) => unknown;
  expected: unknown;
}
const typeTitle = (t: Opened) => t.user.type(get('task-title-input'), '새 작업');
const added = (t: Opened) => t.state.tasks.filter((task) => task.title === '새 작업').map((task) => task.parentId);
const ACTIONS = {
  '수정': {
    button: 'wbs-edit-pa-t3', window: 'task-modal', confirm: 'save-task-btn', write: 'PATCH tasks/pa-t3',
    fill: async (t) => {
      await t.user.clear(get('task-progress-input'));
      await t.user.type(get('task-progress-input'), '70');
    },
    result: (t) => t.state.tasks.find((task) => task.id === 'pa-t3')?.progress, expected: 70,
  },
  '작업 추가': {
    button: 'open-add-task-btn', window: 'task-modal', confirm: 'save-task-btn', write: 'POST tasks',
    fill: typeTitle, result: added, expected: [null],
  },
  '하위 작업 추가': {
    button: 'wbs-add-child-pa-t3', window: 'task-modal', confirm: 'save-task-btn', write: 'POST tasks',
    fill: async (t) => {
      expect(get('task-parent-select')).toHaveValue('pa-t3');
      await typeTitle(t);
    },
    result: added, expected: ['pa-t3'],
  },
  '작업 삭제': {
    button: 'wbs-delete-pa-t3', window: 'delete-task-modal', confirm: 'confirm-delete-task-btn', write: 'DELETE tasks/pa-t3',
    fill: async () => {}, result: (t) => t.state.tasks.map((task) => task.id), expected: ['pa-t1', 'pa-t2'],
  },
  '의존선 추가': {
    button: 'open-add-dependency-btn', window: 'dependency-modal', confirm: 'save-dep-btn', write: 'POST dependencies',
    fill: pickDependency,
    result: (t) => t.edges(), expected: ['e1', 'pa-t2-pa-t3'],
  },
} satisfies Record<string, Action>;
type Name = keyof typeof ACTIONS;
const NAMES = Object.keys(ACTIONS) as Name[];
const actionOf = (name: Name): Action => ACTIONS[name];

/** 한 번 눌러 창을 열고 직접 확정한다. 실패하면 읽은 횟수와 보인 이름, 보낸 버전이 함께 보이게 모아서 비교한다. */
async function expectComplete(t: Opened, name: Name, reads: typeof NONE) {
  const action = actionOf(name);
  const before = t.sent();
  const actual = await t.readsDuring(() => t.click(action.button));
  const text = get(action.window).textContent ?? '';
  const names = [OLD, FRESH].filter((title) => text.includes(title));
  await action.fill(t);
  const beforeConfirm = t.sent();
  await t.click(action.confirm);
  expect({ reads: actual, names, beforeConfirm, sent: t.sent(), result: action.result(t) }).toEqual({
    reads, names: [FRESH], beforeConfirm: before, sent: [...before, `${action.write} "6"`], result: action.expected,
  });
  expect(dialogs()).toEqual([]);
}

/** 연결 삭제는 확인 창이 없으므로 첫 누름은 읽기만 한다. */
async function expectUnlinkReadsOnly(t: Opened) {
  const before = t.sent();
  const reads = await t.readsDuring(() => t.click(UNLINK));
  expect({ reads, sent: t.sent(), edges: t.edges() }).toEqual({ reads: ONCE, sent: before, edges: ['e1'] });
}
async function expectUnlinks(t: Opened) {
  const before = t.sent();
  const reads = await t.readsDuring(async () => {
    await t.user.click(get(UNLINK));
  });
  await settle();
  expect(reads.project).toBeLessThanOrEqual(1);
  expect(t.sent()).toEqual([...before, 'DELETE dependencies/e1 "6"']);
  expect(t.edges()).not.toContain('e1');
}

describe('거절된 뒤 다음 동작을 누를 때', () => {
  it.each(REFUSED.flatMap((how) => NAMES.map((name) => [how, name] as const)))(
    '%s 거절 → %s: 상세와 목록을 한 번씩 읽고, 새 값을 보고 확정해야 새 버전으로 한 번 보낸다',
    async (how, name) => {
      const t = await refused(how);
      await expectComplete(t, name, ONCE);
    },
  );

  it.each(REFUSED)('%s 거절 → 연결 삭제: 처음에는 읽기만 하고, 다시 눌러야 새 버전으로 지운다', async (how) => {
    const t = await refused(how);
    await expectUnlinkReadsOnly(t);
    expect(get('wbs-dependency-read-notice')).toHaveTextContent('삭제하지 않았습니다');
    expect(pageConflict()).toBeNull();
    await expectUnlinks(t);
  });

  it('거절 안내를 닫기만 하면 읽지 않고, 다음 동작이 먼저 읽는다', async () => {
    const t = await refused('작업 삭제');
    expect(await t.readsDuring(async () => {
      await t.user.click(within(pageConflict()!).getByRole('button', { name: '닫기' }));
      await settle();
    })).toEqual(NONE);
    expect(pageConflict()).toBeNull();
    await expectComplete(t, '작업 추가', ONCE);
  });

  it('의존선 창의 다시 확인이 일시 실패한 채 닫아도 읽지 않고, 다음 동작이 먼저 읽는다', async () => {
    const t = await open();
    await REFUSALS['의존선 추가'].start(t);
    t.rename();
    await t.click('save-dep-btn');
    const list = t.holdRead(LIST);
    await t.user.click(within(get('dependency-modal')).getByTestId('stale-reload-btn'));
    await settle();
    await list.fail(503, 'INTERNAL_ERROR', '확인 실패');
    expect(within(get('dependency-modal')).getByText(/확인 실패/)).toBeInTheDocument();
    expect(await t.readsDuring(t.close)).toEqual(NONE);
    await expectComplete(t, '수정', ONCE);
  });

  it('앞서 작업 창을 닫고 목록을 읽지 못한 뒤 의존선 추가까지 거절됐으면, 상세가 그대로여도 목록을 새로 읽는다', async () => {
    const t = await staleAfterTaskClose();
    await t.click('open-add-dependency-btn');
    await pickDependency(t);
    await t.click('save-dep-btn');
    expect(t.sent()).toEqual(['PATCH tasks/pa-t3 "5"', 'POST dependencies "5"']);
    expect(await t.readsDuring(t.close)).toEqual(NONE);
    await expectComplete(t, '작업 추가', ONCE);
  });
});

describe('연결 삭제를 거듭 누를 때', () => {
  it('두 번 클릭하는 사이 거절돼도 두 번째 클릭으로 다시 보내지 않는다', async () => {
    const t = await open();
    t.rename();
    for (const detail of [1, 2, 3]) {
      fireEvent.click(get(UNLINK), { detail });
      await settle();
    }
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    await expectUnlinks(t);
  });

  it('누르고 있는 Enter로 다시 보내지 않고, 떼었다가 다시 눌러야 지운다', async () => {
    const t = await open();
    t.rename();
    // 브라우저는 keydown을 막지 않으면 Enter가 반복될 때마다 버튼을 누른다.
    for (const repeat of [false, true, true, true]) {
      if (fireEvent.keyDown(get(UNLINK), { key: 'Enter', repeat })) fireEvent.click(get(UNLINK), { detail: 0 });
      await settle();
    }
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    await expectUnlinks(t);
  });
});

describe('새로 읽은 결과가 동작을 허용하지 않을 때', () => {
  const noLongerPm = (t: Opened) => t.remote(() => {
    t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
  });
  const closed = (t: Opened) => t.remote(() => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; });
  const gone = (t: Opened) => t.remote(() => { t.state.tasks = t.state.tasks.filter((task) => task.id !== 'pa-t3'); });

  it.each<[Refusal, Name, string, (t: Opened) => void]>([
    ['의존선 추가', '작업 추가', 'PM이 아니게 됐으면', noLongerPm],
    ['의존선 추가', '작업 삭제', '작업이 이미 삭제됐으면', gone],
    ['작업 삭제', '수정', 'PM이 아니게 됐으면', noLongerPm],
    ['작업 삭제', '하위 작업 추가', '상위 작업이 삭제됐으면', gone],
    ['연결 삭제', '의존선 추가', '프로젝트가 완료됐으면', closed],
  ])('%s 거절 → %s: %s 창을 열지 않고 버튼도 없앤다', async (how, name, _reason, change) => {
    const t = await refused(how);
    change(t);
    await t.click(actionOf(name).button);
    expect(dialogs()).toEqual([]);
    expect(query(actionOf(name).button)).toBeNull();
    expect(get('project-header-version')).toHaveTextContent('v7');
    expect(t.sent()).toEqual([REFUSALS[how].write]);
  });

  it('연결 삭제: 같은 작업을 잇는 다른 의존선으로 바뀌었으면 대신 지우지 않는다', async () => {
    const t = await refused('연결 삭제');
    t.remote(() => { t.dependencies.pa = [{ ...EDGE, id: 'e2' }]; });
    await t.click(UNLINK);
    expect(query(UNLINK)).toBeNull();
    expect(get('wbs-dependency-read-notice')).toHaveTextContent('이미 목록에 없습니다');
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    await t.click('wbs-delete-dep-e2');
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"', 'DELETE dependencies/e2 "7"']);
  });

  it('연결 삭제: PM이 아니게 됐으면 의존선은 남기고 버튼만 없앤다', async () => {
    const t = await refused('작업 삭제');
    noLongerPm(t);
    await t.click(UNLINK);
    expect(get('dep-row-e1')).toBeInTheDocument();
    expect(query(UNLINK)).toBeNull();
    expect(t.sent()).toEqual(['DELETE tasks/pa-t3 "5"']);
  });

  it('프로젝트에서 빠졌으면 창을 열지 않고 목록을 지운다', async () => {
    const t = await refused('의존선 추가');
    t.remote(() => { t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa'); });
    await t.click('open-add-task-btn');
    expect(get('project-detail-error')).toBeInTheDocument();
    for (const id of ['task-modal', 'wbs-tab', 'project-detail-retry']) expect(query(id)).toBeNull();
    expect(t.sent()).toEqual(['POST dependencies "5"']);
  });
});

describe('먼저 읽은 조회가 실패하거나 늦을 때', () => {
  it('상세를 읽지 못하면 옛 목록으로 열지 않고, 직접 다시 읽은 뒤에 연다', async () => {
    const t = await refused('의존선 추가');
    const detail = t.holdRead(DETAIL);
    await t.click('wbs-delete-pa-t3');
    expect(detail.arrived()).toBe(true);
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expect(get('project-detail-error')).toHaveTextContent('상세 조회 실패');
    expect(dialogs()).toEqual([]);
    await t.click('project-detail-retry');
    expect(dialogs()).toEqual([]);
    await expectComplete(t, '작업 삭제', NONE);
  });

  it('목록을 읽지 못하면 옛 목록으로 열지 않고, 다시 누르면 다시 읽는다', async () => {
    const t = await refused('연결 삭제');
    const list = t.holdRead(LIST);
    await t.click('wbs-edit-pa-t3');
    expect(list.arrived()).toBe(true);
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(dialogs()).toEqual([]);
    expect(within(get('wbs-tab')).getByText(/목록 조회 실패/)).toBeInTheDocument();
    await expectComplete(t, '수정', ONCE);
  });

  it.each([['상세', DETAIL], ['목록', LIST]] as const)('연결 삭제: %s 조회가 실패하면 지우지 않고 오류만 알린다', async (name, path) => {
    const t = await refused('연결 삭제');
    const read = t.holdRead(path);
    await t.click(UNLINK);
    expect(read.arrived()).toBe(true);
    await read.fail(503, 'INTERNAL_ERROR', '조회 실패');
    expect(screen.getByText(/조회 실패/)).toBeInTheDocument();
    expect(query('wbs-dependency-read-notice')).toBeNull();
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    if (name === '상세') await t.click('project-detail-retry');
    else await expectUnlinkReadsOnly(t);
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    await expectUnlinks(t);
  });

  it('기다리는 창을 닫으면 늦은 응답이 창을 열거나 보내지 않는다', async () => {
    const t = await refused('의존선 추가');
    const detail = t.holdRead(DETAIL);
    await t.click('open-add-task-btn');
    expect(detail.arrived()).toBe(true);
    await t.close();
    await detail.succeed();
    expect(dialogs()).toEqual([]);
    expect(t.sent()).toEqual(['POST dependencies "5"']);
  });

  it.each([['다른 프로젝트', 'wbs-delete-pa-t3'], ['다른 사용자', UNLINK]])(
    '읽는 사이 %s로 바꾸면 늦은 응답이 창을 열거나 지우지 않는다', async (to, button) => {
      const t = await refused('작업 삭제');
      const detail = t.holdRead(DETAIL);
      await t.click(button);
      expect(detail.arrived()).toBe(true);
      if (dialogs().length) await t.close();
      if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
      else await t.user.selectOptions(get('demo-user-select'), 'pm');
      await settle();
      await detail.succeed();
      expect(dialogs()).toEqual([]);
      expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : FRESH);
      expect(t.sent()).toEqual(['DELETE tasks/pa-t3 "5"']);
      expect(t.edges()).toEqual(['e1']);
    },
  );
});

/** 작업 창을 닫고 읽은 상세는 새 버전이지만 목록은 읽지 못했다. 남은 v5 목록으로 바로 시작하는 것까지는 정해진 동작이다. */
async function staleAfterTaskClose() {
  const t = await open();
  await t.click('wbs-edit-pa-t3');
  t.rename();
  await t.click('save-task-btn');
  const list = t.holdRead(LIST);
  await t.close();
  await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
  expect(t.sent()).toEqual(['PATCH tasks/pa-t3 "5"']);
  return t;
}

describe('먼저 읽지 않는 때', () => {
  it.each<[Refusal, Name]>([['의존선 추가', '수정'], ['작업 삭제', '작업 추가']])(
    '%s 거절 안내에서 직접 다시 불러왔으면 %s 창을 바로 연다', async (how, name) => {
      const t = await refused(how);
      await t.user.click(within(get('wbs-tab')).getByTestId('stale-reload-btn'));
      await settle();
      expect(pageConflict()).toBeNull();
      expect(t.sent()).toEqual([REFUSALS[how].write]);
      await expectComplete(t, name, NONE);
    },
  );

  it('직접 다시 불러왔으면 연결 삭제는 한 번 눌러 지운다', async () => {
    const t = await refused('연결 삭제');
    await t.user.click(within(get('wbs-tab')).getByTestId('stale-reload-btn'));
    await settle();
    await expectUnlinks(t);
  });

  it('도구 모음에서 새로고침했으면 바로 연다', async () => {
    const t = await refused('작업 삭제');
    await t.refresh();
    await expectComplete(t, '의존선 추가', NONE);
  });

  it.each(REFUSED.flatMap((how) => ['새 목록이 온 뒤', '새 목록을 읽는 사이'].map((when) => [how, when] as const)))(
    '%s: 옛 버전의 거절이 %s에 늦게 와도 새 목록은 다시 읽지 않는다', async (how, when) => {
      const t = await open();
      const { start, send, write } = REFUSALS[how];
      await start(t);
      t.rename();
      const release = t.holdAnswer();
      await send(t);
      expect(t.sent()).toEqual([write]);
      if (dialogs().length) await t.close();
      if (when === '새 목록이 온 뒤') {
        await t.refresh();
        await release();
      } else {
        const list = t.holdRead(LIST);
        await t.refresh();
        expect(list.arrived()).toBe(true);
        await release();
        await list.succeed();
      }
      expect(pageConflict()).toBeInTheDocument();
      expect(t.sent()).toEqual([write]);
      if (how === '연결 삭제') await expectUnlinks(t);
      else await expectComplete(t, how === '작업 삭제' ? '작업 삭제' : '수정', NONE);
    },
  );

  it('의존선 창에서 최신 목록으로 맞춰 추가했으면 다음 동작은 바로 연다', async () => {
    const t = await open();
    await REFUSALS['의존선 추가'].start(t);
    t.rename();
    await t.click('save-dep-btn');
    await t.user.click(within(get('dependency-modal')).getByTestId('stale-reload-btn'));
    await settle();
    expect(t.sent()).toEqual(['POST dependencies "5"']);
    await t.click('save-dep-btn');
    expect(t.sent()).toEqual(['POST dependencies "5"', 'POST dependencies "6"']);
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t3'))).toEqual(NONE);
    expect(get('task-title-input')).toHaveValue(FRESH);
  });

  it('버전 충돌이 아닌 삭제 거절은 전처럼 다음 창을 바로 연다', async () => {
    const t = await open();
    await t.click('wbs-delete-pa-t1');
    await t.click('confirm-delete-task-btn');
    expect(within(get('wbs-tab')).getByRole('alert')).toHaveTextContent('REFERENCE_IN_USE');
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t3'))).toEqual(NONE);
    expect(get('task-title-input')).toHaveValue(OLD);
    expect(t.sent()).toEqual(['DELETE tasks/pa-t1 "5"']);
  });

  it('작업 창을 닫고 목록만 읽지 못한 경우는 전처럼 남은 목록으로 바로 연다', async () => {
    const t = await staleAfterTaskClose();
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t3'))).toEqual(NONE);
    expect(get('task-title-input')).toHaveValue(OLD);
    await t.close();
    expect(await t.readsDuring(() => t.click('open-add-dependency-btn'))).toEqual(NONE);
    expect(get('dependency-modal')).toHaveTextContent(OLD);
    expect(t.sent()).toEqual(['PATCH tasks/pa-t3 "5"']);
  });

  it.each(['거절된 뒤', '거절이 오기 전'])('%s 다른 프로젝트로 옮기면 그곳의 동작은 바로 열고, 돌아오면 새 목록으로 바로 연다', async (when) => {
    const t = await open();
    let release = async () => {};
    if (when === '거절된 뒤') await refuse(t, '연결 삭제');
    else {
      t.rename();
      release = t.holdAnswer();
      await t.click(UNLINK);
    }
    await t.app.go('/projects/pb?tab=wbs');
    await settle();
    await release();
    expect(pageConflict()).toBeNull();
    expect(await t.readsDuring(() => t.click('open-add-task-btn'))).toEqual(NONE);
    expect(get('task-modal')).toHaveTextContent('B 작업1');
    await t.close();
    await t.app.go('/projects/pa?tab=wbs');
    await settle();
    expect(t.sent()).toEqual(['DELETE dependencies/e1 "5"']);
    await expectComplete(t, '수정', NONE);
  });
});
