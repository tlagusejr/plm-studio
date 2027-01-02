import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { jsonResponse, parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** WBS 편집을 저장하거나 취소한 뒤 이어지는 조회가, 이용자가 초점을 둔 동작을 없애거나 막을 때 초점이 갈 곳을 확인한다. */

const WBS = /^\/projects\/pa\/wbs$/;
const DETAIL = [/^\/projects\/pa$/, /^\/projects\/pa\/members$/, /^\/projects\/pa\/gates$/];
const row = () => screen.queryByTestId('wbs-edit-pa-t1');
const input = () => screen.getByTestId('task-progress-input');
const wbsTab = () => screen.getByTestId('project-tab-wbs');
const filter = () => screen.getByRole('checkbox', { name: '지연 작업만 보기' });
const refresh = () => screen.getByRole('button', { name: '새로고침' });
const closeError = () => screen.getByRole('button', { name: '오류 닫기' });
const outside = () => screen.getByTestId('demo-user-select');
const addDep = () => screen.getByTestId('open-add-dependency-btn');
const banner = () => screen.queryByTestId('remote-update-banner');
const closeBanner = () => within(banner()!).getByRole('button', { name: '닫기' });
const later = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });

const roles = ['MEMBER', 'PM'] as const;
type Role = (typeof roles)[number];
const places = ['화면 밖 요소', '본문'] as const;

/** 이용자가 직접 초점을 옮기거나 비운다. */
function leave(place: (typeof places)[number]) {
  if (place === '본문') (document.activeElement as HTMLElement).blur();
  else outside().focus();
  const chosen = document.activeElement;
  expect(chosen).toBe(place === '본문' ? document.body : outside());
  return chosen;
}

/** 공용 대역은 의존선을 돌려주지 않아 WBS 응답에 한 건을 더한다. */
function addDependency() {
  const spy = vi.mocked(globalThis.fetch);
  const respond = spy.getMockImplementation()!;
  spy.mockImplementation(async (target, init) => {
    const response = await respond(target, init);
    if (!WBS.test(parseMockRequest(target, init).apiPath) || !response.ok) return response;
    const dependency = { id: 'dep-1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' };
    return jsonResponse({ ...(await response.json()), dependencies: [dependency] });
  });
}

async function openWbs(role: Role, prepare?: () => void) {
  const state = makeProjectState('pa', 'A', 2);
  state.project.myRole = role;
  state.members[1].role = 'MEMBER';
  state.tasks.forEach((task, i) => Object.assign(task, { assigneeId: 'u-qa', progress: [25, 10][i] }));
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 8)).install();
  prepare?.();
  const app = renderApp('/projects/pa?tab=wbs', role === 'PM' ? 'pm' : 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  const type = async (value: string) => {
    await user.clear(input());
    await user.keyboard(value);
  };
  /** A에 60을 저장하고 첫 WBS 조회, 상세 묶음, 두 번째 WBS 조회를 차례로 붙잡는다. 오지 않은 요청을 풀면 실패한다. */
  const save = async () => {
    row()!.focus();
    await user.keyboard('{Enter}');
    const first = backend.hold('GET', WBS);
    const second = backend.hold('GET', WBS);
    const group = DETAIL.map((path) => backend.hold('GET', path));
    await type('60{Enter}');
    await settle();
    expect(first.arrived()).toBe(true);
    expect(filter()).toHaveFocus();
    const detail = async () => {
      expect(group.map((held) => held.arrived())).toEqual([true, true, true]);
      expect(second.arrived()).toBe(false);
      for (const held of group) await held.succeed();
      expect(second.arrived()).toBe(true);
    };
    return { first, second, detail };
  };
  /** 첫 WBS 조회만 503이고 상세를 기다리는 동안 A에서 Shift+Tab으로 오류 닫기에 머문다. */
  const stayOnError = async () => {
    const held = await save();
    await held.first.fail(503, 'INTERNAL_ERROR', '합성 실패');
    expect(row()).toHaveFocus();
    await user.tab({ shift: true });
    expect(closeError()).toHaveFocus();
    return held;
  };
  const savedOnce = () => {
    expect(backend.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/tasks/pa-t1', ifMatch: '"2"' }]);
    expect(state.project.projectVersion).toBe(3);
    expect(state.tasks.map((task) => task.progress)).toEqual([60, 10]);
    const reads = ['', '/members', '/gates', '/wbs'].map((path) =>
      backend.calls.filter((c) => c.method === 'GET' && c.path === `/projects/pa${path}`).length);
    expect(reads).toEqual([2, 2, 2, 3]);
  };
  return { state, backend, app, user, type, save, stayOnError, savedOnce };
}

it.each(roles)('%s 오류 닫기에 머무는 동안 자동 조회가 안내를 지우면 필터로 옮겨 계속 조작한다', async (role) => {
  const t = await openWbs(role);
  const { second, detail } = await t.stayOnError();
  await detail();
  expect(screen.queryByText('합성 실패')).toBeNull();
  expect(filter()).toHaveFocus();
  await second.succeed();
  await later();
  expect(screen.getByTestId('wbs-progress-pa-t1')).toHaveTextContent('60.00%');
  expect(filter()).toHaveFocus();
  t.savedOnce();
  await t.user.tab();
  expect(refresh()).toHaveFocus();
});

it.each(roles)('%s 오류 안내가 사라진 뒤 WBS가 다시 503이어도 필터에서 새로고침할 수 있다', async (role) => {
  const t = await openWbs(role);
  const { second, detail } = await t.stayOnError();
  await detail();
  await second.fail(503, 'INTERNAL_ERROR', '두 번째 실패');
  expect(screen.getByText('두 번째 실패')).toBeInTheDocument();
  expect(filter()).toHaveFocus();
  t.savedOnce();
  const third = t.backend.hold('GET', WBS);
  await t.user.tab();
  await t.user.keyboard('{Enter}');
  await third.succeed();
  expect(refresh()).toHaveFocus();
  expect(row()).toBeInTheDocument();
});

it.each(roles)('%s 오류 안내가 사라진 뒤 WBS가 거절되면 WBS 탭 버튼으로 이어진다', async (role) => {
  const t = await openWbs(role);
  const { second, detail } = await t.stayOnError();
  await detail();
  await second.fail(403, 'FORBIDDEN', '합성 거절');
  expect(screen.queryByTestId('wbs-tab')).toBeNull();
  expect(row()).toBeNull();
  expect(wbsTab()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s 후속 입력을 취소한 뒤에도 자동 조회로 사라진 오류 닫기 대신 필터로 옮긴다', async (role) => {
  const t = await openWbs(role);
  row()!.focus();
  await t.user.keyboard('{Enter}');
  const patch = t.backend.hold('PATCH', /pa-t1$/);
  const first = t.backend.hold('GET', WBS);
  const second = t.backend.hold('GET', WBS);
  const group = DETAIL.map((path) => t.backend.hold('GET', path));
  await t.type('60{Enter}');
  await t.type('70');
  await patch.succeed();
  await first.fail(503, 'INTERNAL_ERROR', '합성 실패');
  expect(input()).toHaveValue(70);
  await t.user.keyboard('{Escape}');
  await settle();
  expect(row()).toHaveFocus();
  await t.user.tab({ shift: true });
  expect(closeError()).toHaveFocus();
  for (const held of group) await held.succeed();
  expect(filter()).toHaveFocus();
  await second.succeed();
  expect(filter()).toHaveFocus();
  t.savedOnce();
});

it.each(places)('오류 닫기에서 떠나 %s에 둔 초점은 안내가 사라져도 그대로 둔다', async (place) => {
  const t = await openWbs('PM');
  const { second, detail } = await t.stayOnError();
  const chosen = leave(place);
  await detail();
  expect(screen.queryByText('합성 실패')).toBeNull();
  expect(document.activeElement).toBe(chosen);
  await second.succeed();
  await later();
  expect(document.activeElement).toBe(chosen);
});

it.each(places)('필터로 옮긴 뒤 %s에 둔 초점은 조회가 끝나도 그대로 둔다', async (place) => {
  const t = await openWbs('PM');
  const { second, detail } = await t.stayOnError();
  await detail();
  expect(filter()).toHaveFocus();
  const chosen = leave(place);
  await second.succeed();
  await later();
  expect(document.activeElement).toBe(chosen);
});

it('다른 창을 보는 동안 안내가 사라져도 필터로 옮긴다', async () => {
  const t = await openWbs('PM');
  const { detail } = await t.stayOnError();
  // 브라우저 창을 벗어나면 blur만 오고 문서의 초점 요소는 그대로다.
  fireEvent.blur(closeError());
  expect(closeError()).toHaveFocus();
  await detail();
  expect(filter()).toHaveFocus();
});

it('오류 안내를 직접 닫아도 필터에서 이어 가고 조회가 끝나도 옮기지 않는다', async () => {
  const t = await openWbs('PM');
  const { second, detail } = await t.stayOnError();
  await t.user.keyboard('{Enter}');
  expect(screen.queryByText('합성 실패')).toBeNull();
  expect(filter()).toHaveFocus();
  await detail();
  await second.succeed();
  await later();
  expect(filter()).toHaveFocus();
  t.savedOnce();
});

it('PM이 의존선 추가로 옮긴 뒤 상세를 읽는 동안 초점은 남고 클릭·Enter·Space는 막는다', async () => {
  const t = await openWbs('PM');
  const { first, second, detail } = await t.save();
  await t.user.tab();
  await t.user.tab();
  expect(addDep()).toHaveFocus();
  await first.succeed();
  // 실제 브라우저는 disabled가 된 버튼의 초점을 해제한다. jsdom은 해제하지 않으므로 속성으로 확인한다.
  expect(addDep()).toBeEnabled();
  expect(addDep()).toHaveAttribute('aria-disabled', 'true');
  expect(addDep()).toHaveClass('aria-disabled:bg-carbon-disabled', 'aria-disabled:cursor-not-allowed');
  await t.user.keyboard('{Enter}');
  await t.user.keyboard(' ');
  await t.user.click(addDep());
  expect(screen.queryByTestId('dependency-modal')).toBeNull();
  expect(addDep()).toHaveFocus();
  await detail();
  await second.succeed();
  expect(addDep()).toHaveFocus();
  expect(addDep()).toHaveAttribute('aria-disabled', 'false');
  t.savedOnce();
  await t.user.keyboard('{Enter}');
  expect(screen.getByTestId('dependency-modal')).toBeInTheDocument();
});

it('PM이 연결 삭제로 옮긴 뒤 상세를 읽는 동안 삭제를 막고 다시 그려진 같은 버튼으로 돌아온다', async () => {
  const t = await openWbs('PM', addDependency);
  const { first, second, detail } = await t.save();
  await first.succeed();
  const remove = () => screen.getByTestId('wbs-delete-dep-dep-1');
  remove().focus();
  expect(remove()).toBeEnabled();
  expect(remove()).toHaveFocus();
  expect(remove()).toHaveAttribute('aria-disabled', 'true');
  expect(remove()).toHaveClass('aria-disabled:bg-carbon-disabled', 'aria-disabled:cursor-not-allowed');
  await t.user.keyboard('{Enter}');
  await t.user.keyboard(' ');
  await t.user.click(remove());
  await settle();
  expect(remove()).toHaveFocus();
  await detail();
  expect(filter()).toHaveFocus();
  await second.succeed();
  expect(remove()).toHaveFocus();
  t.savedOnce();
  await t.user.keyboard('{Enter}');
  await settle();
  expect(t.backend.writes().slice(1)).toEqual([{ method: 'DELETE', path: '/projects/pa/dependencies/dep-1', ifMatch: '"3"' }]);
});

it.each(['200', '403'])('PM 권한을 잃어 의존선 추가가 사라지면 필터로 옮기고 WBS 응답 %s까지 이어진다', async (result) => {
  const t = await openWbs('PM');
  const { first, second, detail } = await t.save();
  await t.user.tab();
  await t.user.tab();
  await first.succeed();
  expect(addDep()).toHaveFocus();
  t.state.project.myRole = 'VIEWER';
  await detail();
  expect(screen.queryByTestId('open-add-dependency-btn')).toBeNull();
  expect(filter()).toHaveFocus();
  if (result === '200') await second.succeed();
  else await second.fail(403, 'FORBIDDEN', '합성 거절');
  await later();
  expect(result === '200' ? filter() : wbsTab()).toHaveFocus();
  expect(row()).toBeNull();
  t.savedOnce();
});

it.each(roles)('%s 새로고침 버튼은 남아 있으므로 자동 조회 내내 초점을 유지한다', async (role) => {
  const t = await openWbs(role);
  const { first, second, detail } = await t.save();
  await t.user.tab();
  expect(refresh()).toHaveFocus();
  await first.fail(503, 'INTERNAL_ERROR', '합성 실패');
  expect(refresh()).toHaveFocus();
  await detail();
  expect(refresh()).toHaveFocus();
  await second.succeed();
  expect(refresh()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s 저장 직후의 새 버전 안내에 둔 초점은 안내가 사라지면 WBS 탭 버튼으로 옮긴다', async (role) => {
  const t = await openWbs(role);
  const { first, second, detail } = await t.save();
  await first.succeed();
  closeBanner().focus();
  await detail();
  expect(banner()).toBeNull();
  expect(wbsTab()).toHaveFocus();
  await second.succeed();
  await later();
  expect(wbsTab()).toHaveFocus();
  t.savedOnce();
});

it.each(places)('새 버전 안내에서 떠나 %s에 둔 초점은 안내가 사라져도 그대로 둔다', async (place) => {
  const t = await openWbs('PM');
  const { first, second, detail } = await t.save();
  await first.succeed();
  closeBanner().focus();
  const chosen = leave(place);
  await detail();
  expect(banner()).toBeNull();
  await second.succeed();
  await later();
  expect(document.activeElement).toBe(chosen);
});

it.each([
  ['오류 안내', '프로젝트'],
  ['오류 안내', '사용자'],
  ['새 버전 안내', '프로젝트'],
  ['새 버전 안내', '사용자'],
])('%s에 초점을 둔 채 %s를 바꾸면 새 화면의 초점을 옮기지 않는다', async (from, change) => {
  const t = await openWbs('PM');
  const held = from === '오류 안내' ? await t.stayOnError() : await t.save();
  if (from === '새 버전 안내') {
    await held.first.succeed();
    closeBanner().focus();
  }
  if (change === '프로젝트') await t.app.go('/projects/pb?tab=wbs');
  // 초점을 옮기지 않고 값만 바꿔, 초점을 둔 요소가 전환으로 사라지게 한다.
  else fireEvent.change(outside(), { target: { value: 'qa' } });
  await settle();
  if (change === '프로젝트') expect(screen.getByTestId('wbs-edit-pb-t1')).toBeInTheDocument();
  expect(document.body).toHaveFocus();
  await later();
  expect(document.body).toHaveFocus();
  expect(screen.queryByText('합성 실패')).toBeNull();
  expect(t.backend.writes()).toHaveLength(1);
});
