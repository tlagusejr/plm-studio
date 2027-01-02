import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectRole } from '../src/api/types';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 서버는 버전보다 대상과 권한을 먼저 확인한다. 편집하는 사이 권한이나 대상이 바뀐 저장은 409가 아니라 403이나 404로 끝난다.
 * 버전 충돌(409)의 복구는 wbsConflictRecovery.test.tsx가 확인한다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const WBS = /^\/projects\/pa\/wbs$/;
const alertIn = (id: string) => within(get(id)).getByRole('alert');

/** 편집하는 사람은 소유자가 아닌 qa다. 소유자의 역할은 서버가 바꾸지 못하게 한다. */
async function open(role: 'PM' | 'MEMBER', locale = 'ko') {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = role;
  state.tasks.push({ ...state.tasks[0], id: 'pa-t3', title: 'A 작업3', sortNo: 30 });
  const mine = role === 'MEMBER' ? 'u-qa' : null;
  Object.assign(state.tasks[0], { assigneeId: mine, progress: 25, startDate: '2027-01-01', endDate: '2027-01-31' });
  Object.assign(state.tasks[1], { assigneeId: mine, startDate: '2027-03-01', endDate: '2027-03-31' });
  Object.assign(state.tasks[2], { startDate: '2027-02-01', endDate: '2027-02-15' });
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
  const assign = (id: string, assigneeId: string | null) => remote(() => {
    state.tasks = state.tasks.map((task) => (task.id === id ? { ...task, assigneeId } : task));
  });
  const setRole = (next: ProjectRole) => remote(() => {
    state.members = state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: next } : m));
  });
  /** 담당 작업이 있으면 서버가 해제를 거절하므로 먼저 넘긴다. */
  const removeMember = () => {
    for (const task of state.tasks.filter((row) => row.assigneeId === 'u-qa')) assign(task.id, 'u-pm');
    remote(() => { state.members = state.members.filter((m) => m.userId !== 'u-qa'); });
  };
  const removeTask = (id: string) => remote(() => { state.tasks = state.tasks.filter((task) => task.id !== id); });

  const edit = async (id: string, progress: string) => {
    await user.click(await screen.findByTestId(`wbs-edit-${id}`));
    await user.clear(get('task-progress-input'));
    await user.type(get('task-progress-input'), progress);
  };
  const click = async (id: string) => {
    await user.click(get(id));
    await settle();
  };
  const escape = async () => {
    await user.keyboard('{Escape}');
    await settle();
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  return {
    state, backend, dependencies, holdRead, app, user, remote, assign, setRole, removeMember, removeTask, edit, click, escape, ifMatches,
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** 거절된 저장은 그대로다. 입력은 남고, 다시 읽기 전에는 어떤 방법으로도 보내지 않는다. */
async function expectGuarded(t: Opened, progress: number) {
  const sent = t.backend.writes().length;
  expect(get('save-task-btn')).toBeDisabled();
  expect(get('task-progress-input')).toHaveValue(progress);
  get('task-progress-input').focus();
  await t.user.keyboard('{Enter}');
  await settle();
  expect(t.backend.writes()).toHaveLength(sent);
  expect(get('task-compare-btn')).toBeEnabled();
}

/** 읽을 수 없게 된 프로젝트의 내용은 창에도 목록에도 남지 않는다. */
function expectNothingReadable() {
  expect(query('task-modal')).toBeNull();
  expect(query('dependency-modal')).toBeNull();
  expect(query('wbs-tab')).toBeNull();
  expect(screen.queryByText('A 작업1')).toBeNull();
  expect(screen.queryByDisplayValue('60')).toBeNull();
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('권한 확인에서 거절된 작업 저장', () => {
  it.each([
    ['ko', '권한이 바뀌어 이 작업을 더 이상 수정할 수 없습니다.'],
    ['en', 'Your access has changed, so you can no longer edit this task.'],
  ])('%s: 담당자가 바뀐 진척률 저장은 403 뒤 막히고, 확인하면 이유를 알리고, 닫으면 최신 목록이 된다', async (locale, reason) => {
    const t = await open('MEMBER', locale);
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await t.click('save-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await expectGuarded(t, 60);

    get('task-compare-btn').focus();
    await t.user.keyboard('{Enter}');
    await settle();
    const heading = within(get('task-conflict-denied')).getByRole('heading', { name: reason });
    expect(heading).toHaveFocus();
    expect(get('task-progress-input')).toHaveValue(60);
    expect(get('save-task-btn')).toBeDisabled();
    expect(query('task-conflict-apply')).toBeNull();

    await t.escape();
    expect(query('task-modal')).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent('A 작업1');
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(get('wbs-edit-pa-t2')).toBeInTheDocument();
    expect(t.ifMatches()).toEqual(['"5"']);
    expect(t.state.tasks[0].progress).toBe(25);
  });

  it.each(['VIEWER', 'MEMBER'] as const)('PM에서 %s로 바뀐 뒤의 저장도 403 뒤 막히고 권한 변경을 알린다', async (role) => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.setRole(role);
    await t.click('save-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await expectGuarded(t, 60);
    await t.click('task-compare-btn');
    expect(get('task-conflict-denied')).toBeInTheDocument();
    expect(get('task-progress-input')).toHaveValue(60);
    expect(get('save-task-btn')).toBeDisabled();
    await t.escape();
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(query('open-add-task-btn')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('PM에서 담당자로 바뀌었으면 닫은 뒤 새 권한과 새 버전으로 진척률만 저장한다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.setRole('MEMBER');
    t.assign('pa-t1', 'u-qa');
    await t.click('save-task-btn');
    await expectGuarded(t, 60);
    await t.click('task-compare-btn');
    expect(get('task-conflict-denied')).toBeInTheDocument();
    await t.escape();
    await t.edit('pa-t1', '70');
    expect(get('task-title-input')).toBeDisabled();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.click('save-task-btn');
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"7"']);
    expect(t.state.tasks[0]).toMatchObject({ title: 'A 작업1', progress: 70 });
  });

  it('확인에 실패하면 계속 막고, 권한이 돌아온 것을 확인하면 직접 누를 때만 새 버전으로 한 번 저장한다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.setRole('VIEWER');
    await t.click('save-task-btn');
    await expectGuarded(t, 60);
    const failed = t.backend.hold('GET', WBS);
    await t.click('task-compare-btn');
    await failed.fail(503, 'INTERNAL_ERROR', '조회 실패');
    expect(get('task-compare-failed')).toHaveTextContent('조회 실패');
    await expectGuarded(t, 60);

    t.setRole('PM');
    t.remote(() => { t.state.tasks = t.state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, weight: 3 } : task)); });
    await t.click('task-compare-btn');
    expect(get('task-conflict-weight')).toHaveAttribute('data-outcome', 'server');
    expect(get('task-conflict-progress')).toHaveAttribute('data-outcome', 'mine');
    expect(get('save-task-btn')).toBeDisabled();
    await t.click('task-conflict-apply');
    expect(get('save-task-btn')).toHaveFocus();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.user.keyboard('{Enter}');
    await waitFor(() => expect(query('task-modal')).toBeNull());
    await settle();
    expect(t.ifMatches()).toEqual(['"5"', '"8"']);
    expect(t.state.tasks[0]).toMatchObject({ weight: 3, progress: 60 });
  });

  it('프로젝트에서 빠졌으면 확인할 때 입력과 목록을 모두 지운다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.removeMember();
    await t.click('save-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await expectGuarded(t, 60);
    await t.click('task-compare-btn');
    expectNothingReadable();
    expect(get('project-detail-error')).toBeInTheDocument();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  /** 비교하려면 이름을 찾아야 하는 새 담당자가 있다. 상세와 목록은 읽었고 멤버 조회의 답만 기다린다. */
  async function waitForMembers() {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.remote(() => { t.state.members.push({ userId: 'u-new', displayName: '새담당', role: 'MEMBER' }); });
    t.assign('pa-t1', 'u-new');
    await t.click('save-task-btn');
    const members = t.holdRead(/^\/projects\/pa\/members$/);
    await t.click('task-compare-btn');
    expect(members.arrived()).toBe(true);
    expect(get('task-modal')).toBeInTheDocument();
    return { t, members };
  }

  it('담당자 이름을 찾는 사이 프로젝트에서 빠졌으면 입력과 목록을 모두 지운다', async () => {
    const { t, members } = await waitForMembers();
    t.removeMember();
    await members.succeed();
    expectNothingReadable();
    expect(get('project-detail-error')).toBeInTheDocument();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each([401, 403, 404])('담당자 이름의 조회가 %s로 거절되면 다시 읽기 전에 창과 목록을 지운다', async (status) => {
    const { t, members } = await waitForMembers();
    const detail = t.holdRead(/^\/projects\/pa$/);
    await members.fail(status, 'REFUSED', '멤버 조회 거절');
    expectNothingReadable();
    expect(screen.queryByText('새담당')).toBeNull();
    expect(detail.arrived()).toBe(true);
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('확인하지 않고 닫아도 다시 읽은 뒤에만 편집하게 한다', async () => {
    const t = await open('MEMBER');
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await t.click('save-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await t.escape();
    expect(query('wbs-edit-pa-t1')).toBeNull();
    await t.edit('pa-t2', '30');
    await t.click('save-task-btn');
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks.map((task) => task.progress)).toEqual([25, 30, 0]);
  });

  it('프로젝트에서 빠진 뒤 확인하지 않고 닫아도 이전 목록을 남기지 않는다', async () => {
    const t = await open('MEMBER');
    await t.edit('pa-t1', '60');
    t.removeMember();
    await t.click('save-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await t.escape();
    expectNothingReadable();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('편집 창에서 시작한 삭제가 권한 때문에 거절돼도 입력을 지키고 확인 전에는 저장하지 않는다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.setRole('VIEWER');
    await t.click('task-modal-delete-btn');
    await t.click('confirm-delete-task-btn');
    expect(alertIn('task-modal')).toHaveTextContent('FORBIDDEN');
    await expectGuarded(t, 60);
    await t.click('task-compare-btn');
    expect(get('task-conflict-denied')).toBeInTheDocument();
    expect(t.backend.writes()).toEqual([{ method: 'DELETE', path: '/projects/pa/tasks/pa-t1', ifMatch: '"5"' }]);
    expect(t.state.tasks).toHaveLength(3);
  });
});

describe('권한이 돌아온 뒤의 저장', () => {
  /** 입력칸에서 Enter로 저장한다. 거절되면 입력칸에 있던 초점이 안내로 옮겨 간다. */
  const saveByEnter = async (t: Opened) => {
    get('task-progress-input').focus();
    await t.user.keyboard('{Enter}');
    await settle();
  };
  const expectRefusalFocused = () => {
    const notice = within(get('task-modal')).getByRole('group', { name: '작업 저장 오류' });
    expect(notice).toHaveFocus();
    expect(within(notice).getByRole('alert')).toHaveTextContent('FORBIDDEN');
    expect(get('task-progress-input')).toHaveValue(60);
  };

  it('실제로 거듭 거절돼도 매번 안내로 초점을 옮기고, 확인한 버전으로 직접 저장할 때만 보낸다', async () => {
    const t = await open('MEMBER');
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await saveByEnter(t);
    expectRefusalFocused();
    await expectGuarded(t, 60);
    t.assign('pa-t1', 'u-qa');
    await t.click('task-compare-btn');
    await t.click('task-conflict-apply');
    expect(t.ifMatches()).toEqual(['"5"']);

    t.assign('pa-t1', 'u-pm');
    await saveByEnter(t);
    expect(t.ifMatches()).toEqual(['"5"', '"7"']);
    expectRefusalFocused();
    await expectGuarded(t, 60);
    t.assign('pa-t1', 'u-qa');
    await t.click('task-compare-btn');
    await t.click('task-conflict-apply');
    await saveByEnter(t);
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"7"', '"9"']);
    expect(t.state.tasks[0].progress).toBe(60);
  });

  it('권한과 버전이 그대로인 일시적인 거절도 확인한 뒤 직접 다시 저장할 수 있다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    const held = t.backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await t.user.click(get('save-task-btn'));
    await held.fail(403, 'FORBIDDEN', '일시 거절');
    await expectGuarded(t, 60);
    await t.click('task-compare-btn');
    expect(get('task-conflict-progress')).toHaveAttribute('data-outcome', 'mine');
    await t.click('task-conflict-apply');
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.click('save-task-btn');
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"5"']);
    expect(t.state.tasks[0].progress).toBe(60);
  });
});

describe('늦은 권한 거절의 주인', () => {
  /** 저장이나 확인을 시작한 창을 떠난다. */
  const leave = async (t: Opened, to: string) => {
    if (to === '다른 작업') {
      await t.escape();
      await t.user.click(await screen.findByTestId('wbs-edit-pa-t2'));
    } else if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
  };
  const expectUntouched = (to: string, reported = false) => {
    expect(query('task-conflict')).toBeNull();
    // 열려 있는 창에는 알리지 않는다. 저장의 거절만 창 뒤의 탭에 작업 이름과 함께 알린다.
    if (reported) {
      expect(within(get('wbs-tab')).getByTestId('wbs-late-failure')).toHaveTextContent('늦은 거절');
      expect(screen.getAllByText('늦은 거절')).toHaveLength(1);
    } else expect(screen.queryByText('늦은 거절')).toBeNull();
    if (to === '다른 작업') {
      expect(get('task-progress-input')).toHaveValue(0);
      expect(get('save-task-btn')).toBeEnabled();
    } else {
      expect(query('task-modal')).toBeNull();
      expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : 'A 작업1');
    }
  };
  const places = ['다른 작업', '다른 프로젝트', '다른 사용자'];

  it.each(places)('%s: 이전 저장의 늦은 403이 새 화면을 막거나 바꾸지 않는다', async (to) => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    const held = t.backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await t.user.click(get('save-task-btn'));
    expect(held.arrived()).toBe(true);
    await leave(t, to);
    await held.fail(403, 'FORBIDDEN', '늦은 거절');
    expectUntouched(to, to === '다른 작업');
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it.each(places)('%s: 이전 확인의 늦은 403이 새 화면을 지우거나 막지 않는다', async (to) => {
    const t = await open('MEMBER');
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await t.click('save-task-btn');
    expect(get('save-task-btn')).toBeDisabled();
    const held = t.backend.hold('GET', WBS);
    await t.user.click(get('task-compare-btn'));
    expect(held.arrived()).toBe(true);
    await leave(t, to);
    await held.fail(403, 'FORBIDDEN', '늦은 거절');
    expectUntouched(to);
    expect(t.ifMatches()).toEqual(['"5"']);
    if (to !== '다른 작업') return;
    await t.user.clear(get('task-progress-input'));
    await t.user.type(get('task-progress-input'), '30');
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks[1].progress).toBe(30);
  });
});

it('고른 상위 작업이 삭제된 저장은 404 뒤 선택을 비우고 새 버전으로 저장한다', async () => {
  const t = await open('PM');
  await t.edit('pa-t1', '60');
  await t.user.selectOptions(get('task-parent-select'), 'pa-t3');
  t.removeTask('pa-t3');
  await t.click('save-task-btn');
  expect(alertIn('task-modal')).toHaveTextContent('NOT_FOUND');
  await expectGuarded(t, 60);
  await t.click('task-compare-btn');
  expect(get('task-conflict-parentId')).toHaveAttribute('data-outcome', 'gone');
  await t.click('task-conflict-apply');
  expect(get('task-parent-select')).toHaveValue('');
  expect(t.ifMatches()).toEqual(['"5"']);
  await t.click('save-task-btn');
  expect(query('task-modal')).toBeNull();
  expect(t.ifMatches()).toEqual(['"5"', '"6"']);
  expect(t.state.tasks[0]).toMatchObject({ parentId: null, progress: 60 });
});

describe('버전보다 먼저 거절된 의존선', () => {
  const openDependency = async (t: Opened) => {
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
  };
  /** 창 안에서 최신 내용을 다시 읽는 버튼. 어느 이름이든 이미 있는 문구를 쓴다. */
  const recheck = () => within(get('dependency-modal')).getByRole('button', { name: /최신 (데이터|내용)/ });
  const expectBlocked = async (t: Opened) => {
    const sent = t.backend.writes().length;
    expect(get('save-dep-btn')).toBeDisabled();
    await t.click('save-dep-btn');
    expect(t.backend.writes()).toHaveLength(sent);
    expect(get('dep-succ-select')).toHaveValue('pa-t2');
  };

  it('고른 작업이 삭제된 404 뒤에는 최신 목록에서 다시 골라 직접 추가한다', async () => {
    const t = await open('PM');
    await openDependency(t);
    t.removeTask('pa-t1');
    await t.click('save-dep-btn');
    expect(alertIn('dependency-modal')).toHaveTextContent('NOT_FOUND');
    await expectBlocked(t);
    await t.user.click(recheck());
    await settle();
    expect(get('dep-recheck-notice')).toHaveTextContent('v6');
    expect(get('dep-recheck-notice')).toHaveTextContent('선택을 비웠습니다');
    expect(get('dep-pred-select')).toHaveValue('');
    expect(get('dep-pred-select')).toHaveFocus();
    expect(within(get('dep-pred-select')).queryByText(/A 작업1/)).toBeNull();
    expect(get('dep-succ-select')).toHaveValue('pa-t2');
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t3');
    await t.click('save-dep-btn');
    expect(query('dependency-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(get('dep-row-pa-t3-pa-t2')).toBeInTheDocument();
  });

  it('PM이 아니게 된 403 뒤에는 고른 작업을 둔 채 막고, 닫으면 추가 버튼을 없앤다', async () => {
    const t = await open('PM');
    await openDependency(t);
    t.setRole('VIEWER');
    await t.click('save-dep-btn');
    expect(alertIn('dependency-modal')).toHaveTextContent('FORBIDDEN');
    await expectBlocked(t);
    await t.user.click(recheck());
    await settle();
    expect(get('dep-recheck-notice')).toHaveTextContent('권한이 바뀌어');
    await expectBlocked(t);
    expect(get('dep-pred-select')).toHaveValue('pa-t1');
    await t.escape();
    expect(query('open-add-dependency-btn')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('프로젝트에서 빠졌으면 확인할 때 창과 목록을 모두 지운다', async () => {
    const t = await open('PM');
    await openDependency(t);
    t.removeMember();
    await t.click('save-dep-btn');
    expect(alertIn('dependency-modal')).toHaveTextContent('FORBIDDEN');
    await expectBlocked(t);
    await t.user.click(recheck());
    await settle();
    expectNothingReadable();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('확인하는 중 닫고 다시 열면 늦은 403이 새 창을 지우거나 막지 않는다', async () => {
    const t = await open('PM');
    await openDependency(t);
    t.removeTask('pa-t1');
    await t.click('save-dep-btn');
    await expectBlocked(t);
    const held = t.backend.hold('GET', WBS);
    await t.user.click(recheck());
    expect(held.arrived()).toBe(true);
    await t.escape();
    await t.click('open-add-dependency-btn');
    await held.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(get('dependency-modal')).toBeInTheDocument();
    expect(query('dep-recheck-notice')).toBeNull();
    expect(screen.queryByText('늦은 거절')).toBeNull();
    expect(get('save-dep-btn')).toBeEnabled();
    expect(t.ifMatches()).toEqual(['"5"']);
  });

  it('이미 삭제된 의존선의 404는 한 번만 보내고, 새로고침하면 사라지며 다음 저장은 새 버전으로 보낸다', async () => {
    const t = await open('PM');
    t.dependencies.pa = [{ id: 'dep-1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' }];
    await t.user.click(screen.getByRole('button', { name: '새로고침' }));
    await screen.findByTestId('dep-row-dep-1');
    t.remote(() => { t.dependencies.pa = []; });
    await t.click('wbs-delete-dep-dep-1');
    expect(alertIn('wbs-tab')).toHaveTextContent('NOT_FOUND');
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.user.click(screen.getByRole('button', { name: '새로고침' }));
    await settle();
    expect(query('dep-row-dep-1')).toBeNull();
    await t.edit('pa-t1', '60');
    await t.click('save-task-btn');
    expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
  });
});

const PROJECT = /^\/projects\/pa$/;

describe('거절 뒤 목록을 다시 읽지 못했을 때', () => {
  /** 창을 닫아 시작한 목록 조회만 503으로 끝낸다. 상세는 새 버전으로 읽힌다. */
  const closeWithFailedList = async (t: Opened) => {
    const held = t.holdRead(WBS);
    await t.escape();
    expect(held.arrived()).toBe(true);
    await held.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(query('task-modal')).toBeNull();
    expect(alertIn('wbs-tab')).toHaveTextContent('목록 조회 실패');
    expect(get('wbs-tab')).toHaveTextContent('A 작업2');
  };
  const expectNoEdit = () => {
    expect(screen.queryAllByTestId(/^wbs-edit-/)).toEqual([]);
    expect(query('task-modal')).toBeNull();
  };
  const press = async (t: Opened, name: string) => {
    await t.user.click(screen.getByRole('button', { name }));
    await settle();
  };
  const refresh = (t: Opened) => press(t, '새로고침');

  it.each(['비교한 뒤', '비교하지 않고'])('%s 닫아도 옛 담당자 정보로 편집을 열지 않고, 다시 읽은 뒤 새 권한만 연다', async (how) => {
    const t = await open('MEMBER');
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await t.click('save-task-btn');
    if (how === '비교한 뒤') {
      await t.click('task-compare-btn');
      expect(get('task-conflict-denied')).toBeInTheDocument();
    }
    await closeWithFailedList(t);
    expectNoEdit();
    const again = t.holdRead(WBS);
    await refresh(t);
    await again.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expectNoEdit();
    expect(t.ifMatches()).toEqual(['"5"']);

    await refresh(t);
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(get('wbs-edit-pa-t2')).toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.edit('pa-t2', '30');
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks.map((task) => task.progress)).toEqual([25, 30, 0]);
  });

  it.each([
    ['ko', '목록 다시 불러오기'],
    ['en', 'Reload list'],
  ])('%s: 권한을 돌려받았으면 안내의 버튼으로 다시 읽은 뒤 새 버전으로 직접 저장한다', async (locale, retry) => {
    const t = await open('MEMBER', locale);
    await t.edit('pa-t1', '60');
    t.assign('pa-t1', 'u-pm');
    await t.click('save-task-btn');
    t.assign('pa-t1', 'u-qa');
    await closeWithFailedList(t);
    expectNoEdit();
    await press(t, retry);
    expect(screen.queryByRole('button', { name: retry })).toBeNull();
    expect(document.body).not.toHaveFocus();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.edit('pa-t1', '70');
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"7"']);
    expect(t.state.tasks[0].progress).toBe(70);
  });

  it('목록이 상세보다 새 버전이면 그 버전의 권한까지 읽은 뒤에만 편집을 연다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    t.setRole('MEMBER');
    t.assign('pa-t1', 'u-qa');
    await t.click('save-task-btn');
    await closeWithFailedList(t);
    expectNoEdit();
    t.setRole('PM');
    const detail = t.holdRead(PROJECT);
    await refresh(t);
    expect(detail.arrived()).toBe(true);
    expectNoEdit();
    await detail.succeed();
    await t.edit('pa-t2', '30');
    expect(get('task-title-input')).toBeEnabled();
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"8"']);
  });

  it('버전이 그대로인 거절도 비교하지 않고 닫으면 목록을 다시 읽은 뒤에만 편집을 연다', async () => {
    const t = await open('PM');
    await t.edit('pa-t1', '60');
    const held = t.backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await t.user.click(get('save-task-btn'));
    await held.fail(403, 'FORBIDDEN', '일시 거절');
    await closeWithFailedList(t);
    expectNoEdit();
    await refresh(t);
    await t.edit('pa-t1', '60');
    await t.click('save-task-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"5"']);
  });

  it('삭제된 작업을 고른 의존선 창을 닫은 뒤에도 옛 목록으로 추가나 삭제를 시작하지 않는다', async () => {
    const t = await open('PM');
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
    t.removeTask('pa-t1');
    await t.click('save-dep-btn');
    await closeWithFailedList(t);
    expectNoEdit();
    for (const id of ['open-add-dependency-btn', 'open-add-task-btn', 'wbs-add-child-pa-t2', 'wbs-delete-pa-t2']) {
      expect(get(id)).toHaveAttribute('aria-disabled', 'true');
      await t.click(id);
    }
    for (const id of ['dependency-modal', 'task-modal', 'delete-task-modal']) expect(query(id)).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);

    await refresh(t);
    await t.click('open-add-dependency-btn');
    expect(within(get('dep-pred-select')).queryByText(/A 작업1/)).toBeNull();
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t3');
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
    await t.click('save-dep-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
  });

  it('다른 프로젝트로 옮기면 그 프로젝트의 편집을 막지 않고 늦은 실패도 알리지 않는다', async () => {
    const t = await open('PM');
    t.backend.projects.pb.members[1].role = 'PM';
    await t.edit('pa-t1', '60');
    t.setRole('VIEWER');
    await t.click('save-task-btn');
    const held = t.holdRead(WBS);
    await t.escape();
    expect(held.arrived()).toBe(true);
    await t.app.go('/projects/pb?tab=wbs');
    await settle();
    await held.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(screen.queryByText('목록 조회 실패')).toBeNull();
    expect(get('wbs-edit-pb-t1')).toBeInTheDocument();
    expect(get('open-add-task-btn')).toHaveAttribute('aria-disabled', 'false');
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

describe('확인 조회 하나는 일시 실패하고 다른 하나는 거절될 때', () => {
  const forms = ['작업', '의존선'] as const;
  const reads = ['상세', '목록'] as const;
  type Form = (typeof forms)[number];
  /** 저장이나 추가를 거절당한 뒤 확인 조회 두 건을 모두 붙잡는다. */
  const refuseAndCheck = async (t: Opened, form: Form, change: () => void) => {
    if (form === '작업') await t.edit('pa-t1', '60');
    else {
      await t.click('open-add-dependency-btn');
      await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
      await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
    }
    change();
    await t.click(form === '작업' ? 'save-task-btn' : 'save-dep-btn');
    const held = { 상세: t.holdRead(PROJECT), 목록: t.holdRead(WBS) };
    await t.click(form === '작업' ? 'task-compare-btn' : 'dep-recheck-btn');
    expect([held.상세.arrived(), held.목록.arrived()]).toEqual([true, true]);
    return held;
  };

  it.each(forms.flatMap((form) => reads.flatMap((failing) => ['먼저', '나중에'].map((order) => [form, failing, order] as const))))(
    '%s: %s 조회가 %s 일시 실패해도 확인된 거절로 창과 목록을 모두 지운다', async (form, failing, order) => {
      const t = await open('PM');
      const held = await refuseAndCheck(t, form, t.removeMember);
      const denied = held[failing === '상세' ? '목록' : '상세'];
      const transient = () => held[failing].fail(503, 'INTERNAL_ERROR', '일시 실패');
      if (order === '먼저') await transient();
      await denied.succeed();
      expectNothingReadable();
      expect(get('project-detail-error')).toBeInTheDocument();
      if (order === '나중에') await transient();
      expectNothingReadable();
      expect(screen.queryByText('일시 실패')).toBeNull();
      expect(t.ifMatches()).toEqual(['"5"']);
    },
  );

  it.each(forms.flatMap((form) => [...reads, '둘 다'].map((failing) => [form, failing] as const)))(
    '%s: %s 일시 실패뿐이면 입력을 지키고, 다시 확인할 때만 결과를 반영한다', async (form, failing) => {
      const t = await open('PM');
      const held = await refuseAndCheck(t, form, () => t.setRole('VIEWER'));
      for (const read of reads) {
        if (failing === read || failing === '둘 다') await held[read].fail(503, 'INTERNAL_ERROR', '일시 실패');
        else await held[read].succeed();
      }
      const modal = form === '작업' ? 'task-modal' : 'dependency-modal';
      expect(within(get(modal)).getByText(/일시 실패/)).toBeInTheDocument();
      expect(get(form === '작업' ? 'save-task-btn' : 'save-dep-btn')).toBeDisabled();
      if (form === '작업') expect(get('task-progress-input')).toHaveValue(60);
      else expect([get('dep-pred-select'), get('dep-succ-select')].map((el) => (el as HTMLSelectElement).value)).toEqual(['pa-t1', 'pa-t2']);
      await t.click(form === '작업' ? 'task-compare-btn' : 'dep-recheck-btn');
      expect(get(form === '작업' ? 'task-conflict-denied' : 'dep-recheck-notice')).toHaveTextContent('권한이 바뀌어');
      expect(t.ifMatches()).toEqual(['"5"']);
    },
  );

  it.each(['다른 작업', '다른 프로젝트', '다른 사용자'])('%s: 일시 실패 뒤 떠났으면 늦은 거절이 새 화면을 지우지 않는다', async (to) => {
    const t = await open('MEMBER');
    const held = await refuseAndCheck(t, '작업', () => t.assign('pa-t1', 'u-pm'));
    await held.상세.fail(503, 'INTERNAL_ERROR', '일시 실패');
    if (to === '다른 작업') {
      await t.escape();
      await t.user.click(await screen.findByTestId('wbs-edit-pa-t2'));
    } else if (to === '다른 프로젝트') await t.app.go('/projects/pb?tab=wbs');
    else await t.user.selectOptions(get('demo-user-select'), 'pm');
    await settle();
    await held.목록.fail(403, 'FORBIDDEN', '늦은 거절');
    expect(screen.queryByText('늦은 거절')).toBeNull();
    expect(query('task-conflict')).toBeNull();
    expect(get('wbs-tab')).toHaveTextContent(to === '다른 프로젝트' ? 'B 작업1' : 'A 작업1');
    if (to === '다른 작업') expect(get('save-task-btn')).toBeEnabled();
    else expect(query('task-modal')).toBeNull();
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});

describe('의존선을 확인하는 동안 바꾼 선택', () => {
  const startRecheck = async () => {
    const t = await open('PM');
    await t.click('open-add-dependency-btn');
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
    t.removeTask('pa-t1');
    await t.click('save-dep-btn');
    const held = t.holdRead(WBS);
    await t.click('dep-recheck-btn');
    expect(held.arrived()).toBe(true);
    return { t, held };
  };

  it('삭제된 작업 대신 고른 유효한 작업을 지우지 않고, 직접 추가할 때만 보낸다', async () => {
    const { t, held } = await startRecheck();
    await t.user.selectOptions(get('dep-pred-select'), 'pa-t3');
    await held.succeed();
    expect(get('dep-pred-select')).toHaveValue('pa-t3');
    expect(get('dep-succ-select')).toHaveValue('pa-t2');
    expect(get('dep-recheck-notice')).toHaveTextContent('v6');
    expect(get('dep-recheck-notice')).not.toHaveTextContent('선택을 비웠습니다');
    expect(t.ifMatches()).toEqual(['"5"']);
    await t.click('save-dep-btn');
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(get('dep-row-pa-t3-pa-t2')).toBeInTheDocument();
  });

  it('다른 칸을 고치던 초점은 옮기지 않고, 없어진 선택만 비운다', async () => {
    const { t, held } = await startRecheck();
    await t.user.selectOptions(get('dep-succ-select'), 'pa-t3');
    await held.succeed();
    expect(get('dep-pred-select')).toHaveValue('');
    expect(get('dep-succ-select')).toHaveValue('pa-t3');
    expect(get('dep-succ-select')).toHaveFocus();
    expect(get('dep-recheck-notice')).toHaveTextContent('선택을 비웠습니다');
    expect(t.ifMatches()).toEqual(['"5"']);
  });
});
