import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 거절된 작업 저장을 편집 창 안에서 비교하고, 이용자가 고른 내용만 새 버전으로 저장한다. */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);

async function openStale({ role = 'PM' as 'PM' | 'MEMBER', locale = 'ko' } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  state.project.myRole = role;
  state.members[1].role = role === 'MEMBER' ? 'MEMBER' : 'APPROVER';
  Object.assign(state.tasks[0], { assigneeId: 'u-qa', progress: 25 });
  const backend = new FakeBackend(state).install();
  renderApp('/projects/pa?tab=wbs', role === 'PM' ? 'pm' : 'qa');
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
  await user.clear(get('task-progress-input'));
  await user.type(get('task-progress-input'), '60');
  /** 다른 사용자가 먼저 저장했다. */
  const remote = (change: object = {}) => {
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
    state.tasks = state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, ...change } : task));
  };
  const save = async () => {
    await user.click(get('save-task-btn'));
    await settle();
  };
  const compare = async () => {
    await user.click(get('task-compare-btn'));
    await settle();
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  return { state, backend, user, remote, save, compare, ifMatches };
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('WBS 작업 저장 충돌', () => {
  it.each([
    ['ko', '작업 저장 충돌', '최신 내용과 비교', '이 내용으로 계속 편집'],
    ['en', 'Task save conflict', 'Compare with latest', 'Continue editing with this'],
  ])('%s: 겹친 값은 직접 고르게 하고, 저장은 누를 때 새 버전으로 한 번만 보낸다', async (locale, label, check, apply) => {
    const t = await openStale({ locale });
    await t.user.clear(get('task-title-input'));
    await t.user.type(get('task-title-input'), ' 내  이름 ');
    t.remote({ title: '서버 이름', weight: 3 });
    await t.save();
    const notice = screen.getByRole('group', { name: label });
    expect(get('save-task-btn')).toBeDisabled();
    await t.user.type(get('task-progress-input'), '{Enter}');
    expect(t.ifMatches()).toEqual(['"5"']);

    within(notice).getByRole('button', { name: check }).focus();
    await t.user.keyboard('{Enter}');
    await settle();
    const review = get('task-conflict-review');
    expect(within(review).getByRole('heading')).toHaveFocus();
    expect(get('task-conflict-title')).toHaveAttribute('data-outcome', 'choose');
    expect(get('task-conflict-weight')).toHaveAttribute('data-outcome', 'server');
    expect(get('task-conflict-progress')).toHaveAttribute('data-outcome', 'mine');

    await t.user.click(within(review).getByRole('button', { name: apply }));
    expect(get('task-conflict-missing')).toBeInTheDocument();
    expect(get('task-conflict-title-mine')).toHaveFocus();
    await t.user.keyboard(' ');
    await t.user.click(within(review).getByRole('button', { name: apply }));
    expect(query('task-conflict')).toBeNull();
    expect(get('task-title-input')).toHaveValue(' 내  이름 ');
    expect(get('task-weight-input')).toHaveValue(3);
    expect(get('task-progress-input')).toHaveValue(60);
    expect(get('save-task-btn')).toHaveFocus();
    expect(t.ifMatches()).toEqual(['"5"']);

    await t.user.keyboard('{Enter}');
    await waitFor(() => expect(query('task-modal')).toBeNull());
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(t.state.tasks[0]).toMatchObject({ title: '내  이름', weight: 3, progress: 60 });
  });

  it('내 입력을 버리면 서버 값을 모두 받고 저장하지는 않는다', async () => {
    const t = await openStale();
    t.remote({ progress: 40 });
    await t.save();
    await t.compare();
    await t.user.click(get('task-conflict-use-server'));
    expect(get('task-progress-input')).toHaveValue(40);
    expect(t.backend.writes()).toHaveLength(1);
  });

  it('비교한 뒤 또 바뀌었으면 다시 충돌로 알리고 입력을 지킨다', async () => {
    const t = await openStale();
    t.remote();
    await t.save();
    await t.compare();
    await t.user.click(get('task-conflict-apply'));
    t.remote({ progress: 30 });
    await t.save();
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
    expect(query('task-conflict-review')).toBeNull();
    expect(query('task-rebased-notice')).toBeNull();
    await t.compare();
    await t.user.click(get('task-conflict-progress-mine'));
    await t.user.click(get('task-conflict-apply'));
    await t.save();
    expect(t.ifMatches()).toEqual(['"5"', '"6"', '"7"']);
    expect(t.state.tasks[0].progress).toBe(60);
  });

  it.each([
    ['deleted', (t: Awaited<ReturnType<typeof openStale>>) => { t.state.tasks = t.state.tasks.slice(1); }],
    ['closed', (t: Awaited<ReturnType<typeof openStale>>) => { t.state.project.status = 'COMPLETED'; }],
    ['denied', (t: Awaited<ReturnType<typeof openStale>>) => { t.state.project.myRole = 'VIEWER'; }],
  ])('%s: 입력은 보이지만 저장할 수 없고, 닫으면 화면을 최신으로 바꾼다', async (reason, change) => {
    const t = await openStale();
    t.remote();
    change(t);
    await t.save();
    await t.compare();
    expect(get(`task-conflict-${reason}`)).toBeInTheDocument();
    expect(get('task-progress-input')).toHaveValue(60);
    expect(get('save-task-btn')).toBeDisabled();
    expect(query('task-conflict-apply')).toBeNull();
    await t.user.keyboard('{Escape}');
    await settle();
    expect(query('task-modal')).toBeNull();
    expect(query('wbs-edit-pa-t1')).toBeNull();
    expect(t.backend.writes()).toHaveLength(1);
  });

  it('담당자가 바뀐 담당자 편집은 더 이상 저장할 수 없다고 알린다', async () => {
    const t = await openStale({ role: 'MEMBER' });
    t.remote({ assigneeId: 'u-pm' });
    await t.save();
    await t.compare();
    expect(get('task-conflict-denied')).toBeInTheDocument();
    expect(get('task-progress-input')).toHaveValue(60);
  });

  it('삭제된 작업의 404도 같은 방법으로 확인한다', async () => {
    const t = await openStale();
    const held = t.backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await t.user.click(get('save-task-btn'));
    t.remote();
    t.state.tasks = t.state.tasks.slice(1);
    await held.fail(404, 'NOT_FOUND', '없음');
    await t.compare();
    expect(get('task-conflict-deleted')).toBeInTheDocument();
  });

  it('비교 조회가 실패하면 입력을 둔 채 다시 시도할 수 있다', async () => {
    const t = await openStale();
    t.remote();
    await t.save();
    const held = t.backend.hold('GET', /^\/projects\/pa\/wbs$/);
    await t.user.click(get('task-compare-btn'));
    expect(get('task-compare-btn')).toHaveAttribute('aria-disabled', 'true');
    await held.fail(503, 'INTERNAL_ERROR', '조회 실패');
    expect(get('task-compare-failed')).toHaveTextContent('조회 실패');
    expect(get('task-compare-btn')).toHaveFocus();
    expect(get('task-progress-input')).toHaveValue(60);
    await t.compare();
    expect(get('task-conflict-review')).toBeInTheDocument();
  });

  it('비교하는 중 닫으면 늦은 응답이 다음에 연 창을 바꾸지 않는다', async () => {
    const t = await openStale();
    t.remote({ progress: 33 });
    await t.save();
    const held = t.backend.hold('GET', /^\/projects\/pa\/wbs$/);
    await t.user.click(get('task-compare-btn'));
    await t.user.keyboard('{Escape}');
    await t.user.click(await screen.findByTestId('wbs-edit-pa-t2'));
    await held.succeed();
    expect(query('task-conflict')).toBeNull();
    expect(get('task-progress-input')).toHaveValue(0);
  });

  it('비교하다 읽을 권한이 없어지면 내용을 지운다', async () => {
    const t = await openStale();
    t.remote();
    await t.save();
    const held = t.backend.hold('GET', /^\/projects\/pa\/wbs$/);
    await t.user.click(get('task-compare-btn'));
    await held.fail(403, 'FORBIDDEN', '권한 없음');
    expect(query('task-modal')).toBeNull();
    expect(t.backend.writes()).toHaveLength(1);
  });

  it('새 작업은 만들지 않은 채 같은 이름을 알리고 확인 뒤에만 만든다', async () => {
    const t = await openStale();
    await t.user.keyboard('{Escape}');
    await t.user.click(get('open-add-task-btn'));
    await t.user.type(get('task-title-input'), 'A 작업2');
    t.remote();
    await t.save();
    await t.compare();
    expect(get('task-conflict-same-title')).toBeInTheDocument();
    await t.user.click(get('task-conflict-apply'));
    expect(get('task-title-input')).toHaveValue('A 작업2');
    expect(t.backend.writes()).toHaveLength(1);
    await t.save();
    expect(t.ifMatches()).toEqual(['"5"', '"6"']);
  });
});

it('의존선 추가 충돌도 창 안에서 최신 목록으로 맞춘 뒤 다시 추가한다', async () => {
  const t = await openStale();
  await t.user.keyboard('{Escape}');
  await t.user.click(get('open-add-dependency-btn'));
  await t.user.selectOptions(get('dep-pred-select'), 'pa-t1');
  await t.user.selectOptions(get('dep-succ-select'), 'pa-t2');
  t.remote();
  await t.user.click(get('save-dep-btn'));
  await settle();
  expect(get('save-dep-btn')).toBeDisabled();
  await t.user.click(within(get('dependency-modal')).getByTestId('stale-reload-btn'));
  await settle();
  expect(get('dep-recheck-notice')).toHaveTextContent('v6');
  expect(get('dep-pred-select')).toHaveValue('pa-t1');
  expect(get('dep-pred-select')).toHaveFocus();
  expect(t.ifMatches()).toEqual(['"5"']);
  const held = t.backend.hold('POST', /\/dependencies$/);
  await t.user.click(get('save-dep-btn'));
  expect(held.arrived()).toBe(true);
  expect(t.ifMatches()).toEqual(['"5"', '"6"']);
});
