import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectRole, Task } from '../src/api/types';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 거절된 저장을 비교할 때 상세와 목록은 따로 읽는다. 그사이 다른 저장이 끼어들면 두 응답의 버전이 다르다.
 * 섞인 내용으로는 비교도 저장도 열지 않고, 한 번 더 읽어도 다르면 입력을 둔 채 직접 다시 확인하게 한다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const PROJECT = /^\/projects\/pa$/;
const WBS = /^\/projects\/pa\/wbs$/;
const FAILED = { ko: '최신 내용을 불러오지 못했습니다. 다시 시도하세요.', en: 'Could not load the latest data. Try again.' };
const FORMS = ['작업', '의존선'] as const;
type Form = (typeof FORMS)[number];
/** 먼저 도착해 더 낮은 버전을 담는 조회. */
const ORDERS = ['목록', '상세'] as const;
type Order = (typeof ORDERS)[number];
const each = FORMS.flatMap((form) => ORDERS.map((order) => [form, order] as const));

async function open(role: ProjectRole, locale: keyof typeof FAILED = 'ko') {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = role;
  const assigneeId = role === 'MEMBER' ? 'u-qa' : null;
  state.tasks.push({ ...state.tasks[0], id: 'pa-t3', title: 'A 작업3', sortNo: 30 });
  Object.assign(state.tasks[0], { assigneeId, progress: 25, startDate: '2027-01-01', endDate: '2027-01-31' });
  Object.assign(state.tasks[1], { assigneeId, startDate: '2027-03-01', endDate: '2027-03-31' });
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void = () => {}) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const setTask = (patch: Partial<Task>) => remote(() => {
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, ...patch } : task));
  });
  const setRole = (next: ProjectRole) => remote(() => {
    state.members = state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: next } : m));
  });
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  const reads = () => backend.calls.filter((c) => c.method === 'GET' && (PROJECT.test(c.path) || WBS.test(c.path))).length;
  return { state, backend, dependencies, holdRead, app, user, remote, setTask, setRole, click, ifMatches, reads };
}
type Opened = Awaited<ReturnType<typeof open>>;
type Pair = Record<Order, Held>;

const ui = {
  작업: { modal: 'task-modal', save: 'save-task-btn' },
  의존선: { modal: 'dependency-modal', save: 'save-dep-btn' },
};
const holdPair = (t: Opened): Pair => ({ 상세: t.holdRead(PROJECT), 목록: t.holdRead(WBS) });
const arrived = (pair: Pair) => [pair.상세.arrived(), pair.목록.arrived()];
/** 창 안에서 최신 내용을 읽는 버튼. 거절의 종류와 단계에 따라 이름이 다르다. */
const check = async (t: Opened, form: Form) => {
  const dialog = within(get(ui[form].modal));
  const button = form === '작업'
    ? dialog.getByTestId('task-compare-btn')
    : dialog.queryByTestId('stale-reload-btn') ?? dialog.getByTestId('dep-recheck-btn');
  await t.user.click(button);
  await settle();
};

/** 창을 열고 입력한 뒤, 그사이 바뀐 서버가 저장을 거절하게 한다. */
async function refuse(t: Opened, form: Form, change: () => void = () => t.setTask({ title: '서버 이름 6' })) {
  if (form === '작업') {
    await t.user.click(get('wbs-edit-pa-t1'));
    await t.user.clear(get('task-progress-input'));
    await t.user.type(get('task-progress-input'), '60');
  } else {
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
  }
  change();
  await t.click(ui[form].save);
  expect(t.ifMatches()).toEqual(['"5"']);
}

/** first를 먼저 읽히고, 서버를 바꾼 뒤 나머지를 읽혀 버전을 어긋나게 한다. */
async function mix(pair: Pair, first: Order, change: () => void) {
  expect(arrived(pair)).toEqual([true, true]);
  await pair[first].succeed();
  change();
  await pair[first === '목록' ? '상세' : '목록'].succeed();
}

function expectDraft(form: Form) {
  if (form === '작업') expect(get('task-progress-input')).toHaveValue(60);
  else {
    expect(get('dep-pred-select')).toHaveValue('pa-t1');
    expect(get('dep-succ-select')).toHaveValue('pa-t2');
  }
}

/** 입력은 그대로 두고, 이어서 편집하거나 저장할 길은 열지 않는다. */
async function expectClosed(t: Opened, form: Form) {
  const sent = t.backend.writes().length;
  expectDraft(form);
  expect(query('task-conflict-review')).toBeNull();
  expect(query('task-conflict-apply')).toBeNull();
  expect(get(ui[form].save)).toBeDisabled();
  if (form === '작업') {
    get('task-progress-input').focus();
    await t.user.keyboard('{Enter}');
    await settle();
  } else await t.click('save-dep-btn');
  expect(t.backend.writes()).toHaveLength(sent);
}

/** 맞는 내용을 확인한 뒤 직접 저장한다. 확인만으로는 보내지 않는다. */
async function finish(t: Opened, form: Form, version: number, title: string) {
  const before = t.ifMatches();
  if (form === '작업') {
    expect(get('task-conflict-review')).toHaveTextContent(`v${version}`);
    expect(get('task-conflict-title')).toHaveTextContent(title);
    expect(get(ui[form].save)).toBeDisabled();
    await t.click('task-conflict-apply');
    expect(get('task-title-input')).toHaveValue(title);
  } else {
    expect(get('dep-recheck-notice')).toHaveTextContent(`v${version}`);
    expect(within(get('dep-pred-select')).getByText(new RegExp(title))).toBeInTheDocument();
  }
  expectDraft(form);
  expect(t.ifMatches()).toEqual(before);
  await t.click(ui[form].save);
  expect(query(ui[form].modal)).toBeNull();
  expect(t.ifMatches()).toEqual([...before, `"${version}"`]);
  if (form === '작업') expect(t.state.tasks[0]).toMatchObject({ title, progress: 60 });
  else expect(t.dependencies.pa).toHaveLength(1);
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('상세와 목록의 버전이 다른 확인', () => {
  it.each(each)('%s: %s이 먼저 읽혀 버전이 다르면 한 번 더 읽고, 맞은 내용으로만 직접 저장한다', async (form, first) => {
    const t = await open('PM');
    await refuse(t, form);
    const pairs = [holdPair(t), holdPair(t)];
    await check(t, form);
    await mix(pairs[0], first, () => t.setTask({ title: '서버 이름 7' }));
    expect(arrived(pairs[1])).toEqual([true, true]);
    await expectClosed(t, form);
    await pairs[1].상세.succeed();
    await expectClosed(t, form);
    await pairs[1].목록.succeed();
    await finish(t, form, 7, '서버 이름 7');
  });

  it.each(each.map(([form, first], i) => [form, first, i % 2 ? 'en' : 'ko'] as const))(
    '%s: %s이 거듭 먼저 읽혀 계속 다르면 입력을 둔 채 멈추고 직접 다시 확인하게 한다 (%s)', async (form, first, locale) => {
      const t = await open('PM', locale);
      await refuse(t, form);
      const pairs = [holdPair(t), holdPair(t)];
      await check(t, form);
      const before = t.reads();
      await mix(pairs[0], first, () => t.setTask({ title: '서버 이름 7' }));
      await mix(pairs[1], first, () => t.setTask({ title: '서버 이름 8' }));
      expect(within(get(ui[form].modal)).getAllByText(new RegExp(FAILED[locale])).length).toBeGreaterThan(0);
      await expectClosed(t, form);
      // 자동으로는 한 번만 더 읽는다. 첫 쌍의 응답부터 세면 두 쌍이다.
      expect(t.reads()).toBe(before + 4);
      await check(t, form);
      await finish(t, form, 8, '서버 이름 8');
    },
  );

  it.each(FORMS)('%s: 상세를 읽은 뒤 PM이 아니게 됐으면 옛 역할로 열지 않고 권한 변경을 알린다', async (form) => {
    const t = await open('PM');
    await refuse(t, form);
    const pair = holdPair(t);
    await check(t, form);
    await mix(pair, '상세', () => t.setRole('VIEWER'));
    expect(get(form === '작업' ? 'task-conflict-denied' : 'dep-recheck-notice')).toHaveTextContent('권한이 바뀌어');
    await expectClosed(t, form);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('목록을 읽은 뒤 작업이 삭제됐으면 옛 작업으로 비교하지 않고 삭제를 알린다', async () => {
    const t = await open('PM');
    await refuse(t, '작업');
    const pair = holdPair(t);
    await check(t, '작업');
    await mix(pair, '목록', () => t.remote(() => { t.state.tasks = t.state.tasks.slice(1); }));
    expect(get('task-conflict-deleted')).toBeInTheDocument();
    await expectClosed(t, '작업');
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('담당자 변경으로 403을 받고 옛 목록을 읽었어도, 그사이 돌려받은 권한을 확인해 새 버전으로 저장한다', async () => {
    const t = await open('MEMBER');
    await refuse(t, '작업', () => t.setTask({ assigneeId: 'u-pm' }));
    expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('FORBIDDEN');
    const pair = holdPair(t);
    await check(t, '작업');
    await mix(pair, '목록', () => t.setTask({ assigneeId: 'u-qa' }));
    expect(query('task-conflict-denied')).toBeNull();
    await t.click('task-conflict-apply');
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"7"']);
    expect(t.state.tasks[0].progress).toBe(60);
  });
});

describe('한 번 더 읽는 조회의 실패', () => {
  it.each(each)('%s: %s이 일시 실패하면 입력을 둔 채 직접 다시 확인하게 한다', async (form, failing) => {
    const t = await open('PM');
    await refuse(t, form);
    const pairs = [holdPair(t), holdPair(t)];
    await check(t, form);
    await mix(pairs[0], '목록', () => t.setTask({ title: '서버 이름 7' }));
    await pairs[1][failing].fail(503, 'INTERNAL_ERROR', '일시 실패');
    await pairs[1][failing === '상세' ? '목록' : '상세'].succeed();
    expect(within(get(ui[form].modal)).getByText(/일시 실패/)).toBeInTheDocument();
    await expectClosed(t, form);
    await check(t, form);
    await finish(t, form, 7, '서버 이름 7');
  });

  it.each(FORMS)('%s: 그사이 프로젝트에서 빠졌으면 창과 목록을 모두 지운다', async (form) => {
    const t = await open('PM');
    await refuse(t, form);
    const pairs = [holdPair(t), holdPair(t)];
    await check(t, form);
    await mix(pairs[0], '목록', () => t.setTask({ title: '서버 이름 7' }));
    t.remote(() => { t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa'); });
    await pairs[1].상세.fail(503, 'INTERNAL_ERROR', '일시 실패');
    await pairs[1].목록.succeed();
    for (const id of ['task-modal', 'dependency-modal', 'wbs-tab']) expect(query(id)).toBeNull();
    expect(screen.queryByText(/서버 이름|A 작업/)).toBeNull();
    expect(get('project-detail-error')).toBeInTheDocument();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each(['다른 작업', '다른 프로젝트', '다른 사용자'])('%s: 한 번 더 읽는 사이 떠나면 늦은 응답이 새 화면을 바꾸지 않는다', async (to) => {
    const t = await open('PM');
    await refuse(t, '작업');
    const pairs = [holdPair(t), holdPair(t)];
    await check(t, '작업');
    await mix(pairs[0], '목록', () => t.setTask({ title: '서버 이름 7' }));
    expect(arrived(pairs[1])).toEqual([true, true]);
    if (to === '다른 작업') {
      await t.user.keyboard('{Escape}');
      await settle();
      await t.user.click(await screen.findByTestId('wbs-edit-pa-t2'));
    } else if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await pairs[1].목록.fail(403, 'FORBIDDEN', '늦은 거절');
    await pairs[1].상세.succeed();
    expect(query('task-conflict')).toBeNull();
    expect(screen.queryByText('늦은 거절')).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : '서버 이름 7');
    if (to === '다른 작업') {
      expect(get('task-title-input')).toHaveValue('A 작업2');
      expect(get('save-task-btn')).toBeEnabled();
    } else expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

it('버전이 계속 달라 창을 닫고 목록도 읽지 못했으면, 옛 작업을 새 버전으로 보내지 않고 다시 비교해 저장한다', async () => {
  const t = await open('PM');
  await refuse(t, '작업');
  const pairs = [holdPair(t), holdPair(t)];
  await check(t, '작업');
  await mix(pairs[0], '목록', () => t.setTask({ title: '서버 이름 7' }));
  await mix(pairs[1], '목록', () => t.setTask({ title: '서버 이름 8' }));
  const list = t.holdRead(WBS);
  await t.user.keyboard('{Escape}');
  await settle();
  expect(list.arrived()).toBe(true);
  await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
  // 남아 있는 목록은 v5다. 상세가 v8이어도 그 작업의 저장은 v5로 나가 서버가 거절한다.
  await t.user.click(get('wbs-edit-pa-t1'));
  expect(get('task-title-input')).toHaveValue('A 작업1');
  await t.user.clear(get('task-progress-input'));
  await t.user.type(get('task-progress-input'), '60');
  await t.click('save-task-btn');
  expect(t.ifMatches()).toEqual(['"5"', '"5"']);
  expect(t.state.tasks[0]).toMatchObject({ title: '서버 이름 8', progress: 25 });
  await check(t, '작업');
  await finish(t, '작업', 8, '서버 이름 8');
});

it.each(FORMS)('%s: 처음부터 버전이 같으면 한 쌍만 읽고 바로 확인한다', async (form) => {
  const t = await open('PM');
  await refuse(t, form);
  const before = t.reads();
  await check(t, form);
  expect(t.reads()).toBe(before + 2);
  await finish(t, form, 6, '서버 이름 6');
});

describe('버전이 거듭 다른 뒤 직접 다시 확인해 편집할 수 없음을 알았을 때', () => {
  const DENIED = { ko: '권한이 바뀌어', en: 'Your access has changed' };
  const notice = (form: Form, reason: 'denied' | 'closed' = 'denied') =>
    get(form === '작업' ? `task-conflict-${reason}` : 'dep-recheck-notice');
  /** 창 안은 물론 뒤의 화면에도 이미 끝난 확인의 실패를 남기지 않는다. */
  const expectNoWarning = (locale: keyof typeof FAILED = 'ko') => expect(screen.queryByText(new RegExp(FAILED[locale]))).toBeNull();

  /** 두 쌍이 모두 어긋나게 한다. 마지막에 끼어든 쓰기가 change다. */
  async function mismatchTwice(t: Opened, form: Form, first: Order, change: () => void, locale: keyof typeof FAILED = 'ko') {
    const pairs = [holdPair(t), holdPair(t)];
    await check(t, form);
    await mix(pairs[0], first, () => t.setTask({ title: '서버 이름 7' }));
    await mix(pairs[1], first, change);
    expect(within(get(ui[form].modal)).getAllByText(new RegExp(FAILED[locale])).length).toBeGreaterThan(0);
    await expectClosed(t, form);
  }

  it.each(each.map(([form, first], i) => [form, first, i % 2 ? 'en' : 'ko'] as const))(
    '%s: %s이 먼저 읽히다 PM이 아니게 됐으면 권한 변경만 알리고 입력을 남긴다 (%s)', async (form, first, locale) => {
      const t = await open('PM', locale);
      await refuse(t, form);
      await mismatchTwice(t, form, first, () => t.setRole('VIEWER'), locale);
      const before = t.reads();
      await check(t, form);
      expect(t.reads()).toBe(before + 2);
      expect(notice(form)).toHaveTextContent(DENIED[locale]);
      expectNoWarning(locale);
      // 처음 거절된 이유는 그대로 알린다.
      expect(within(get(ui[form].modal)).getByText(/다른 사용자가 먼저 변경했습니다/)).toBeInTheDocument();
      await expectClosed(t, form);
      expect(t.ifMatches()).toEqual(['"5"']);
      if (form === '작업') return;
      // 권한을 돌려받으면 남겨 둔 선택으로 이어서 저장한다.
      t.setRole('PM');
      await check(t, form);
      await finish(t, form, 9, '서버 이름 7');
    },
  );

  it.each(FORMS)('%s: 프로젝트가 종료됐으면 종료만 알린다', async (form) => {
    const t = await open('PM');
    await refuse(t, form);
    await mismatchTwice(t, form, '목록', () => t.remote(() => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; }));
    await check(t, form);
    expect(notice(form, 'closed')).toHaveTextContent('프로젝트가 종료되어');
    expectNoWarning();
    await expectClosed(t, form);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each(FORMS)('%s: 다시 확인하다 일시 실패하면 그 실패를 알리고, 이어진 확인이 끝나면 지운다', async (form) => {
    const t = await open('PM');
    await refuse(t, form);
    await mismatchTwice(t, form, '상세', () => t.setRole('VIEWER'));
    const pair = holdPair(t);
    await check(t, form);
    await pair.상세.succeed();
    await pair.목록.fail(503, 'INTERNAL_ERROR', '일시 실패');
    expect(within(get(ui[form].modal)).getByText(/일시 실패/)).toBeInTheDocument();
    await expectClosed(t, form);
    await check(t, form);
    expect(notice(form)).toHaveTextContent(DENIED.ko);
    expect(screen.queryByText(/일시 실패/)).toBeNull();
    expectNoWarning();
    await expectClosed(t, form);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each(FORMS)('%s: 더는 읽을 수 없으면 입력과 목록을 모두 지우고 보내지 않는다', async (form) => {
    const t = await open('PM');
    await refuse(t, form);
    await mismatchTwice(t, form, '목록', () => t.setTask({ title: '서버 이름 8' }));
    t.remote(() => { t.state.members = t.state.members.filter((m) => m.userId !== 'u-qa'); });
    await check(t, form);
    for (const id of ['task-modal', 'dependency-modal', 'wbs-tab']) expect(query(id)).toBeNull();
    expect(screen.queryByText(/서버 이름|A 작업/)).toBeNull();
    expect(get('project-detail-error')).toBeInTheDocument();
    expectNoWarning();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each(['확인한 뒤', '확인하는 사이'])('의존선: %s 목록 새로고침이 실패했으면 권한 변경과 함께 그 오류를 남긴다', async (when) => {
    const t = await open('PM');
    const refresh = t.holdRead(WBS);
    await t.user.click(screen.getByRole('button', { name: '새로고침' }));
    await refuse(t, '의존선');
    await mismatchTwice(t, '의존선', '목록', () => t.setRole('VIEWER'));
    const fail = () => refresh.fail(503, 'INTERNAL_ERROR', '새로고침 실패');
    if (when === '확인한 뒤') {
      await fail();
      await check(t, '의존선');
    } else {
      const pair = holdPair(t);
      await check(t, '의존선');
      await pair.상세.succeed();
      await fail();
      await pair.목록.succeed();
    }
    expect(notice('의존선')).toHaveTextContent(DENIED.ko);
    expect(within(get('dependency-modal')).getByText(/새로고침 실패/)).toBeInTheDocument();
    expectNoWarning();
    await expectClosed(t, '의존선');
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});
