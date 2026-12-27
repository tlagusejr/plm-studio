import { expect, it } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getProjectWriteSubscriberCount, publishProjectWrite } from '../src/features/pms/common/projectWriteSync';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const input = () => screen.getByTestId('gate-due-date-input');
const save = () => screen.getByTestId('save-gate-due-btn');
const retry = () => screen.getByRole('button', { name: '프로젝트 다시 불러오기' });

async function reloadSameVisit() {
  const sessionEpoch = [0, 1, 2].find((n) => getProjectWriteSubscriberCount(n, 'pa') > 0);
  if (sessionEpoch === undefined) throw new Error('상세 구독이 없습니다.');
  await act(async () => publishProjectWrite({ sessionEpoch, projectId: 'pa', projectVersion: 6, sourceId: null }));
  await screen.findByTestId('gates-tab');
}

async function delayedSave(closeDraft = false) {
  const user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  Object.assign(state.gates[0], { stage: 'LAUNCH', seq: 4, status: 'LOCKED', dueDate: '2027-06-30' });
  const api = new FakeBackend(state, makeProjectState('pb', 'B', 1)).install();
  const app = renderApp('/projects/pa?tab=gates');
  const cancel = () => user.click(within(screen.getByTestId('gate-due-date-modal')).getByRole('button', { name: '취소' }));
  const change = (value: string) => fireEvent.change(input(), { target: { value } });

  await user.click(await screen.findByTestId('edit-gate-due-btn-LAUNCH'));
  const patch = api.hold('PATCH', /^\/projects\/pa\/gates\/pa-g$/);
  change('2027-06-15');
  await user.click(save());
  expect(patch.arrived()).toBe(true);
  await cancel();
  await user.click(screen.getByTestId('edit-gate-due-btn-LAUNCH'));
  change('2027-06-14');
  if (closeDraft) await cancel();
  const members = api.hold('GET', /^\/projects\/pa\/members$/);
  await patch.succeed();
  expect(members.arrived()).toBe(true);
  expect(state.gates[0].dueDate).toBe('2027-06-15');
  expect(state.project.projectVersion).toBe(6);
  return { user, state, api, app, members };
}

it.each([200, 500, 503])('멤버 조회 %i 이후 새 입력과 열 때의 버전을 유지한다', async (status) => {
  const { user, state, api, members } = await delayedSave();
  if (status === 200) {
    await members.succeed();
  } else {
    await members.fail(status, 'INTERNAL_ERROR', '멤버 조회 실패');
    expect(screen.getByTestId('project-detail-error')).toHaveTextContent('멤버 조회 실패');
    await user.click(retry());
  }
  expect(await screen.findByTestId('gate-due-date-input')).toHaveValue('2027-06-14');
  expect(screen.getByTestId('project-header-version')).toHaveTextContent('v6');
  expect(api.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/gates/pa-g', ifMatch: '"5"' }]);
  await user.click(save());
  expect(api.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
  expect(state.gates[0].dueDate).toBe('2027-06-15');
  expect(input()).toHaveValue('2027-06-14');
});

it.each(['closed', 'viewer', 'completed', 'passed', 'missing', 'project', 'user', 'return'])(
  '복구 경계 %s에서는 이전 창을 열지 않는다',
  async (mode) => {
    const { user, state, api, app, members } = await delayedSave(mode === 'closed');
    await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
    if (mode === 'viewer') state.project.myRole = 'VIEWER';
    if (mode === 'completed') state.project.status = 'COMPLETED';
    if (mode === 'passed') state.gates[0].status = 'PASSED';
    if (mode === 'missing') state.gates = [];
    if (mode === 'closed') {
      await reloadSameVisit();
    } else if (mode === 'project' || mode === 'return') {
      await app.go(mode === 'project' ? '/projects/pb?tab=gates' : '/projects');
      await app.go('/projects/pa?tab=gates');
    } else if (mode === 'user') {
      await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
      await settle();
      await app.go('/projects/pa?tab=gates');
    } else {
      await user.click(retry());
    }
    await screen.findByTestId('gates-tab');
    await settle();
    expect(screen.queryByTestId('gate-due-date-modal')).toBeNull();
    expect(api.writes()).toHaveLength(1);
  },
);

it.each([401, 403, 404])('멤버 조회 %i는 초안 복구를 제공하지 않는다', async (status) => {
  const { members, api } = await delayedSave();
  await members.fail(status, 'FORBIDDEN', '접근 불가');
  if (status !== 401) await reloadSameVisit();
  expect(screen.queryByRole('button', { name: '프로젝트 다시 불러오기' })).toBeNull();
  expect(screen.queryByTestId('gate-due-date-modal')).toBeNull();
  expect(api.writes()).toHaveLength(1);
});

it('같은 방문에서 500 후 503을 거쳐 상세가 갱신되어도 입력을 한 번만 복구한다', async () => {
  const { members, user, api } = await delayedSave();
  await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
  const next = api.hold('GET', /^\/projects\/pa\/members$/);
  await user.click(retry());
  await next.fail(503, 'INTERNAL_ERROR', '일시 중지');
  expect(screen.getByTestId('project-detail-error')).toHaveTextContent('일시 중지');
  await reloadSameVisit();
  expect(input()).toHaveValue('2027-06-14');
  expect(api.writes()).toHaveLength(1);
});
