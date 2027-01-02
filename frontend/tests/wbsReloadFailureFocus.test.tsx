import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { FakeBackend, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';

/** WBS 편집을 마친 뒤 이어지는 상세 재조회가 실패하면 WBS가 통째로 사라진다. 그때 초점이 갈 곳을 확인한다. */

const DETAIL = /^\/projects\/pa$/;
const PARTS = { 상세: DETAIL, 멤버: /^\/projects\/pa\/members$/, 게이트: /^\/projects\/pa\/gates$/ };
const wbsUrl = '/projects/pa?tab=wbs';
const editA = () => screen.getByTestId('wbs-edit-pa-t1');
const editB = () => screen.getByTestId('wbs-edit-pa-t2');
const input = () => screen.getByTestId('task-progress-input');
const listLink = () => within(screen.getByTestId('project-detail-error')).getByRole('link', { name: '프로젝트 목록으로 돌아가기' });
const fail503 = (held: Held) => held.fail(503, 'INTERNAL_ERROR', '합성 503');

async function openWbs(role: 'MEMBER' | 'PM' = 'PM') {
  const state = makeProjectState('pa', 'A', 2);
  state.project.myRole = role;
  state.members[1].role = 'MEMBER';
  state.tasks.forEach((task, i) => Object.assign(task, { assigneeId: 'u-qa', progress: [25, 10][i] }));
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 8)).install();
  const app = renderApp(wbsUrl, role === 'PM' ? 'pm' : 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  const type = async (value: string) => {
    await user.clear(input());
    await user.keyboard(value);
  };
  const openA = async () => {
    editA().focus();
    await user.keyboard('{Enter}');
  };
  /** 60을 제출하고 응답을 기다리며 70을 더 입력한 상태. 상세 재조회는 창을 닫을 때까지 미뤄져 있다. */
  const followUp = async () => {
    await openA();
    const patch = backend.hold('PATCH', /pa-t1$/);
    await type('60{Enter}');
    await type('70');
    await patch.succeed();
    expect(input()).toHaveValue(70);
    expect(input()).toHaveFocus();
  };
  const ifMatches = () => backend.writes().map((w) => w.ifMatch);
  return { state, backend, app, user, type, openA, followUp, ifMatches };
}

const roles = ['MEMBER', 'PM'] as const;
const endings = [['Esc', '{Escape}', 60, ['"2"']], ['재저장', '{Enter}', 70, ['"2"', '"3"']]] as const;
const parts = Object.keys(PARTS) as Array<keyof typeof PARTS>;

it.each(roles.flatMap((role) => endings.flatMap((end) => parts.map((part) => [role, end[0], part, end] as const))))(
  '%s %s 뒤 %s 조회만 실패하면 목록 링크로 초점을 옮긴다',
  async (role, _name, part, [, key, saved, versions]) => {
    const t = await openWbs(role);
    await t.followUp();
    const held = t.backend.hold('GET', PARTS[part]);
    await t.user.keyboard(key);
    await settle();
    expect(editA()).toHaveFocus();
    await fail503(held);
    expect(listLink()).toHaveFocus();
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(listLink()).toHaveFocus();
    expect(t.ifMatches()).toEqual(versions);
    expect(t.state.tasks.map((task) => task.progress)).toEqual([saved, 10]);
    await t.user.keyboard('{Enter}');
    await settle();
    expect(t.app.path()).toBe('/projects');
  },
);

it.each(roles)('%s 추가 입력 없이 저장한 뒤 실패해도 목록 링크로 옮긴다', async (role) => {
  const t = await openWbs(role);
  await t.openA();
  const held = t.backend.hold('GET', DETAIL);
  await t.type('60{Enter}');
  await settle();
  expect(editA()).toHaveFocus();
  await fail503(held);
  expect(listLink()).toHaveFocus();
  expect(t.ifMatches()).toEqual(['"2"']);
});

it.each(endings)('%s 뒤 조회가 늦게 성공하면 수정 버튼에 남는다', async (_name, key, _saved, versions) => {
  const t = await openWbs();
  await t.followUp();
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard(key);
  await settle();
  await held.succeed();
  expect(editA()).toHaveFocus();
  expect(screen.queryByTestId('project-detail-error')).toBeNull();
  expect(t.ifMatches()).toEqual(versions);
});

it('재저장이 409로 거절된 뒤 취소하고 조회가 실패하면 목록 링크로 옮긴다', async () => {
  const t = await openWbs();
  await t.followUp();
  const second = t.backend.hold('PATCH', /pa-t1$/);
  await t.user.keyboard('{Enter}');
  await second.fail(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
  expect(screen.getByRole('group', { name: '작업 저장 충돌' })).toHaveFocus();
  expect(input()).toHaveValue(70);
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  expect(editA()).toHaveFocus();
  await fail503(held);
  expect(listLink()).toHaveFocus();
  expect(t.ifMatches()).toEqual(['"2"', '"3"']);
});

it.each(['다른 행', '대기 창', '하위 탭 버튼'])('응답 전에 옮겨 간 %s도 함께 사라지면 목록 링크로 옮긴다', async (place) => {
  const t = await openWbs();
  await t.followUp();
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  if (place === '하위 탭 버튼') screen.getByTestId('project-tab-wbs').focus();
  else editB().focus();
  if (place === '대기 창') {
    await t.user.keyboard('{Enter}');
    expect(screen.getByTestId('task-modal')).toContainElement(document.activeElement as HTMLElement);
  }
  await fail503(held);
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(listLink()).toHaveFocus();
  expect(listLink().closest('[inert]')).toBeNull();
});

it('상세 화면 밖으로 옮긴 초점은 그대로 둔다', async () => {
  const t = await openWbs();
  await t.followUp();
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  const outside = screen.getByTestId('demo-user-select');
  outside.focus();
  await fail503(held);
  expect(listLink()).toBeInTheDocument();
  expect(outside).toHaveFocus();
});

it('초점이 이미 본문에 있었으면 새로 옮기지 않는다', async () => {
  const t = await openWbs();
  await t.followUp();
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  editA().blur();
  await fail503(held);
  expect(listLink()).not.toHaveFocus();
});

it('다른 탭으로 떠난 뒤의 실패에는 관여하지 않는다', async () => {
  const t = await openWbs();
  await t.followUp();
  const held = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  const tab = screen.getByTestId('project-tab-overview');
  tab.focus();
  await t.user.keyboard('{Enter}');
  await settle();
  await fail503(held);
  expect(listLink()).not.toHaveFocus();
});

it.each(['프로젝트', '사용자'])('%s 전환 뒤 늦게 온 실패와 새 방문의 실패에는 관여하지 않는다', async (change) => {
  const t = await openWbs();
  await t.followUp();
  const late = t.backend.hold('GET', DETAIL);
  await t.user.keyboard('{Escape}');
  await settle();
  const next = change === '프로젝트' ? 'pb' : 'pa';
  const fresh = t.backend.hold('GET', new RegExp(`^/projects/${next}$`));
  if (change === '프로젝트') await t.app.go('/projects/pb?tab=wbs');
  else await t.user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
  await settle();
  await fail503(late);
  expect(screen.queryByTestId('project-detail-error')).toBeNull();
  const before = document.activeElement;
  await fail503(fresh);
  expect(listLink()).not.toHaveFocus();
  expect(document.activeElement).toBe(before);
});

it.each(['성공한 재조회', '취소만 한 편집'])('%s 뒤 행 삭제에서 난 실패에는 관여하지 않는다', async (earlier) => {
  const t = await openWbs();
  if (earlier === '성공한 재조회') await t.followUp();
  else await t.openA();
  await t.user.keyboard('{Escape}');
  await settle();
  expect(editA()).toHaveFocus();
  const held = t.backend.hold('GET', DETAIL);
  screen.getByTestId('wbs-delete-pa-t2').focus();
  await t.user.keyboard('{Enter}');
  await t.user.click(screen.getByTestId('confirm-delete-task-btn'));
  await settle();
  expect(held.arrived()).toBe(true);
  editA().focus();
  await fail503(held);
  expect(listLink()).not.toHaveFocus();
});
