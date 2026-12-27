import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { Project, Task } from '../src/api/types';
import { SessionProvider } from '../src/context/SessionContext';
import { WbsTab } from '../src/features/pms/wbs/WbsTab';
import { jsonResponse, stubFetch } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
const project: Project = {
  ...dates, id: 'p', code: 'WBS', name: '검증', ownerId: 'u-pm', status: 'ACTIVE',
  currentStage: 'PLAN', progress: 25, myRole: 'MEMBER', projectVersion: 2,
};
const a: Task = {
  ...dates, id: 'a', title: '제작', assigneeId: 'u-engineer', parentId: null,
  sortNo: 10, progress: 25, weight: 1, isLeaf: true,
};
const b = { ...a, id: 'b', title: '검사', progress: 10, sortNo: 20 };

it.each(['후속 저장', '후속 취소', '다른 행 취소'])('%s 때까지 상세 동기화만 보류한다', async action => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const reload = vi.fn(async () => {});
  const writes: unknown[] = [];
  let current = a;
  stubFetch(async ({ apiPath, method, ifMatch, body }) => {
    if (apiPath === '/projects/p/wbs') {
      return jsonResponse({ projectVersion: 2 + writes.length, tasks: [current, b], dependencies: [], progress: 25 });
    }
    if (method === 'PATCH' && apiPath === '/projects/p/tasks/a') {
      writes.push({ ifMatch, body });
      current = { ...a, progress: body.progress };
      await held;
      return jsonResponse({ projectId: 'p', projectVersion: 2 + writes.length, result: current });
    }
  });
  render(
    <SessionProvider initialLogin="engineer">
      <WbsTab project={project} members={[{ userId: 'u-engineer', displayName: '담당자', role: 'MEMBER' }]}
        isPm={false} isMember isReadOnly={false} onRemoteVersionDetected={() => {}} onReloadProject={reload} />
    </SessionProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('wbs-edit-a'));
  const input = () => screen.getByTestId('task-progress-input');
  await user.clear(input());
  await user.type(input(), '60{Enter}');
  if (action === '다른 행 취소') {
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('wbs-edit-b'));
  }
  await user.clear(input());
  await user.type(input(), '70');
  release();
  await waitFor(() => expect(screen.getByTestId('wbs-progress-a')).toHaveTextContent('60.00%'));
  await waitFor(() => expect(screen.getByTestId('save-task-btn')).toBeEnabled());
  expect(input()).toHaveFocus();
  expect(input()).toHaveValue(70);
  expect(reload).not.toHaveBeenCalled();
  const first = { ifMatch: '"2"', body: { progress: 60 } };
  expect(writes).toEqual([first]);
  const save = action === '후속 저장';
  await user.keyboard(save ? '{Enter}' : '{Escape}');
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(writes).toEqual(save ? [first, { ifMatch: '"3"', body: { progress: 70 } }] : [first]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['개요', '프로젝트', '사용자'])('후속 편집에서 %s 전환 시 같은 방문만 동기화한다', async destination => {
  const backend = new FakeBackend(makeProjectState('pa', 'A', 2), makeProjectState('pb', 'B', 8)).install();
  const held = backend.hold('PATCH', /^\/projects\/pa\/tasks\/pa-t1$/);
  const app = renderApp('/projects/pa?tab=wbs');
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
  const input = screen.getByTestId('task-progress-input');
  await user.clear(input);
  await user.type(input, '60{Enter}');
  await user.clear(input);
  await user.type(input, '70');
  await held.succeed();
  expect(input).toHaveValue(70);
  const detailReads = () => backend.calls.filter(c => c.path === '/projects/pa' && c.user === 'pm');
  expect(detailReads()).toHaveLength(1);
  if (destination === '사용자') await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
  else await app.go(destination === '개요' ? '/projects/pa?tab=overview' : '/projects/pb?tab=wbs');
  await settle();
  expect(screen.queryByTestId('task-modal')).toBeNull();
  expect(detailReads()).toHaveLength(destination === '개요' ? 2 : 1);
  expect(screen.getByTestId('project-header-version')).toHaveTextContent(destination === '프로젝트' ? 'v8' : 'v3');
  expect(backend.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/tasks/pa-t1', ifMatch: '"2"' }]);
});
