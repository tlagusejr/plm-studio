import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { plmApi } from '../src/api/client';
import { parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle, USERS } from './lateWriteHarness';

const get = (id: string) => screen.getByTestId(id);
const progress = () => get('task-progress-input');
const assignee = () => get('task-assignee-select') as HTMLSelectElement;
const editB = () => screen.findByTestId('wbs-edit-pa-t2');
const patches = () => vi.mocked(fetch).mock.calls.map(([url, init]) => parseMockRequest(url, init))
  .filter(request => request.method === 'PATCH');

async function openNewAssignment() {
  const a = makeProjectState('pa', 'A', 2);
  a.tasks[0].progress = 25;
  a.tasks[1].progress = 10;
  const qa = a.members.pop()!;
  qa.role = 'MEMBER';
  const api = new FakeBackend(a, makeProjectState('pb', 'B', 8)).install();
  const user = userEvent.setup();
  const app = renderApp('/projects/pa?tab=wbs');
  const first = api.hold('PATCH', /pa-t1$/);
  let deliver!: () => void;
  const delayed = new Promise<void>(resolve => { deliver = resolve; });
  const update = plmApi.updateTask;
  vi.spyOn(plmApi, 'updateTask').mockImplementationOnce(async (...args) => {
    const result = await update(...args);
    await delayed;
    return result;
  });
  await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
  await user.clear(progress());
  await user.type(progress(), '60{Enter}');
  await user.clear(progress());
  await user.type(progress(), '70{Enter}');
  expect(progress()).toHaveValue(70);
  await user.keyboard('{Escape}');
  await app.go('/projects/pb?tab=wbs');
  await screen.findByTestId('wbs-edit-pb-t2');
  await app.go('/projects/pa?tab=overview');
  await screen.findByTestId('save-project-meta-btn');
  expect(get('project-header-version')).toHaveTextContent('v2');
  await first.succeed();
  expect(a.project.projectVersion).toBe(3);
  a.members.push(qa);
  a.project.projectVersion++;
  a.tasks[1].assigneeId = qa.userId;
  a.project.projectVersion++;
  const members = api.hold('GET', /pa\/members$/);
  await user.click(get('project-tab-wbs'));
  await user.click(await editB());
  await user.clear(progress());
  await user.type(progress(), '38');
  await act(async () => deliver());
  await settle();
  expect(progress()).toHaveValue(38);
  expect(api.writes()).toHaveLength(1);
  return { a, api, app, user, members };
}

it('이전 방문의 저장이 끝나도 최신 WBS 담당자와 표시·제출·재개방 값이 같다', async () => {
  const { user, members, a } = await openNewAssignment();
  expect(assignee()).toHaveValue('u-qa');
  expect(assignee().selectedOptions[0].textContent).not.toMatch(/미배정|u-qa/);
  await members.succeed();
  expect(assignee()).toHaveDisplayValue('이품질 QA (MEMBER)');
  expect(progress()).toHaveFocus();
  await user.click(get('save-task-btn'));
  await settle();
  expect(patches()[1]).toMatchObject({ ifMatch: '"5"', body: { assigneeId: 'u-qa', progress: 38 } });
  expect(a.tasks[1]).toMatchObject({ assigneeId: 'u-qa', progress: 38 });
  await user.click(await editB());
  expect(assignee()).toHaveValue('u-qa');
  expect(get('project-header-version')).toHaveTextContent('v6');
});

it.each(['u-pm', '', 'u-qa'])('이름 응답이 명시적으로 바꾼 담당자 선택(%s)을 덮지 않는다', async choice => {
  const { user, members } = await openNewAssignment();
  await user.selectOptions(assignee(), 'u-pm');
  if (choice !== 'u-pm') await user.selectOptions(assignee(), choice);
  await members.succeed();
  expect(assignee()).toHaveValue(choice);
  await user.click(get('save-task-btn'));
  await settle();
  expect(patches()[1]).toMatchObject({ ifMatch: '"5"', body: { assigneeId: choice || null, progress: 38 } });
  await user.click(await editB());
  expect(assignee()).toHaveValue(choice);
});

it.each(['503', 'missing'])('이름 조회 %s도 미배정이 아니며 저장 거절 후 초안을 보존한다', async failure => {
  const { a, user, members, api } = await openNewAssignment();
  if (failure === '503') await members.fail(503, 'INTERNAL_ERROR', '조회 실패');
  else {
    a.members.pop();
    await members.succeed();
  }
  expect(assignee()).toHaveDisplayValue('담당자 이름 확인 불가');
  expect(assignee()).toHaveValue('u-qa');
  const save = api.hold('PATCH', /pa-t2$/);
  await user.click(get('save-task-btn'));
  await save.fail(400, 'INVALID_INPUT', '작업 저장 실패');
  expect(patches()[1]).toMatchObject({ ifMatch: '"5"', body: { assigneeId: 'u-qa', progress: 38 } });
  expect(assignee()).toHaveValue('u-qa');
  expect(progress()).toHaveValue(38);
  expect(api.writes()).toHaveLength(2);
});

it('더 최신인 멤버 응답은 제출 버전을 올리지 않고 409 뒤에도 직접 고른 값을 유지한다', async () => {
  const { user, members, a, api } = await openNewAssignment();
  await user.selectOptions(assignee(), 'u-pm');
  a.project.projectVersion++;
  await members.succeed();
  await user.click(get('save-task-btn'));
  await settle();
  expect(get('stale-version-banner')).toBeInTheDocument();
  expect(assignee()).toHaveValue('u-pm');
  expect(progress()).toHaveValue(38);
  expect(api.writes().map(w => w.ifMatch)).toEqual(['"2"', '"5"']);
  expect(a.tasks[1]).toMatchObject({ assigneeId: 'u-qa', progress: 10 });
});

it('다른 프로젝트로 전환하면 늦은 멤버 응답이 새 창에 나타나지 않는다', async () => {
  const { user, members, a, app } = await openNewAssignment();
  a.members[1].displayName = '이전 프로젝트 담당자';
  await app.go('/projects/pb?tab=wbs');
  await user.click(await screen.findByTestId('wbs-edit-pb-t2'));
  await members.succeed();
  expect(assignee()).toHaveDisplayValue('미배정');
  expect(assignee()).not.toHaveTextContent('이전 프로젝트 담당자');
});

it('이름 조회 중 세션이 바뀌면 새 담당자는 자기 작업의 진척만 제출한다', async () => {
  const { user, members, a } = await openNewAssignment();
  a.project.myRole = 'MEMBER';
  await user.selectOptions(get('demo-user-select'), 'qa');
  await settle();
  await user.click(await editB());
  a.members[1].displayName = '이전 세션 응답';
  await members.succeed();
  expect(assignee()).toBeDisabled();
  expect(assignee()).toHaveDisplayValue('이품질 QA (MEMBER)');
  await user.clear(progress());
  await user.type(progress(), '45{Enter}');
  await settle();
  expect(patches()[1].body).toEqual({ progress: 45 });
});

it('이름을 보충한 기존 비활성 담당자는 유지할 때 재지정하지 않는다', async () => {
  vi.spyOn(plmApi, 'listDemoUsers').mockResolvedValue({ items: [USERS[0]], inactiveItems: [USERS[1]] });
  const { user, members, a } = await openNewAssignment();
  expect(assignee()).toHaveDisplayValue('담당자 이름 확인 중 (비활성)');
  await members.succeed();
  expect(assignee()).toHaveDisplayValue('이품질 QA (비활성) (MEMBER)');
  await user.click(get('save-task-btn'));
  await settle();
  expect(patches()[1].body).not.toHaveProperty('assigneeId');
  expect(a.tasks[1]).toMatchObject({ assigneeId: 'u-qa', progress: 38 });
});
