import { expect, it } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getProjectWriteSubscriberCount, publishProjectWrite } from '../src/features/pms/common/projectWriteSync';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const input = () => screen.getByTestId('gate-due-date-input');
const save = () => screen.getByTestId('save-gate-due-btn');
const retry = () => screen.getByRole('button', { name: '프로젝트 다시 불러오기' });

async function reloadSameVisit(projectVersion = 6) {
  const sessionEpoch = [0, 1, 2].find((n) => getProjectWriteSubscriberCount(n, 'pa') > 0);
  if (sessionEpoch === undefined) throw new Error('상세 구독이 없습니다.');
  await act(async () => publishProjectWrite({ sessionEpoch, projectId: 'pa', projectVersion, sourceId: null }));
  await screen.findByTestId('gates-tab');
}

async function delayedSave(stage = 'LAUNCH') {
  const user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  Object.assign(state.gates[0], { stage: 'LAUNCH', seq: 4, status: 'LOCKED', dueDate: '2027-06-30' });
  state.project.ownerId = 'owner';
  state.members.push({ userId: 'owner', displayName: 'Owner', role: 'PM' });
  state.gates.push({ ...state.gates[0], id: 'verify', stage: 'VERIFY', seq: 3 });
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
  await user.click(screen.getByTestId('edit-gate-due-btn-' + stage));
  change('2027-06-14');
  const members = api.hold('GET', /^\/projects\/pa\/members$/);
  await patch.succeed();
  expect(members.arrived()).toBe(true);
  expect(state.gates[0].dueDate).toBe('2027-06-15');
  expect(state.project.projectVersion).toBe(6);
  return { user, state, api, app, members, cancel };
}

const memberPath = /^\/projects\/pa\/members$/;
const patchPath = /^\/projects\/pa\/gates\/pa-g$/;
const modal = () => screen.queryByTestId('gate-due-date-modal');
const entry = () => screen.queryByTestId('edit-gate-due-btn-LAUNCH');

it.each(['VIEWER', 'removed', 'older', 'same', 'newer-gates', 'newer-PM'])('복구할 때 본인 명단과 상세 버전을 대조한다 %s', async (mode) => {
  const { user, api, members, state } = await delayedSave();
  await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
  const gates = mode === 'newer-gates' ? api.hold('GET', /^\/projects\/pa\/gates$/) : null;
  const next = api.hold('GET', memberPath);
  await user.click(retry());
  await settle();
  state.project.projectVersion = mode === 'older' ? 5 : mode === 'same' ? 6 : 7;
  if (mode === 'removed') state.members = state.members.filter(m => m.userId !== 'u-pm');
  else if (mode !== 'newer-PM') state.members.find(m => m.userId === 'u-pm')!.role = 'VIEWER';
  await gates?.succeed();
  await next.succeed();
  if (mode === 'older' || mode === 'same' || mode === 'newer-PM') {
    expect(input()).toHaveValue('2027-06-14');
    expect(save()).toBeEnabled();
  } else {
    expect(modal()).toBeNull();
    expect(entry()).toBeNull();
  }
  expect(api.writes()).toHaveLength(1);
});

it('403 뒤 같은 화면에서 재전송하거나 다시 열 수 없다', async () => {
  const { user, api, members, cancel } = await delayedSave();
  await members.succeed();
  const second = api.hold('PATCH', patchPath);
  await user.click(save());
  await second.fail(403, 'FORBIDDEN', '권한 없음');
  expect(save()).toBeDisabled();
  fireEvent.submit(input().closest('form')!);
  await cancel();
  expect(entry()).toBeNull();
  expect(api.writes()).toHaveLength(2);
});

it.each(['409-first', '500-first', 'retry-before-409', 'VERIFY', 'retry-fails'])(
  '거절된 새 폼과 안내를 같은 방문에서 수동 복구한다 %s', async (mode) => {
    const stage = mode === 'VERIFY' ? 'VERIFY' : 'LAUNCH';
    const { user, api, members, state } = await delayedSave(stage);
    const second = api.hold('PATCH', /\/gates\//);
    await user.click(save());
    const reject = () => second.fail(409, 'STALE_VERSION', '다른 변경');
    const late = mode === '500-first' || mode === 'retry-before-409';
    if (!late) await reject();
    await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
    if (mode === 'retry-before-409') await reloadSameVisit();
    if (late) await reject();
    if (mode === 'retry-fails') {
      const next = api.hold('GET', memberPath);
      await user.click(retry());
      await next.fail(503, 'INTERNAL_ERROR', '멤버 재조회 실패');
    }
    if (mode !== 'retry-before-409') await user.click(retry());
    expect(input()).toHaveValue('2027-06-14');
    expect(modal()).toHaveTextContent('(' + stage + ')');
    expect(within(modal()!).getByTestId('stale-version-banner')).toHaveTextContent('409 STALE_VERSION');
    expect(api.writes()).toHaveLength(2);
    await user.click(save());
    await settle();
    expect(api.writes().map(w => w.ifMatch)).toEqual(['"5"', '"5"', '"5"']);
    expect(api.writes()[2].path).toBe(api.writes()[1].path);
    expect(state.gates[0].dueDate).toBe('2027-06-15');
    expect(state.project.projectVersion).toBe(6);
  },
);

it.each(['closed', 'tab', 'project', 'user', 'permanent', 'COMPLETED', 'CANCELLED', 'PASSED', 'VIEWER'])(
  '409 이후 %s 경계에서 날짜와 안내를 폐기한다', async (mode) => {
    const { user, api, app, state, members, cancel } = await delayedSave();
    await user.click(save());
    await settle();
    expect(within(modal()!).getByTestId('stale-version-banner')).toBeVisible();
    if (mode === 'closed') await cancel();
    await members.fail(mode === 'permanent' ? 403 : 500, 'INTERNAL_ERROR', '멤버 조회 실패');
    if (mode === 'tab' || mode === 'project') {
      await app.go(mode === 'tab' ? '/projects/pa?tab=overview' : '/projects/pb?tab=gates');
      await app.go('/projects/pa?tab=gates');
    } else if (mode === 'user') {
      state.project.myRole = 'APPROVER';
      await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
      await settle();
    } else if (mode === 'closed' || mode === 'permanent') {
      expect(screen.queryByRole('button', { name: '프로젝트 다시 불러오기' })).toBeNull();
      await reloadSameVisit();
    } else {
      if (mode === 'PASSED') state.gates[0].status = mode;
      if (mode === 'VIEWER') state.project.myRole = mode;
      if (mode === 'COMPLETED' || mode === 'CANCELLED') state.project.status = mode;
      await user.click(retry());
      expect(entry()).toBeNull();
    }
    expect(modal()).toBeNull();
    expect(screen.queryByTestId('stale-version-banner')).toBeNull();
    expect(api.writes()).toHaveLength(2);
  },
);

it.each(['current', 'reopened', 'project'])('403 이전에 시작한 조회와 폼을 구분한다 %s', async (mode) => {
  const { user, api, members, cancel, app } = await delayedSave();
  const second = api.hold('PATCH', patchPath);
  await user.click(save());
  if (mode === 'reopened') {
    await cancel();
    await user.click(entry()!);
  }
  if (mode === 'project') await app.go('/projects/pb?tab=gates');
  await second.fail(403, 'FORBIDDEN', '권한 없음');
  await members.succeed();
  if (mode === 'project') {
    expect(screen.getByTestId('edit-gate-due-btn-PLAN')).toBeEnabled();
    expect(modal()).toBeNull();
  } else {
    expect(save()).toBeDisabled();
    expect(entry()).toBeNull();
  }
  expect(api.writes()).toHaveLength(2);
});

it('취소 뒤 새 폼에서 저장을 마치면 성공한 창은 복구하지 않는다', async () => {
  const { user, api, members, state, cancel } = await delayedSave();
  await members.succeed();
  await cancel();
  await user.click(entry()!);
  fireEvent.change(input(), { target: { value: '2027-06-14' } });
  const next = api.hold('GET', memberPath);
  await user.click(save());
  await next.fail(500, 'INTERNAL_ERROR', '조회 실패');
  await reloadSameVisit();
  expect(modal()).toBeNull();
  expect(state.gates[0].dueDate).toBe('2027-06-14');
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"5"', '"6"']);
});

it('상세가 먼저 복구된 뒤 새로 연 같은 게이트에 이전 충돌이 섞이지 않는다', async () => {
  const { user, api, members } = await delayedSave();
  const second = api.hold('PATCH', patchPath);
  await user.click(save());
  await members.fail(500, 'INTERNAL_ERROR', '조회 실패');
  await reloadSameVisit();
  expect(modal()).toBeNull();
  await user.click(entry()!);
  fireEvent.change(input(), { target: { value: '2027-06-13' } });
  await second.fail(409, 'STALE_VERSION', '다른 폼의 충돌');
  expect(input()).toHaveValue('2027-06-13');
  expect(screen.queryByTestId('stale-version-banner')).toBeNull();
  await user.click(save());
  await settle();
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"5"', '"5"', '"6"']);
  expect(modal()).toBeNull();
});

it('상세 권한이 없으면 더 최신인 명단의 PM만으로 복구하지 않는다', async () => {
  const { user, api, members, state } = await delayedSave();
  await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
  state.project.myRole = 'VIEWER';
  const next = api.hold('GET', memberPath);
  await user.click(retry());
  await settle();
  state.project.projectVersion = 7;
  await next.succeed();
  expect(modal()).toBeNull();
  expect(entry()).toBeNull();
  expect(api.writes()).toHaveLength(1);
});

it.each(['before', 'after'])('403 뒤 선행 조회와 같은 버전 재조회로는 저장을 허용하지 않는다 %s', async (order) => {
  const { user, api, members, state, cancel } = await delayedSave();
  if (order === 'before') await members.succeed();
  const second = api.hold('PATCH', patchPath);
  await user.click(save());
  await second.fail(403, 'FORBIDDEN', '권한 없음');
  if (order === 'after') await members.succeed();
  expect(save()).toBeDisabled();
  await cancel();
  const again = api.hold('GET', memberPath);
  await reloadSameVisit(7);
  await again.succeed();
  expect(screen.getByTestId('project-header-version')).toHaveTextContent('v6');
  expect(entry()).toBeNull();
  state.project.projectVersion = 7;
  await reloadSameVisit(7);
  await settle();
  expect(entry()).toBeEnabled();
  expect(modal()).toBeNull();
  expect(api.writes()).toHaveLength(2);
});
