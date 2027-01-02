import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { apiErrorResponse, parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';

/** WBS 편집을 저장하거나 취소한 뒤 WBS 조회가 거절되면 행·필터·창이 함께 사라진다. 그때 초점이 갈 곳을 확인한다. */

const WBS = /^\/projects\/pa\/wbs$/;
const GROUP = [/^\/projects\/pa$/, /^\/projects\/pa\/members$/, /^\/projects\/pa\/gates$/];
const row = (n = 1) => screen.queryByTestId(`wbs-edit-pa-t${n}`);
const input = () => screen.getByTestId('task-progress-input');
const wbsTab = () => screen.getByTestId('project-tab-wbs');
const filter = () => screen.queryByRole('checkbox', { name: '지연 작업만 보기' });
const outside = () => screen.getByTestId('demo-user-select');
const listLink = () => within(screen.getByTestId('project-detail-error')).getByRole('link', { name: '프로젝트 목록으로 돌아가기' });
const deny = (held: Held, status = 403) => held.fail(status, 'FORBIDDEN', '합성 거절');
const later = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });

/**
 * 경로마다 다음 GET 한 건을 붙잡는다. Held는 응답마다 act를 따로 열어 동시에 풀면 act가 겹친다.
 * 여기서는 응답만 풀고, 부르는 쪽이 act 하나로 함께 감싼다.
 */
function holdTogether(...paths: RegExp[]) {
  const spy = vi.mocked(globalThis.fetch);
  const respond = spy.getMockImplementation()!;
  const held = paths.map((path) => {
    let open!: (status: number) => void;
    const opened = new Promise<number>((r) => { open = r; });
    return { path, open, opened, arrived: false };
  });
  spy.mockImplementation(async (input, init) => {
    const req = parseMockRequest(input, init);
    const hold = held.find((h) => !h.arrived && req.method === 'GET' && h.path.test(req.apiPath));
    if (!hold) return respond(input, init);
    hold.arrived = true;
    const response = await respond(input, init);
    const status = await hold.opened;
    return status === 200 ? response : apiErrorResponse(status, 'FORBIDDEN', '합성 거절');
  });
  const arrived = () => held.map((h) => h.arrived);
  const release = (status: number) => {
    expect(arrived()).toEqual(paths.map(() => true));
    held.forEach((h) => h.open(status));
  };
  return {
    arrived,
    release,
    finish: (status: number) => act(async () => {
      release(status);
      await new Promise((r) => setTimeout(r, 40));
    }),
  };
}

const roles = ['MEMBER', 'PM'] as const;

async function openWbs(role: (typeof roles)[number] = 'PM') {
  const state = makeProjectState('pa', 'A', 2);
  state.project.myRole = role;
  state.members[1].role = 'MEMBER';
  state.tasks.forEach((task, i) => Object.assign(task, { assigneeId: 'u-qa', progress: [25, 10][i] }));
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 8)).install();
  const app = renderApp('/projects/pa?tab=wbs', role === 'PM' ? 'pm' : 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  const type = async (value: string) => {
    await user.clear(input());
    await user.keyboard(value);
  };
  const openA = async () => {
    row()!.focus();
    await user.keyboard('{Enter}');
  };
  /** 60을 저장하고 WBS 재조회의 응답을 기다리는 상태. 행이 없으므로 초점은 필터에 있다. */
  const save = async () => {
    await openA();
    const wbs = backend.hold('GET', WBS);
    await type('60{Enter}');
    await settle();
    expect(wbs.arrived()).toBe(true);
    expect(filter()).toHaveFocus();
    return wbs;
  };
  const holdGroup = () => holdTogether(...GROUP);
  const reads = () => backend.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/projects/pa')).map((c) => c.path);
  /** 60 한 번만 저장됐고 A 60, B 10이다. */
  const savedOnce = () => {
    expect(backend.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/tasks/pa-t1', ifMatch: '"2"' }]);
    expect(state.project.projectVersion).toBe(3);
    expect(state.tasks.map((task) => task.progress)).toEqual([60, 10]);
  };
  return { state, backend, app, user, type, openA, save, holdGroup, reads, savedOnce };
}

/** 거절 뒤에는 이전 작업·필터·편집 창이 남지 않는다. */
function expectHidden() {
  expect(row()).toBeNull();
  expect(row(2)).toBeNull();
  expect(filter()).toBeNull();
  expect(screen.queryByTestId('wbs-tab')).toBeNull();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(screen.queryByText('A 작업1')).toBeNull();
}

it.each(roles)('%s 저장 뒤 첫 WBS 조회가 거절되면 WBS 탭 버튼으로, 다시 열리면 그대로 둔다', async (role) => {
  const t = await openWbs(role);
  const wbs = await t.save();
  const group = t.holdGroup();
  const before = t.reads().length;
  await deny(wbs);
  expectHidden();
  expect(wbsTab()).toHaveFocus();
  expect(wbsTab().closest('[inert]')).toBeNull();
  await later();
  expect(wbsTab()).toHaveFocus();
  expect(group.arrived()).toEqual([true, true, true]);
  await group.finish(200);
  await later();
  expect(row()).toBeInTheDocument();
  expect(wbsTab()).toHaveFocus();
  // 상세 묶음 3건과 새 버전의 WBS 1건뿐이다.
  expect(t.reads().slice(before)).toEqual(['/projects/pa', '/projects/pa/members', '/projects/pa/gates', '/projects/pa/wbs']);
  t.savedOnce();
});

it.each(roles)('%s 상세만 다시 열리고 WBS가 거듭 거절되면 WBS 탭 버튼에 남는다', async (role) => {
  const t = await openWbs(role);
  const wbs = await t.save();
  const again = t.backend.hold('GET', WBS);
  await deny(wbs);
  expect(again.arrived()).toBe(true);
  expect(wbsTab()).toHaveFocus();
  await deny(again);
  await later();
  expectHidden();
  expect(wbsTab()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s 새 버전으로 다시 읽은 WBS만 거절돼도 WBS 탭 버튼으로 옮긴다', async (role) => {
  const t = await openWbs(role);
  const wbs = await t.save();
  const again = t.backend.hold('GET', WBS);
  const group = t.holdGroup();
  await wbs.succeed();
  expect(row()).toHaveFocus();
  await group.finish(200);
  expect(again.arrived()).toBe(true);
  expect(filter()).toHaveFocus();
  await deny(again);
  expectHidden();
  expect(wbsTab()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s WBS에 이어 상세도 거절되면 목록 링크로 옮긴다', async (role) => {
  const t = await openWbs(role);
  const wbs = await t.save();
  const group = t.holdGroup();
  await deny(wbs);
  expect(wbsTab()).toHaveFocus();
  await group.finish(403);
  expectHidden();
  expect(listLink()).toHaveFocus();
  await later();
  expect(listLink()).toHaveFocus();
  t.savedOnce();
  await t.user.keyboard('{Enter}');
  await settle();
  expect(t.app.path()).toBe('/projects');
});

it.each(roles)('%s 거절이 쉬지 않고 이어져도 목록 링크로 옮긴다', async (role) => {
  const t = await openWbs(role);
  await t.openA();
  const wbs = holdTogether(WBS);
  const group = t.holdGroup();
  await t.type('60{Enter}');
  await settle();
  expect(filter()).toHaveFocus();
  await act(async () => {
    wbs.release(403);
    // 타이머를 거치지 않고 상세 요청이 나가자마자 거절한다. 요청이 빠지면 release가 실패로 알린다.
    for (let i = 0; i < 1000 && !group.arrived().every(Boolean); i += 1) await Promise.resolve();
    group.release(403);
  });
  await later();
  expectHidden();
  expect(listLink()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s 후속 입력을 취소한 뒤의 WBS 거절도 WBS 탭 버튼으로 옮긴다', async (role) => {
  const t = await openWbs(role);
  await t.openA();
  const patch = t.backend.hold('PATCH', /pa-t1$/);
  await t.type('60{Enter}');
  await t.type('70');
  await patch.succeed();
  expect(input()).toHaveFocus();
  const again = t.backend.hold('GET', WBS);
  await t.user.keyboard('{Escape}');
  await settle();
  expect(again.arrived()).toBe(true);
  await deny(again);
  expectHidden();
  expect(wbsTab()).toHaveFocus();
  t.savedOnce();
});

it.each(roles)('%s 후속 입력 중 거절되면 창을 닫고 WBS 탭 버튼으로 옮기며 후속 값은 보내지 않는다', async (role) => {
  const t = await openWbs(role);
  await t.openA();
  const patch = t.backend.hold('PATCH', /pa-t1$/);
  await t.type('60{Enter}');
  await t.type('70');
  const wbs = t.backend.hold('GET', WBS);
  const group = t.holdGroup();
  await patch.succeed();
  expect(input()).toHaveValue(70);
  await deny(wbs);
  expectHidden();
  expect(wbsTab()).toHaveFocus();
  expect(wbsTab().closest('[inert]')).toBeNull();
  await group.finish(403);
  expect(listLink()).toHaveFocus();
  t.savedOnce();
});

it('응답 전에 옮겨 간 새로고침 버튼도 함께 사라지면 WBS 탭 버튼으로 옮긴다', async () => {
  const t = await openWbs();
  const wbs = await t.save();
  await t.user.tab();
  expect(screen.getByRole('button', { name: '새로고침' })).toHaveFocus();
  await deny(wbs);
  expect(wbsTab()).toHaveFocus();
});

it.each(['정상', '503'])('WBS 응답이 %s이면 수정 버튼으로 돌아온다', async (result) => {
  const t = await openWbs();
  const wbs = await t.save();
  if (result === '정상') await wbs.succeed();
  else await deny(wbs, 503);
  await later();
  expect(row()).toHaveFocus();
  t.savedOnce();
});

it.each(['화면 밖 요소', '본문'])('응답 전에 %s에 둔 초점은 두 거절 뒤에도 그대로 둔다', async (place) => {
  const t = await openWbs();
  const wbs = await t.save();
  const group = t.holdGroup();
  if (place === '본문') filter()!.blur();
  else outside().focus();
  const chosen = document.activeElement;
  expect(chosen).toBe(place === '본문' ? document.body : outside());
  await deny(wbs);
  expectHidden();
  expect(document.activeElement).toBe(chosen);
  await group.finish(403);
  expect(listLink()).toBeInTheDocument();
  expect(document.activeElement).toBe(chosen);
});

it.each(['화면 밖 요소', '본문'])('WBS 탭 버튼으로 옮긴 뒤 이용자가 초점을 %s에 두면 상세 거절이 가로채지 않는다', async (place) => {
  const t = await openWbs();
  const wbs = await t.save();
  const group = t.holdGroup();
  await deny(wbs);
  expect(wbsTab()).toHaveFocus();
  if (place === '본문') wbsTab().blur();
  else outside().focus();
  const chosen = document.activeElement;
  await group.finish(403);
  expect(listLink()).not.toHaveFocus();
  expect(document.activeElement).toBe(chosen);
});

it.each(['프로젝트', '사용자', '탭'])('%s 전환 뒤 늦게 온 거절은 초점을 옮기지 않는다', async (change) => {
  const t = await openWbs();
  const wbs = await t.save();
  if (change === '프로젝트') await t.app.go('/projects/pb?tab=wbs');
  else if (change === '사용자') await t.user.selectOptions(outside(), 'qa');
  else {
    screen.getByTestId('project-tab-overview').focus();
    await t.user.keyboard('{Enter}');
  }
  await settle();
  const chosen = document.activeElement;
  await deny(wbs);
  await later();
  expect(document.activeElement).toBe(chosen);
  expect(wbsTab()).not.toHaveFocus();
  expect(screen.queryByText('합성 거절')).toBeNull();
});

it.each(['새로고침', '행 삭제'])('편집 흐름이 끝난 뒤 %s에서 난 거절에는 관여하지 않는다', async (action) => {
  const t = await openWbs();
  const first = await t.save();
  await first.succeed();
  await later();
  expect(row()).toHaveFocus();
  const wbs = t.backend.hold('GET', WBS);
  // 행을 지우면 상세도 다시 읽어 WBS를 되살리므로 판정이 끝날 때까지 붙잡는다.
  if (action === '행 삭제') t.holdGroup();
  if (action === '새로고침') screen.getByRole('button', { name: '새로고침' }).focus();
  else screen.getByTestId('wbs-delete-pa-t2').focus();
  await t.user.keyboard('{Enter}');
  if (action === '행 삭제') await t.user.click(screen.getByTestId('confirm-delete-task-btn'));
  await settle();
  expect(wbs.arrived()).toBe(true);
  await deny(wbs);
  expectHidden();
  expect(wbsTab()).not.toHaveFocus();
});
