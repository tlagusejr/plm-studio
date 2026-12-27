import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { plmApi } from '../src/api/client';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const get = (id: string) => screen.getByTestId(id);
const input = () => get('task-progress-input');
const detail = /^\/projects\/pa$/;

async function startSave(member = false) {
  const state = makeProjectState('pa', 'A', 2);
  state.tasks[1].progress = 10;
  if (member) {
    state.project.myRole = 'MEMBER';
    state.tasks[0].assigneeId = 'u-pm';
  }
  const backend = new FakeBackend(state).install();
  const user = userEvent.setup();
  const first = backend.hold('PATCH', /\/tasks\/pa-t1$/);
  renderApp('/projects/pa?tab=wbs');
  await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
  await user.clear(input());
  await user.type(input(), '60{Enter}');
  await user.clear(input());
  await user.type(input(), '70');
  return { state, backend, user, first };
}

async function returnToB(network = false) {
  const context = await startSave();
  const { first, backend, user } = context;
  await first.succeed();
  expect(input()).toHaveValue(70);
  const held = backend.hold('GET', detail);
  const original = plmApi.getProject;
  const spy = network ? vi.spyOn(plmApi, 'getProject').mockImplementationOnce(async (...args) => {
    await original(...args);
    throw new TypeError('offline');
  }) : undefined;
  await user.keyboard('{Escape}');
  expect(held.arrived()).toBe(true);
  spy?.mockRestore();
  await user.click(get('project-tab-overview'));
  await user.click(get('project-tab-wbs'));
  await user.click(await screen.findByTestId('wbs-edit-pa-t2'));
  expect(get('task-modal')).toBeInTheDocument();
  expect(screen.queryByTestId('task-progress-input')).toBeNull();
  expect(screen.queryByTestId('save-task-btn')).toBeNull();
  return { ...context, held };
}

it.each([503, 'offline', 401, 403, 404])('탭 복귀 후 상세 %s까지 B 입력을 받지 않는다', async status => {
  const { held, backend, state } = await returnToB(status === 'offline');
  if (typeof status === 'number') await held.fail(status, 'ERROR', '조회 실패');
  else await held.succeed();
  expect(get('project-detail-error')).toBeInTheDocument();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(backend.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/tasks/pa-t1', ifMatch: '"2"' }]);
  expect(state.tasks.map(t => t.progress)).toEqual([60, 10]);
});

it.each(['PM', 'VIEWER'] as const)('탭 복귀 후 상세의 %s 권한으로 B를 확인한다', async role => {
  const { held, state, user, backend } = await returnToB();
  state.project.myRole = role;
  await held.succeed();
  if (role === 'VIEWER') {
    expect(screen.queryByTestId('task-modal')).toBeNull();
    expect(screen.queryByTestId('wbs-edit-pa-t2')).toBeNull();
    return;
  }
  expect(input()).toHaveValue(10);
  await user.clear(input());
  await user.type(input(), '38{Enter}');
  await settle();
  expect(backend.writes().map(w => w.ifMatch)).toEqual(['"2"', '"3"']);
  expect(state.tasks.map(t => t.progress)).toEqual([60, 38]);
});

it('교체된 폼 저장 중 앞선 응답 버전과 새 폼 실패를 따로 반영한다', async () => {
  const { first, backend, user } = await startSave();
  await user.keyboard('{Escape}');
  await user.click(get('wbs-edit-pa-t2'));
  const second = backend.hold('PATCH', /\/tasks\/pa-t2$/);
  await user.clear(input());
  await user.type(input(), '38');
  await user.click(get('save-task-btn'));
  await first.succeed();
  expect(get('project-header-version')).toHaveTextContent('v3');
  expect(get('save-task-btn')).toBeDisabled();
  expect(backend.calls.filter(c => detail.test(c.path))).toHaveLength(1);
  expect(second.arrived()).toBe(true);
  await second.fail(500, 'INTERNAL_ERROR', '두 번째 실패');
  expect(screen.getByText(/두 번째 실패/)).toBeInTheDocument();
  expect(input()).toHaveValue(38);
  expect(get('save-task-btn')).toBeEnabled();
  await user.keyboard('{Escape}');
  await settle();
});

it('새 상세가 먼저 끝나면 이전 상세 실패가 B 입력을 지우지 않는다', async () => {
  const { held, user, state } = await returnToB();
  state.project.projectVersion = 4;
  state.tasks[1].progress = 22;
  await user.click(get('remote-update-reload-btn'));
  await settle();
  expect(input()).toHaveValue(22);
  await user.clear(input());
  await user.type(input(), '38');
  await held.fail(503, 'INTERNAL_ERROR', '이전 조회 실패');
  expect(input()).toHaveValue(38);
  expect(get('project-header-version')).toHaveTextContent('v4');
});

it('앞선 상세가 먼저 끝나도 뒤에 시작한 상세의 권한을 기다린다', async () => {
  const { held, user, state, backend } = await returnToB();
  const latest = backend.hold('GET', detail);
  await user.click(get('remote-update-reload-btn'));
  expect(latest.arrived()).toBe(true);
  await held.succeed();
  expect(screen.queryByTestId('task-progress-input')).toBeNull();
  state.project.myRole = 'VIEWER';
  await latest.succeed();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(screen.queryByTestId('wbs-edit-pa-t2')).toBeNull();
});

it('뒤늦은 성공보다 최신인 WBS 버전을 표시해도 B의 제출 기준은 바뀌지 않는다', async () => {
  const { first, user, state, backend } = await startSave();
  await user.keyboard('{Escape}');
  await user.click(get('wbs-edit-pa-t2'));
  await user.clear(input());
  await user.type(input(), '38');
  const list = backend.hold('GET', /\/wbs$/);
  await first.succeed();
  expect(get('project-header-version')).toHaveTextContent('v3');
  state.project.projectVersion = 7;
  await list.succeed();
  expect(get('project-header-version')).toHaveTextContent('v7');
  await user.click(get('save-task-btn'));
  await settle();
  expect(backend.writes().map(w => w.ifMatch)).toEqual(['"2"', '"2"']);
  expect(get('stale-version-banner')).toBeInTheDocument();
  expect(input()).toHaveValue(38);
  await user.keyboard('{Escape}');
  await settle();
});

it('저장 뒤 WBS에서 담당자가 바뀌면 후속 편집을 닫는다', async () => {
  const { first, state, backend } = await startSave(true);
  const list = backend.hold('GET', /\/wbs$/);
  await first.succeed();
  expect(input()).toHaveValue(70);
  state.tasks[0].assigneeId = 'u-qa';
  state.project.projectVersion = 4;
  await list.succeed();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(screen.queryByTestId('wbs-edit-pa-t1')).toBeNull();
  expect(backend.writes()).toHaveLength(1);
});
