import { expect, it } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeBackend, makeProjectState, renderApp } from './lateWriteHarness';

/** 게이트 예정일 초안을 남긴 채 프로젝트를 읽지 못한 화면에서 읽기가 거절되면, 사라진 버튼의 초점은 목록 링크로 간다. */

const PROJECT = /^\/projects\/pa$/;
const MEMBERS = /^\/projects\/pa\/members$/;
const reload = () => screen.queryByRole('button', { name: '프로젝트 다시 불러오기' });
const list = () => screen.getByRole('link', { name: '프로젝트 목록으로 돌아가기' });

/** 저장 뒤의 조회가 멤버 503으로 실패해 초안용 다시 불러오기 버튼이 보이는 상태. 같은 시도의 프로젝트 조회는 아직 답이 없다. */
async function start() {
  const user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  Object.assign(state.gates[0], { stage: 'LAUNCH', seq: 4, status: 'LOCKED', dueDate: '2027-06-30' });
  const api = new FakeBackend(state, makeProjectState('pb', 'B', 1)).install();
  const app = renderApp('/projects/pa?tab=gates');
  const change = (value: string) => fireEvent.change(screen.getByTestId('gate-due-date-input'), { target: { value } });
  await user.click(await screen.findByTestId('edit-gate-due-btn-LAUNCH'));
  const patch = api.hold('PATCH', /^\/projects\/pa\/gates\/pa-g$/);
  change('2027-06-15');
  await user.click(screen.getByTestId('save-gate-due-btn'));
  await user.click(within(screen.getByTestId('gate-due-date-modal')).getByRole('button', { name: '취소' }));
  await user.click(screen.getByTestId('edit-gate-due-btn-LAUNCH'));
  change('2027-06-14');
  const project = api.hold('GET', PROJECT);
  const members = api.hold('GET', MEMBERS);
  await patch.succeed();
  await members.fail(503, 'INTERNAL_ERROR', '멤버 조회 실패');
  expect(reload()).toBeInTheDocument();
  const refused = () => {
    expect(screen.getByTestId('project-detail-error')).toHaveTextContent('FORBIDDEN');
    expect(reload()).toBeNull();
    expect(screen.queryByTestId('project-detail-retry')).toBeNull();
    expect(screen.queryByTestId('gate-due-date-input')).toBeNull();
    expect(screen.queryByTestId('gates-tab')).toBeNull();
    expect(api.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/gates/pa-g', ifMatch: '"5"' }]);
    expect(app.path()).toBe('/projects/pa?tab=gates');
  };
  return { user, api, project, refused };
}

it('같은 조회의 늦은 거절로 버튼이 사라지면 목록 링크로 초점을 옮긴다', async () => {
  const t = await start();
  reload()!.focus();
  await t.project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  t.refused();
  expect(list()).toHaveFocus();
});

it('이용자가 다른 곳으로 옮긴 초점은 그대로 둔다', async () => {
  const t = await start();
  reload()!.focus();
  screen.getByTestId('demo-user-select').focus();
  await t.project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  t.refused();
  expect(screen.getByTestId('demo-user-select')).toHaveFocus();
});

it('초점을 두지 않았으면 거절이 초점을 가져가지 않는다', async () => {
  const t = await start();
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  await t.project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  t.refused();
  expect(document.body).toHaveFocus();
});

it('직접 다시 불러온 조회가 거절되면 목록 링크로 초점을 옮긴다', async () => {
  const t = await start();
  await t.project.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
  const project = t.api.hold('GET', PROJECT);
  reload()!.focus();
  await t.user.keyboard('{Enter}');
  await project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  t.refused();
  expect(list()).toHaveFocus();
});

it('직접 다시 불러와 초안이 돌아오면 초점은 초안 창 안에 있다', async () => {
  const t = await start();
  await t.project.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
  reload()!.focus();
  await t.user.keyboard('{Enter}');
  expect(await screen.findByTestId('gate-due-date-input')).toHaveValue('2027-06-14');
  expect(screen.getByTestId('gate-due-date-modal')).toContainElement(document.activeElement as HTMLElement);
  expect(t.api.writes()).toHaveLength(1);
});
