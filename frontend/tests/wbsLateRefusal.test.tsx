import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { apiErrorResponse, parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 작업 저장이나 작업 창 안의 삭제를 보내고, 응답이 오기 전에 창을 닫았다. 버전 충돌(409)은 창이 없을 때 도착한다.
 * 세 단계를 나누어 본다: 창 닫기 → 늦은 409 도착 → 이용자가 직접 누른 다음 동작.
 * 늦은 409는 화면의 목록이 옛것임을 알려 주므로, 다음 동작이 옛 버전을 한 번 더 보내 또 거절되어서는 안 된다.
 *
 * 409를 창에서 먼저 본 뒤 닫고 목록 조회가 실패한 경우는 다르다. 남은 목록으로 바로 여는 동작을 그대로 둔다
 * (wbsSnapshotMismatch, wbsCompareClose, wbsFailedCompareEdit).
 */

const get = (id: string) => screen.getByTestId(id);
const dialogs = () => screen.queryAllByRole('dialog');
const pageConflict = () => within(get('wbs-tab')).queryByTestId('stale-version-banner');
/** 지금 화면의 충돌 안내. 페이지나 의존선 창의 안내와 작업 창의 충돌 안내를 함께 찾는다. */
const conflicts = () => screen.queryAllByTestId(/^(stale-version-banner|task-conflict)$/);
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const OLD = 'A 작업3';
const FRESH = '서버 이름';
const STALE = '409 STALE_VERSION';
const UNLINK = 'wbs-delete-dep-e1';

async function open(role: 'PM' | 'MEMBER' = 'PM') {
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = role;
  // 의존선이 없어 지울 수 있는 작업. 모든 늦은 거절의 대상이다.
  state.tasks.push({ ...state.tasks[0], id: 'pa-t3', title: OLD, sortNo: 30, assigneeId: role === 'MEMBER' ? 'u-qa' : null });
  const backend = new FakeBackend(state).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  dependencies.pa = [{ id: 'e1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' }];

  const answers: string[] = [];
  const spy = vi.mocked(globalThis.fetch);
  const serve = spy.getMockImplementation()!;
  let gate: { opened: Promise<void>; forced?: number } | null = null;
  spy.mockImplementation(async (input, init) => {
    const req = parseMockRequest(input, init);
    if (req.method === 'GET') return serve(input, init);
    const held = gate;
    gate = null;
    let answer: Response;
    if (held?.forced) {
      backend.calls.push({ method: req.method, path: req.apiPath, ifMatch: req.ifMatch, user: req.demoUser });
      answer = apiErrorResponse(held.forced, 'TEST_REFUSAL', '늦은 실패');
    } else answer = await serve(input, init);
    answers.push(answer.ok ? 'OK' : `${answer.status} ${(await answer.clone().json()).code}`);
    if (held) await held.opened;
    return answer;
  });
  /** 다음 쓰기 한 건의 응답을 붙잡는다. 서버는 바로 판단한다. forced이면 서버에 적용하지 않고 그 상태로 거절한다. */
  const holdAnswer = (forced?: number) => {
    let release!: () => void;
    gate = { opened: new Promise<void>((resolve) => { release = resolve; }), forced };
    return async () => {
      release();
      await settle();
    };
  };

  renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t3');
  await settle();

  /** 다른 사용자가 작업3의 이름을 바꿨다. 서버처럼 버전을 하나 올린다. */
  const rename = () => {
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t3' ? { ...task, title: FRESH } : task));
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string) => {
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
  return { state, answers, holdRead, holdAnswer, user, rename, click, refresh, sent, readsDuring, edges };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** 작업 창을 닫는 네 가지 방법. 저장이나 삭제를 기다리는 동안에도 모두 쓸 수 있다. */
const CLOSINGS = {
  'Escape': (t: Opened) => t.user.keyboard('{Escape}'),
  'X 버튼': (t: Opened) => t.user.click(within(get('task-modal')).getByRole('button', { name: '모달 닫기' })),
  '바깥 누르기': (t: Opened) => t.user.click(get('task-modal')),
  '취소 버튼': (t: Opened) => t.user.click(within(get('task-modal')).getByRole('button', { name: '취소' })),
};
type Closing = keyof typeof CLOSINGS;

const typeProgress = async (t: Opened, value: string) => {
  await t.user.clear(get('task-progress-input'));
  await t.user.type(get('task-progress-input'), value);
};
const typeTitle = (t: Opened) => t.user.type(get('task-title-input'), '새 작업');

/** 옛 목록(v5)의 작업 창에서 보내는 쓰기. start는 보내기 직전까지, send는 보내는 누름이다. */
const WRITES = {
  '수정 저장': {
    sent: 'PATCH tasks/pa-t3 "5"',
    start: async (t: Opened) => {
      await t.click('wbs-edit-pa-t3');
      await typeProgress(t, '60');
    },
    send: (t: Opened) => t.click('save-task-btn'),
  },
  '새 작업 저장': {
    sent: 'POST tasks "5"',
    start: async (t: Opened) => {
      await t.click('open-add-task-btn');
      await typeTitle(t);
    },
    send: (t: Opened) => t.click('save-task-btn'),
  },
  '창 안의 삭제': {
    sent: 'DELETE tasks/pa-t3 "5"',
    start: async (t: Opened) => {
      await t.click('wbs-edit-pa-t3');
      await t.click('task-modal-delete-btn');
    },
    send: (t: Opened) => t.click('confirm-delete-task-btn'),
  },
};
type Write = keyof typeof WRITES;

/** 1단계: 보낸 뒤 응답을 기다리는 창을 닫는다. 닫기만 하고 읽거나 더 보내거나 알리지 않는다. */
async function closeWhilePending(t: Opened, how: Write, closing: Closing = 'Escape', forced?: number) {
  const { start, send, sent } = WRITES[how];
  await start(t);
  if (!forced) t.rename();
  const release = t.holdAnswer(forced);
  await send(t);
  expect(t.sent()).toEqual([sent]);
  expect(dialogs()).toEqual([get('task-modal')]);
  expect(get('save-task-btn')).toBeDisabled();
  expect(await t.readsDuring(async () => {
    await CLOSINGS[closing](t);
    await settle();
  })).toEqual(NONE);
  expect(dialogs()).toEqual([]);
  expect(conflicts()).toEqual([]);
  return release;
}

/** 2단계: 서버가 버전을 비교해 거절한 409가 창이 없을 때 도착한다. 페이지에만 알리고, 읽거나 보내거나 창을 열지 않는다. */
async function refusedLate(how: Write, { closing, role }: { closing?: Closing; role?: 'PM' | 'MEMBER' } = {}) {
  const t = await open(role);
  const release = await closeWhilePending(t, how, closing);
  expect(await t.readsDuring(release)).toEqual(NONE);
  expect(t.answers).toEqual([STALE]);
  expect(t.sent()).toEqual([WRITES[how].sent]);
  expect(dialogs()).toEqual([]);
  expect(conflicts()).toEqual([pageConflict()]);
  expect(within(pageConflict()!).getByTestId('stale-reload-btn')).toBeInTheDocument();
  return t;
}

interface Action {
  button: string;
  window: string;
  confirm: string;
  write: string;
  fill: (t: Opened) => Promise<void>;
  result: (t: Opened) => unknown;
  expected: unknown;
}
const added = (t: Opened) => t.state.tasks.filter((task) => task.title === '새 작업').map((task) => task.parentId);
const ACTIONS = {
  '수정': {
    button: 'wbs-edit-pa-t3', window: 'task-modal', confirm: 'save-task-btn', write: 'PATCH tasks/pa-t3',
    fill: (t) => typeProgress(t, '70'),
    result: (t) => t.state.tasks.find((task) => task.id === 'pa-t3')?.progress, expected: 70,
  },
  '작업 추가': {
    button: 'open-add-task-btn', window: 'task-modal', confirm: 'save-task-btn', write: 'POST tasks',
    fill: typeTitle, result: added, expected: [null],
  },
  '하위 작업 추가': {
    button: 'wbs-add-child-pa-t3', window: 'task-modal', confirm: 'save-task-btn', write: 'POST tasks',
    fill: typeTitle, result: added, expected: ['pa-t3'],
  },
  '작업 삭제': {
    button: 'wbs-delete-pa-t3', window: 'delete-task-modal', confirm: 'confirm-delete-task-btn', write: 'DELETE tasks/pa-t3',
    fill: async () => {}, result: (t) => t.state.tasks.map((task) => task.id), expected: ['pa-t1', 'pa-t2'],
  },
  '의존선 추가': {
    button: 'open-add-dependency-btn', window: 'dependency-modal', confirm: 'save-dep-btn', write: 'POST dependencies',
    fill: async (t) => {
      await t.user.selectOptions(get('dep-pred-select'), 'pa-t2');
      await t.user.selectOptions(get('dep-succ-select'), 'pa-t3');
    },
    result: (t) => t.edges(), expected: ['e1', 'pa-t2-pa-t3'],
  },
} satisfies Record<string, Action>;
type Name = keyof typeof ACTIONS;
const NAMES = Object.keys(ACTIONS) as Name[];

/** 3단계: 버튼을 한 번 눌러 창을 열고 직접 한 번 확정한다. 판단하지 않고 본 것만 모은다. */
async function act(t: Opened, name: Name) {
  const action: Action = ACTIONS[name];
  const before = t.sent().length;
  const reads = await t.readsDuring(() => t.click(action.button));
  const text = get(action.window).textContent ?? '';
  const names = [OLD, FRESH].filter((title) => text.includes(title));
  await action.fill(t);
  const sentBeforeConfirm = t.sent().slice(before);
  await t.click(action.confirm);
  return {
    reads, names, sentBeforeConfirm,
    sent: t.sent().slice(before), answers: t.answers.slice(before), conflict: conflicts().length > 0, windows: dialogs().length,
  };
}
/** 실패하면 두 번째로 보낸 옛 버전과 그 409가 차이에 그대로 보인다. */
async function expectAccepted(t: Opened, name: Name, reads: typeof NONE, { names = [FRESH], version = 6 } = {}) {
  const action: Action = ACTIONS[name];
  expect(await act(t, name)).toEqual({
    reads, names, sentBeforeConfirm: [],
    sent: [`${action.write} "${version}"`], answers: ['OK'], conflict: false, windows: 0,
  });
  expect(action.result(t)).toEqual(action.expected);
}

describe('응답을 기다리는 작업 창을 닫은 뒤 409가 오면', () => {
  it.each((['수정 저장', '창 안의 삭제'] as const).flatMap((how) => (Object.keys(CLOSINGS) as Closing[]).map((closing) => [how, closing] as const)))(
    '%s → %s: 닫을 수 있고, 늦은 거절은 페이지에만 알리며 읽거나 다시 보내지 않는다',
    async (how, closing) => {
      const t = await refusedLate(how, { closing });
      expect(t.state.tasks.map((task) => [task.id, task.progress])).toEqual([['pa-t1', 0], ['pa-t2', 0], ['pa-t3', 0]]);
    },
  );
});

describe('늦은 409 다음에 누른 동작', () => {
  it.each<[Write, Name]>([
    ...NAMES.map((name): [Write, Name] => ['수정 저장', name]),
    ...NAMES.map((name): [Write, Name] => ['창 안의 삭제', name]),
    ['새 작업 저장', '작업 추가'],
    ['새 작업 저장', '수정'],
  ])('%s의 늦은 거절 → %s: 먼저 한 번 읽고, 한 번 확정하면 새 버전으로 받아들여진다', async (how, name) => {
    await expectAccepted(await refusedLate(how), name, ONCE);
  });

  it('담당자의 수정 저장이 늦게 거절돼도 다음 수정은 먼저 읽는다', async () => {
    await expectAccepted(await refusedLate('수정 저장', { role: 'MEMBER' }), '수정', ONCE);
  });

  it.each(['수정 저장', '창 안의 삭제'] as const)('%s의 늦은 거절 → 연결 삭제: 처음에는 읽기만 하고, 다시 눌러야 지운다', async (how) => {
    const t = await refusedLate(how);
    const reads = await t.readsDuring(() => t.click(UNLINK));
    expect({ reads, sent: t.sent(), answers: t.answers, edges: t.edges() }).toEqual({
      reads: ONCE, sent: [WRITES[how].sent], answers: [STALE], edges: ['e1'],
    });
    await t.click(UNLINK);
    expect(t.sent()).toEqual([WRITES[how].sent, 'DELETE dependencies/e1 "6"']);
    expect(t.edges()).toEqual([]);
  });

  it('늦은 거절 안내를 닫기만 하면 읽지 않고, 다음 동작이 먼저 읽는다', async () => {
    const t = await refusedLate('수정 저장');
    expect(await t.readsDuring(async () => {
      await t.user.click(within(pageConflict()!).getByRole('button', { name: '닫기' }));
      await settle();
    })).toEqual(NONE);
    expect(conflicts()).toEqual([]);
    await expectAccepted(t, '수정', ONCE);
  });
});

describe('화면의 목록이 이미 새것일 때', () => {
  it.each((['수정 저장', '창 안의 삭제'] as const).flatMap((how) => ['새 목록이 온 뒤', '새 목록을 읽는 사이'].map((when) => [how, when] as const)))(
    '%s의 거절이 %s에 와도 다음 동작은 다시 읽지 않고 새 버전으로 보낸다',
    async (how, when) => {
      const t = await open();
      const release = await closeWhilePending(t, how);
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
      expect(t.answers).toEqual([STALE]);
      expect(t.sent()).toEqual([WRITES[how].sent]);
      await expectAccepted(t, '수정', NONE);
    },
  );

  it.each(['수정 저장', '창 안의 삭제'] as const)('%s의 늦은 거절 안내에서 직접 다시 불러왔으면 다음 동작은 바로 연다', async (how) => {
    const t = await refusedLate(how);
    await t.click('stale-reload-btn');
    expect(conflicts()).toEqual([]);
    expect(t.sent()).toEqual([WRITES[how].sent]);
    await expectAccepted(t, '수정', NONE);
  });
});

describe('늦은 409가 올 때 작업 창이 다시 열려 있으면', () => {
  /** 다른 작업의 창은 열 때의 버전으로 저장한다. 그 거절은 그 창의 것이다. */
  const expectOwnDraft = async (t: Opened, first: string) => {
    expect(get('task-title-input')).toHaveValue('A 작업1 고침');
    expect(within(get('task-modal')).queryByTestId('task-conflict')).toBeNull();
    expect(t.sent()).toEqual([first]);
    await t.click('save-task-btn');
    expect(t.sent()).toEqual([first, 'PATCH tasks/pa-t1 "5"']);
    expect(t.answers).toEqual([STALE, STALE]);
    expect(within(get('task-modal')).getByTestId('task-conflict')).toBeInTheDocument();
    expect(get('task-title-input')).toHaveValue('A 작업1 고침');
  };

  it.each(['수정 저장', '창 안의 삭제'] as const)('%s → 다른 작업의 창: 입력과 연 때의 버전을 지키고 읽지 않는다', async (how) => {
    const t = await open();
    const release = await closeWhilePending(t, how);
    await t.click('wbs-edit-pa-t1');
    await t.user.type(get('task-title-input'), ' 고침');
    expect(await t.readsDuring(release)).toEqual(NONE);
    // 창 뒤의 페이지에 알린다. 저장은 창이 가린 사이의 일이므로 어느 작업인지도 적는다.
    expect(conflicts()).toEqual([pageConflict()]);
    if (how === '수정 저장') expect(get('wbs-late-failure')).toHaveTextContent(OLD);
    expect(get('task-title-input')).toHaveFocus();
    await expectOwnDraft(t, WRITES[how].sent);
  });

  const lateNotice = () => screen.queryByTestId('wbs-late-failure');
  /** 작업3의 저장이 늦게 거절됐다는 안내가 창 뒤의 페이지에만 있다. */
  const expectReported = (window: string, name = OLD) => {
    expect(within(get('wbs-tab')).getByTestId('wbs-late-failure')).toHaveTextContent(`"${name}" 작업을 저장하지 못했습니다`);
    expect(within(get(window)).queryByRole('alert')).toBeNull();
  };

  it('새 작업 저장 → 다른 작업의 창: 입력했던 이름으로 알린다', async () => {
    const t = await open();
    const release = await closeWhilePending(t, '새 작업 저장');
    await t.click('wbs-edit-pa-t1');
    expect(await t.readsDuring(release)).toEqual(NONE);
    expectReported('task-modal', '새 작업');
  });

  it('수정 저장 → 의존선 창: 그 창의 선택과 초점을 두고 페이지에 알린다', async () => {
    const t = await open();
    const release = await closeWhilePending(t, '수정 저장');
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    get('dep-succ-select').focus();
    await release();
    expectReported('dependency-modal');
    expect(get('dep-pred-select')).toHaveValue('pa-t1');
    expect(get('dep-succ-select')).toHaveFocus();
    expect(get('save-dep-btn')).toBeEnabled();
  });

  it('수정 저장 → 다른 작업의 삭제 확인 창: 삭제를 확정해도 안내가 남는다', async () => {
    const t = await open();
    t.state.tasks.push({ ...t.state.tasks[0], id: 'pa-t4', title: 'A 작업4', sortNo: 40 });
    await t.refresh();
    const release = await closeWhilePending(t, '수정 저장', 'Escape', 503);
    await t.click('wbs-delete-pa-t4');
    await release();
    expectReported('delete-task-modal');
    await t.click('confirm-delete-task-btn');
    await settle();
    expect(t.answers.at(-1)).toBe('OK');
    expect(lateNotice()).toHaveTextContent(OLD);
  });

  it('그 창을 저장해 목록을 다시 읽어도 안내가 남고, 닫거나 다음 창을 열면 사라진다', async () => {
    const t = await open();
    const release = await closeWhilePending(t, '수정 저장', 'Escape', 503);
    await t.click('wbs-edit-pa-t1');
    await release();
    await t.click('save-task-btn');
    await settle();
    expect(dialogs()).toEqual([]);
    expect(t.answers).toEqual(['503 TEST_REFUSAL', 'OK']);
    expect(lateNotice()).toHaveTextContent(OLD);
    expect(lateNotice()).toHaveTextContent('늦은 실패');
    await t.click('wbs-edit-pa-t1');
    expect(lateNotice()).toBeNull();
  });

  it.each([['최신 데이터 다시 불러오기', 1], ['닫기', 0]] as const)('안내의 %s를 누르면 사라진다', async (name, reads) => {
    const t = await open();
    const release = await closeWhilePending(t, '수정 저장');
    await t.click('wbs-edit-pa-t1');
    await release();
    await CLOSINGS.Escape(t);
    await settle();
    const { project } = await t.readsDuring(async () => {
      await t.user.click(within(lateNotice()!).getByRole('button', { name }));
      await settle();
    });
    expect(project).toBe(reads);
    expect(lateNotice()).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('늦게 성공하면 알리지 않는다', async () => {
    const t = await open();
    await WRITES['수정 저장'].start(t);
    const release = t.holdAnswer();
    await WRITES['수정 저장'].send(t);
    await CLOSINGS.Escape(t);
    await t.click('wbs-edit-pa-t1');
    await release();
    expect(lateNotice()).toBeNull();
    expect(conflicts()).toEqual([]);
  });

  it('창 안의 삭제 → 같은 작업의 창: 입력을 둔 채 그 창에서 충돌을 알린다', async () => {
    const t = await open();
    const release = await closeWhilePending(t, '창 안의 삭제');
    await t.click('wbs-edit-pa-t3');
    await t.user.type(get('task-title-input'), ' 고침');
    expect(await t.readsDuring(release)).toEqual(NONE);
    expect(within(get('task-modal')).getByTestId('task-conflict')).toBeInTheDocument();
    expect(pageConflict()).toBeNull();
    expect(get('task-title-input')).toHaveValue(`${OLD} 고침`);
    expect(get('save-task-btn')).toBeDisabled();
    expect(t.sent()).toEqual(['DELETE tasks/pa-t3 "5"']);
  });
});

describe('다른 창이 열린 사이에 의존선의 추가나 삭제가 거절되면', () => {
  const notice = () => within(get('wbs-tab')).queryByTestId('wbs-late-failure');
  /** 추가는 작업2 → 작업3, 삭제는 작업1 → 작업2이다. 둘 다 보낸 뒤 창이 없는 상태로 끝난다. */
  const CHANGES = {
    '추가': {
      names: '"A 작업2" → "A 작업3" 의존선을 추가하지 못했습니다',
      send: async (t: Opened) => {
        await t.click('open-add-dependency-btn');
        await ACTIONS['의존선 추가'].fill(t);
        await t.click('save-dep-btn');
        await CLOSINGS.Escape(t);
        await settle();
      },
    },
    '삭제': {
      names: '"A 작업1" → "A 작업2" 의존선을 삭제하지 못했습니다',
      send: (t: Opened) => t.click(UNLINK),
    },
  };
  type Change = keyof typeof CHANGES;
  /** 창이 열려 있는 동안에는 페이지 어디에도 없다. */
  const expectHidden = () => {
    expect(notice()).toBeNull();
    expect(conflicts()).toEqual([]);
    expect(screen.queryByText(/늦은 실패/)).toBeNull();
  };
  const KINDS = Object.keys(CHANGES) as Change[];

  async function pending(kind: Change, forced?: number) {
    const t = await open();
    if (!forced) t.rename();
    const release = t.holdAnswer(forced);
    await CHANGES[kind].send(t);
    expect(t.sent()).toHaveLength(1);
    expect(dialogs()).toEqual([]);
    return { t, release };
  }

  it.each(KINDS)('%s → 작업 창: 입력과 초점을 두고, 닫으면 두 작업의 이름으로 페이지에 알린다', async (kind) => {
    const { t, release } = await pending(kind);
    await t.click('wbs-edit-pa-t1');
    await t.user.type(get('task-title-input'), ' 고침');
    expect(await t.readsDuring(release)).toEqual(NONE);
    expect(t.answers).toEqual([STALE]);
    expectHidden();
    expect(get('task-title-input')).toHaveValue('A 작업1 고침');
    expect(get('task-title-input')).toHaveFocus();
    expect(get('save-task-btn')).toBeEnabled();
    await CLOSINGS.Escape(t);
    await settle();
    expect(notice()).toHaveTextContent(CHANGES[kind].names);
    expect(conflicts()).toEqual([pageConflict()]);
  });

  it.each(KINDS)('%s → 의존선 창: 선택과 초점을 두고, 닫으면 페이지에 알린다', async (kind) => {
    const { t, release } = await pending(kind);
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    get('dep-succ-select').focus();
    await release();
    expectHidden();
    expect(within(get('dependency-modal')).queryByRole('alert')).toBeNull();
    expect(get('dep-pred-select')).toHaveValue('pa-t1');
    expect(get('dep-succ-select')).toHaveFocus();
    expect(get('save-dep-btn')).toBeEnabled();
    await CLOSINGS.Escape(t);
    await settle();
    expect(notice()).toHaveTextContent(CHANGES[kind].names);
  });

  it.each(KINDS.flatMap((kind) => (['닫기', '최신 데이터 다시 불러오기', '다음 창'] as const).map((end) => [kind, end] as const)))('%s → 작업 창을 저장해 목록을 다시 읽은 뒤 알리고, %s(으)로 사라진다', async (kind, end) => {
    const { t, release } = await pending(kind);
    await t.click('wbs-edit-pa-t1');
    await release();
    expectHidden();
    // 창은 옛 버전이므로 비교한 뒤 새 버전으로 저장한다. 그동안에도 알리지 않는다.
    await t.click('save-task-btn');
    await t.click('task-compare-btn');
    await t.click('task-conflict-apply');
    expectHidden();
    expect((await t.readsDuring(() => t.click('save-task-btn'))).wbs).toBeGreaterThan(0);
    await settle();
    expect(dialogs()).toEqual([]);
    expect(t.answers).toEqual([STALE, STALE, 'OK']);
    expect(notice()).toHaveTextContent(CHANGES[kind].names);
    await t.refresh();
    expect(notice()).toHaveTextContent(CHANGES[kind].names);

    if (end === '다음 창') {
      await t.click('wbs-edit-pa-t1');
      await CLOSINGS.Escape(t);
      await settle();
    } else {
      await t.user.click(within(notice()!).getByRole('button', { name: end }));
      await settle();
      expect(document.activeElement).not.toBe(document.body);
    }
    expect(notice()).toBeNull();
  });

  it('추가 → 작업의 삭제 확인 창: 삭제를 확정한 뒤 알린다', async () => {
    const { t, release } = await pending('추가', 503);
    await t.click('wbs-delete-pa-t3');
    await release();
    expectHidden();
    await t.click('confirm-delete-task-btn');
    await settle();
    expect(t.answers.at(-1)).toBe('OK');
    expect(notice()).toHaveTextContent(CHANGES['추가'].names);
  });

  it.each(KINDS)('%s → 열린 창이 없으면 전처럼 페이지의 오류로만 알린다', async (kind) => {
    const { release } = await pending(kind);
    await release();
    expect(notice()).toBeNull();
    expect(conflicts()).toEqual([pageConflict()]);
  });

  it('의존선을 삭제한 다음의 작업 삭제가 거절되면 의존선 삭제의 실패로 알리지 않는다', async () => {
    const t = await open();
    await t.click(UNLINK);
    expect(t.edges()).toEqual([]);
    const release = t.holdAnswer(503);
    await t.click('wbs-delete-pa-t3');
    await t.click('confirm-delete-task-btn');
    await t.click('wbs-edit-pa-t1');
    await release();
    await CLOSINGS.Escape(t);
    await settle();
    expect(t.answers).toEqual(['OK', '503 TEST_REFUSAL']);
    expect(notice()).toBeNull();
    expect(screen.queryByText(/의존선을 삭제하지 못했습니다/)).toBeNull();
    expect(within(get('wbs-tab')).getByText('늦은 실패')).toBeInTheDocument();
  });

  it('추가한 창이 그대로 열려 있으면 그 창에서 알린다', async () => {
    const t = await open();
    await t.click('open-add-dependency-btn');
    await ACTIONS['의존선 추가'].fill(t);
    t.rename();
    await t.click('save-dep-btn');
    expect(within(get('dependency-modal')).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(notice()).toBeNull();
  });
});

describe('바꾸지 않는 동작', () => {
  it.each(['수정 저장', '창 안의 삭제'] as const)('%s의 409를 창에서 본 뒤 닫고 목록만 읽지 못했으면, 남은 목록으로 바로 열고 옛 버전을 보낸다', async (how) => {
    const t = await open();
    await WRITES[how].start(t);
    t.rename();
    await WRITES[how].send(t);
    expect(within(get('task-modal')).getByTestId('task-conflict')).toBeInTheDocument();
    const list = t.holdRead(LIST);
    await CLOSINGS.Escape(t);
    await settle();
    expect(dialogs()).toEqual([]);
    expect(list.arrived()).toBe(true);
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(t.sent()).toEqual([WRITES[how].sent]);
    expect(await act(t, '수정')).toEqual({
      reads: NONE, names: [OLD], sentBeforeConfirm: [],
      sent: ['PATCH tasks/pa-t3 "5"'], answers: [STALE], conflict: true, windows: 1,
    });
  });

  it.each((['수정 저장', '창 안의 삭제'] as const).flatMap((how) => [503, 403, 404].map((status) => [how, status] as const)))(
    '%s의 늦은 %s은 페이지에 알리고, 다음 동작은 전처럼 바로 연다',
    async (how, status) => {
      const t = await open();
      const release = await closeWhilePending(t, how, 'Escape', status);
      expect(await t.readsDuring(release)).toEqual(NONE);
      expect(within(get('wbs-tab')).getByText(/늦은 실패/)).toBeInTheDocument();
      expect(conflicts()).toEqual([]);
      expect(t.answers).toEqual([`${status} TEST_REFUSAL`]);
      await expectAccepted(t, '수정', NONE, { names: [OLD], version: 5 });
    },
  );

  it.each(['수정 저장', '창 안의 삭제'] as const)('%s이 늦게 성공하면 충돌을 알리지 않고, 다음 동작은 바로 열어 새 버전으로 보낸다', async (how) => {
    const t = await open();
    await WRITES[how].start(t);
    const release = t.holdAnswer();
    await WRITES[how].send(t);
    await CLOSINGS.Escape(t);
    await settle();
    await release();
    await settle();
    expect(dialogs()).toEqual([]);
    expect(conflicts()).toEqual([]);
    expect(t.sent()).toEqual([WRITES[how].sent]);
    await expectAccepted(t, '작업 추가', NONE, { names: how === '수정 저장' ? [OLD] : [] });
  });
});
