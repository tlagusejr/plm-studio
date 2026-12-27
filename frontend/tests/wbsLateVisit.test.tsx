import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { plmApi } from '../src/api/client';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const get = (id: string) => screen.getByTestId(id);
const input = () => get('task-progress-input');
const detail = /^\/projects\/pa$/;

async function returnWhileSaving(source: 'tab' | 'project' | 'overview', row = 2) {
  const state = makeProjectState('pa', 'A', 2);
  state.tasks[0].progress = 25;
  state.tasks[1].progress = 10;
  const api = new FakeBackend(state, makeProjectState('pb', 'B', 8)).install();
  const user = userEvent.setup();
  const overview = source === 'overview';
  const old = api.hold('PATCH', overview ? detail : /\/tasks\/pa-t1$/);
  const app = renderApp(overview ? '/projects/pa?tab=overview' : '/projects/pa?tab=wbs');
  if (overview) {
    await user.click(await screen.findByTestId('save-project-meta-btn'));
  } else {
    await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
    await user.clear(input());
    await user.type(input(), '60{Enter}');
    await user.clear(input());
    await user.type(input(), '70{Enter}');
    expect(input()).toHaveValue(70);
    await user.keyboard('{Escape}');
    if (source === 'project') await app.go('/projects/pb?tab=overview');
    else await user.click(get('project-tab-overview'));
  }
  expect(old.arrived()).toBe(true);
  if (source === 'project') await app.go('/projects/pa?tab=wbs');
  else await user.click(get('project-tab-wbs'));
  await user.click(await screen.findByTestId(`wbs-edit-pa-t${row}`));
  await user.clear(input());
  await user.type(input(), '38');
  expect(input()).toHaveValue(38);
  return { api, state, user, old };
}

it.each(['tab', 'project', 'overview'] as const)('%s 복귀 뒤 먼저 입력한 B와 늦은 성공의 상세 오류를 분리한다', async source => {
  const { api, state, user, old } = await returnWhileSaving(source);
  const held = api.hold('GET', detail);
  await old.succeed();
  expect(held.arrived()).toBe(false);
  expect(screen.queryByTestId('task-progress-input')).toHaveValue(38);
  expect(input()).toHaveFocus();
  expect(get('project-header-version')).toHaveTextContent('v3');
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"2"']);
  expect(state.tasks.map(t => t.progress)).toEqual([source === 'overview' ? 25 : 60, 10]);
  await user.keyboard('{Escape}');
  await settle();
  expect(held.arrived()).toBe(true);
  await held.fail(503, 'INTERNAL_ERROR', '상세 실패');
  expect(get('project-detail-error')).toBeInTheDocument();
});

it.each([1, 2])('작업 %i 재진입 후 직접 저장과 옛 성공이 겹쳐도 409 뒤 후속 입력을 유지한다', async row => {
  const { api, state, old, user } = await returnWhileSaving('tab', row);
  const save = api.hold('PATCH', /\/tasks\//);
  await user.click(get('save-task-btn'));
  await user.clear(input());
  await user.type(input(), '44');
  const list = api.hold('GET', /\/wbs$/);
  await old.succeed();
  expect(list.arrived()).toBe(true);
  expect(get('project-header-version')).toHaveTextContent('v3');
  expect(get('save-task-btn')).toBeDisabled();
  state.project.projectVersion = 7;
  await list.succeed();
  expect(get('project-header-version')).toHaveTextContent('v7');
  await save.succeed();
  expect(get('stale-version-banner')).toBeInTheDocument();
  expect(input()).toHaveValue(44);
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"2"', '"2"']);
  await user.keyboard('{Escape}');
  await settle();
  await user.click(await screen.findByTestId(`wbs-edit-pa-t${row}`));
  expect(input()).toHaveValue(row === 1 ? 60 : 10);
  await user.clear(input());
  await user.type(input(), '44{Enter}');
  await settle();
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"2"', '"2"', '"7"']);
  expect(state.tasks[row - 1].progress).toBe(44);
  expect(get('project-header-version')).toHaveTextContent('v8');
});

it.each([401, 403, 404, 503, 'removed'] as const)('이전 탭 저장 뒤 현재 WBS 재조회 결과 %s를 반영한다', async result => {
  const { api, state, old, user } = await returnWhileSaving('tab');
  const list = api.hold('GET', /\/wbs$/);
  const project = api.hold('GET', detail);
  await old.succeed();
  expect(input()).toHaveValue(38);
  if (result === 'removed') {
    state.tasks.pop();
    await list.succeed();
  } else {
    await list.fail(result, 'ERROR', '목록 실패');
  }
  if (result === 503) {
    expect(input()).toHaveValue(38);
    expect(project.arrived()).toBe(false);
    await user.keyboard('{Escape}');
  } else {
    expect(screen.queryByTestId('task-modal')).toBeNull();
    expect(screen.queryByTestId('wbs-edit-pa-t2')).toBeNull();
  }
  expect(project.arrived()).toBe(true);
  await project.succeed();
  expect(api.writes()).toHaveLength(1);
});

it.each(['/members', '/gates', ''])('취소할 때까지 상세 묶음 %s 조회를 보류하고 재진입 시 응답을 기다린다', async suffix => {
  const { api, user, old } = await returnWhileSaving('tab');
  const delayed = api.hold('GET', new RegExp('^/projects/pa' + suffix + '$'));
  await old.succeed();
  expect(input()).toHaveValue(38);
  expect(delayed.arrived()).toBe(false);
  await user.keyboard('{Escape}');
  expect(delayed.arrived()).toBe(true);
  await user.click(get('wbs-edit-pa-t2'));
  expect(screen.queryByTestId('task-progress-input')).toBeNull();
  await delayed.fail(503, 'INTERNAL_ERROR', '조회 실패');
  expect(get('project-detail-error')).toBeInTheDocument();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(api.writes()).toHaveLength(1);
});

it.each([200, 503])('탭 교체 전 시작한 WBS %i 응답은 새 창의 입력과 직접 저장을 바꾸지 않는다', async status => {
  const { api, user, old, state } = await returnWhileSaving('tab');
  const list = api.hold('GET', /\/wbs$/);
  const project = api.hold('GET', detail);
  await old.succeed();
  expect(list.arrived()).toBe(true);
  await user.keyboard('{Escape}');
  await user.click(get('project-tab-overview'));
  await user.click(get('project-tab-wbs'));
  await user.click(await screen.findByTestId('wbs-edit-pa-t2'));
  await user.clear(input());
  await user.type(input(), '46');
  if (status === 200) await list.succeed();
  else await list.fail(503, 'INTERNAL_ERROR', '이전 목록 실패');
  expect(project.arrived()).toBe(false);
  expect(input()).toHaveValue(46);
  await user.click(get('save-task-btn'));
  await settle();
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"2"', '"3"']);
  expect(state.tasks.map(t => t.progress)).toEqual([60, 46]);
  await project.succeed();
  expect(get('project-header-version')).toHaveTextContent('v4');
  expect(api.calls.filter(c => detail.test(c.path))).toHaveLength(2);
});

it('이전 탭 저장 뒤 의존선 선택과 제출 기준도 유지한다', async () => {
  const { api, old, user } = await returnWhileSaving('tab');
  await user.keyboard('{Escape}');
  await user.click(get('open-add-dependency-btn'));
  await user.selectOptions(get('dep-pred-select'), 'pa-t1');
  await user.selectOptions(get('dep-succ-select'), 'pa-t2');
  await old.succeed();
  expect(get('dep-pred-select')).toHaveValue('pa-t1');
  expect(get('dep-succ-select')).toHaveValue('pa-t2');
  expect(get('project-header-version')).toHaveTextContent('v3');
  await user.click(get('save-dep-btn'));
  await settle();
  expect(api.writes().at(-1)).toEqual({ method: 'POST', path: '/projects/pa/dependencies', ifMatch: '"2"' });
  expect(within(get('dependency-modal')).getByTestId('stale-version-banner')).toBeInTheDocument();
  await user.keyboard('{Escape}');
  await settle();
  expect(api.calls.filter(c => detail.test(c.path))).toHaveLength(2);
});

it('프로젝트 왕복 후 이전 게이트의 직접 재조회도 복귀한 WBS 창을 기준으로 한다', async () => {
  const api = new FakeBackend(makeProjectState('pa', 'A', 2), makeProjectState('pb', 'B', 8)).install();
  const user = userEvent.setup();
  vi.spyOn(plmApi, 'listGatePdmTargets').mockResolvedValueOnce({
    projectVersion: 2,
    hasRestrictedItems: false,
    items: [{
      id: 'target', scopeId: 'scope', number: 'P-1', name: '부품', revisionLabel: 'A', usage: null,
      createdAt: '2026-12-22T01:00:00Z', createdBy: 'u-pm',
      ref: { module: 'PDM', entityType: 'PART', entityId: 'part', revisionId: 'rev' },
    }],
  });
  const remove = api.hold('DELETE', /\/pdm-targets\/target$/);
  const app = renderApp('/projects/pa?tab=gates');
  await user.click(await screen.findByRole('button', { name: '품목 P-1 제거' }));
  await app.go('/projects/pb?tab=overview');
  await app.go('/projects/pa?tab=wbs');
  await user.click(await screen.findByTestId('wbs-edit-pa-t2'));
  await user.clear(input());
  await user.type(input(), '38');
  const project = api.hold('GET', detail);
  await remove.succeed();
  expect(project.arrived()).toBe(false);
  expect(input()).toHaveValue(38);
  expect(get('project-header-version')).toHaveTextContent('v3');
  await user.keyboard('{Escape}');
  await project.succeed();
  expect(get('project-header-version')).toHaveTextContent('v3');
  expect(api.writes()).toHaveLength(1);
});
