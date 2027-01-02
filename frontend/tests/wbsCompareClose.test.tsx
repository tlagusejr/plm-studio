import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ProjectRole } from '../src/api/types';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 버전 충돌(409) 뒤 비교를 시작한 작업 창을 닫고 다시 시작한다. 비교하지 않고 닫는 경우는 wbsStaleClose.test.tsx가 확인한다.
 * 서버는 다시 저장할 때까지 v6 그대로다. 그래도 v5를 다시 보내면 새 변경이 아니라 화면에 남은 옛 목록 때문이다.
 * 비교 조회가 실패한 창은 다시 읽지 않는 것이 정해진 동작이므로 여기서 다루지 않는다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const PROJECT = '/projects/pa';
const WBS = '/projects/pa/wbs';
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const FRESH = { title: '서버 이름', progress: 40 };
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
  const remote = (patch: object) => {
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, ...patch } : task));
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const type = async (id: string, value: string) => {
    await user.clear(get(id));
    await user.type(get(id), value);
  };
  const close = async (how: string = 'Escape') => {
    if (how === 'Escape') await user.keyboard('{Escape}');
    else await user.click(within(get('task-modal')).getByRole('button', { name: how }));
    await settle();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
  };
  const sent = () => backend.writes().map((w) => `${w.method} ${w.ifMatch}`);
  /** from번째 요청부터 이 프로젝트의 상세와 목록을 읽은 횟수. 다른 프로젝트나 사용자로는 읽지 않아야 한다. */
  const readsFrom = (from: number) => {
    const reads = backend.calls.slice(from).filter((c) => c.method === 'GET');
    expect(reads.filter((c) => c.user !== 'qa' || /^\/projects\/(?!pa(\/|$))/.test(c.path))).toEqual([]);
    return { project: reads.filter((c) => c.path === PROJECT).length, wbs: reads.filter((c) => c.path === WBS).length };
  };
  return { state, backend, holdRead, app, user, remote, click, type, close, sent, readsFrom };
}
type Opened = Awaited<ReturnType<typeof open>>;
type Action = '수정' | '생성' | '삭제';
const METHOD = { 수정: 'PATCH', 생성: 'POST', 삭제: 'DELETE' } as const;

/** v5로 연 창에서 보낸 쓰기를, 그사이 v6이 된 서버가 실제 버전 비교로 거절한다. */
async function refuse(t: Opened, action: Action = '수정') {
  if (action === '생성') {
    await t.click('open-add-task-btn');
    await t.type('task-title-input', '새 작업');
  } else {
    await t.click('wbs-edit-pa-t1');
    if (action === '수정') await t.type('task-progress-input', '60');
  }
  t.remote(FRESH);
  if (action === '삭제') {
    await t.click('task-modal-delete-btn');
    await t.click('confirm-delete-task-btn');
  } else await t.click('save-task-btn');
  expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
  expect(t.sent()).toEqual([`${METHOD[action]} "5"`]);
}

/** 비교를 눌러 상세는 읽었고 목록은 기다리는 상태. */
async function compareSlowly(t: Opened) {
  const list = t.holdRead(LIST);
  await t.click('task-compare-btn');
  expect(list.arrived()).toBe(true);
  expect(get('task-compare-btn')).toHaveAttribute('aria-disabled', 'true');
  return list;
}

async function compare(t: Opened) {
  await t.click('task-compare-btn');
  expect(get('task-conflict-review')).toHaveTextContent('v6');
}

/** 같은 작업을 다시 열어 직접 저장한다. 실패하면 다시 연 값과 보낸 버전이 함께 보이도록 모아서 돌려준다. */
async function editAgain(t: Opened) {
  expect(t.state.project.projectVersion).toBe(6);
  await t.click('wbs-edit-pa-t1');
  const reopened = shown();
  await t.type('task-progress-input', '70');
  await t.click('save-task-btn');
  return { reopened, sent: t.sent(), saved: t.state.tasks[0].progress };
}

/** 닫은 뒤의 상세 조회가 일시 실패하면, 같은 주소의 오류 화면에서 직접 다시 읽는다. */
async function closeAndRetry(t: Opened) {
  const detail = t.holdRead(DETAIL);
  await t.close();
  await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
  expect(get('project-detail-error')).toHaveTextContent('상세 조회 실패');
  expect(query('wbs-edit-pa-t1')).toBeNull();
  const before = t.sent();
  await t.click('project-detail-retry');
  expect(t.app.path()).toBe('/projects/pa?tab=wbs');
  expect(t.sent()).toEqual(before);
}

describe('비교 결과를 기다리다 닫을 때', () => {
  it('이어서 읽은 상세가 일시 실패하면 직접 다시 읽은 뒤 새 버전으로 편집한다', async () => {
    const t = await open();
    await refuse(t);
    const late = await compareSlowly(t);
    await closeAndRetry(t);
    await late.succeed();
    expect(await editAgain(t)).toEqual({ reopened: FRESH, sent: ['PATCH "5"', 'PATCH "6"'], saved: 70 });
  });

  it.each(['다른 작업', '다른 프로젝트', '다른 사용자'])('%s로 떠난 뒤 늦게 거절된 비교는 새 화면을 바꾸지 않는다', async (to) => {
    const t = await open();
    await refuse(t);
    const late = await compareSlowly(t);
    await t.close();
    if (to === '다른 작업') await t.click('wbs-edit-pa-t2');
    else if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await late.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(query('project-detail-error')).toBeNull();
    expect(screen.queryByText(/늦은 거절/)).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : 'A 작업2');
    if (to === '다른 작업') {
      expect(shown()).toEqual({ title: 'A 작업2', progress: 0 });
      expect(get('save-task-btn')).toBeEnabled();
    } else expect(query('task-modal')).toBeNull();
    expect(t.sent()).toEqual(['PATCH "5"']);
  });

  it.each([['PM', '취소'], ['PM', 'Escape'], ['MEMBER', '모달 닫기']] as const)(
    '%s가 %s로 닫으면 한 번 새로 읽고, 늦은 비교 응답과 상관없이 새 버전으로 편집한다', async (role, how) => {
      const t = await open(role);
      await refuse(t);
      const late = await compareSlowly(t);
      const from = t.backend.calls.length;
      await t.close(how);
      await late.succeed();
      expect(query('task-modal')).toBeNull();
      expect(t.sent()).toEqual(['PATCH "5"']);
      // 목록 두 번 중 한 번은 닫기 전에 보낸 비교 조회다.
      const reads = t.readsFrom(from);
      expect({ reads, ...(await editAgain(t)) }).toEqual({
        reads: { project: 1, wbs: 2 }, reopened: FRESH, sent: ['PATCH "5"', 'PATCH "6"'], saved: 70,
      });
    },
  );
});

describe('새 작업과 창 안의 삭제', () => {
  const ways = ['비교하지 않고', '비교를 기다리다'] as const;

  async function leave(t: Opened, way: (typeof ways)[number]) {
    const late = way === '비교를 기다리다' ? await compareSlowly(t) : null;
    await t.close();
    await late?.succeed();
    expect(t.sent()).toHaveLength(1);
    expect(t.state.project.projectVersion).toBe(6);
  }

  it.each(ways)('새 작업 창을 %s 닫으면 다시 연 창은 새 버전으로 한 번만 만든다', async (way) => {
    const t = await open();
    await refuse(t, '생성');
    await leave(t, way);
    await t.click('open-add-task-btn');
    await t.type('task-title-input', '새 작업');
    await t.click('save-task-btn');
    expect(t.sent()).toEqual(['POST "5"', 'POST "6"']);
    expect(t.state.tasks.filter((task) => task.title === '새 작업')).toHaveLength(1);
    expect(query('task-modal')).toBeNull();
  });

  it.each(ways)('삭제가 거절된 창을 %s 닫으면 목록에서 다시 확인해 새 버전으로 지운다', async (way) => {
    const t = await open();
    await refuse(t, '삭제');
    await leave(t, way);
    await t.click('wbs-delete-pa-t1');
    expect(t.sent()).toEqual(['DELETE "5"']);
    await t.click('confirm-delete-task-btn');
    expect(t.sent()).toEqual(['DELETE "5"', 'DELETE "6"']);
    expect(t.state.tasks.map((task) => task.id)).toEqual(['pa-t2']);
  });
});

describe('비교 결과를 보고 닫을 때', () => {
  it('상세와 목록을 한 번씩 새로 읽고 새 버전으로 편집한다', async () => {
    const t = await open();
    await refuse(t);
    await compare(t);
    const from = t.backend.calls.length;
    await t.close();
    const reads = t.readsFrom(from);
    expect({ reads, ...(await editAgain(t)) }).toEqual({
      reads: { project: 1, wbs: 1 }, reopened: FRESH, sent: ['PATCH "5"', 'PATCH "6"'], saved: 70,
    });
  });

  it('새 목록을 읽는 동안 도구 모음에서 옛 버전으로 추가하지 않는다', async () => {
    const t = await open();
    await refuse(t);
    await compare(t);
    const list = t.holdRead(LIST);
    await t.close();
    expect(list.arrived()).toBe(true);
    for (const id of ['open-add-task-btn', 'open-add-dependency-btn']) {
      await t.click(id);
      expect(screen.queryAllByRole('dialog')).toEqual([]);
    }
    await list.succeed();
    await t.click('open-add-task-btn');
    expect(get('task-modal')).toBeInTheDocument();
    expect(t.sent()).toEqual(['PATCH "5"']);
  });

  it('다시 연 뒤 서버가 또 바뀐 저장은 옛 목록이 아니라 새 변경 때문에 거절된다', async () => {
    const t = await open();
    await refuse(t);
    await compare(t);
    await t.close();
    await t.click('wbs-edit-pa-t1');
    expect(shown()).toEqual(FRESH);
    await t.type('task-progress-input', '70');
    t.remote({ progress: 45 });
    await t.click('save-task-btn');
    expect(t.sent()).toEqual(['PATCH "5"', 'PATCH "6"']);
    expect(t.state.tasks[0].progress).toBe(45);
    expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
    expect(get('task-progress-input')).toHaveValue(70);
  });
});

/**
 * 앞서 닫았을 때 상세는 v6으로 읽었지만 목록은 읽지 못했다. 남은 v5 목록으로 한 번 더 거절되는 것까지는 정해진 동작이다.
 * 그 창을 닫고 읽은 상세는 여전히 v6이므로, 상세의 버전이 바뀌지 않아도 목록을 새로 읽어야 한다.
 */
async function refuseAgainAfterOutage() {
  const t = await open();
  await refuse(t);
  const list = t.holdRead(LIST);
  await t.close();
  await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
  await t.click('wbs-edit-pa-t1');
  await t.type('task-progress-input', '60');
  await t.click('save-task-btn');
  expect(t.sent()).toEqual(['PATCH "5"', 'PATCH "5"']);
  return t;
}

it.each(['비교하지 않고', '비교 결과를 보고'])('목록만 읽지 못한 뒤 다시 거절된 창을 %s 닫으면 목록도 새로 읽는다', async (how) => {
  const t = await refuseAgainAfterOutage();
  if (how === '비교 결과를 보고') await compare(t);

  const from = t.backend.calls.length;
  await t.close();
  const reads = t.readsFrom(from);
  expect({ reads, ...(await editAgain(t)) }).toEqual({
    reads: { project: 1, wbs: 1 }, reopened: FRESH, sent: ['PATCH "5"', 'PATCH "5"', 'PATCH "6"'], saved: 70,
  });
});

it('목록만 읽지 못한 뒤 다시 거절된 창을 닫고 상세도 읽지 못하면, 직접 다시 읽어 새 버전으로 편집한다', async () => {
  const t = await refuseAgainAfterOutage();
  await closeAndRetry(t);
  expect(await editAgain(t)).toEqual({ reopened: FRESH, sent: ['PATCH "5"', 'PATCH "5"', 'PATCH "6"'], saved: 70 });
});
