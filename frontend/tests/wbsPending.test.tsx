import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { Project, Task } from '../src/api/types';
import { SessionProvider } from '../src/context/SessionContext';
import { WbsTab } from '../src/features/pms/wbs/WbsTab';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';

const dates = { startDate: '2020-01-01', endDate: '2020-01-31' };
const project: Project = {
  id: 'p', code: 'WBS', name: '검증', ownerId: 'u-pm', status: 'ACTIVE', currentStage: 'PLAN',
  ...dates, progress: 25, myRole: 'MEMBER', projectVersion: 4,
};
const task: Task = {
  id: 't', title: '시제품 검증', assigneeId: 'u-engineer', parentId: null, sortNo: 10,
  ...dates, progress: 25, weight: 1, isLeaf: true,
};


it.each(['25', '60', ''])('저장 중 진척률을 "%s"로 편집하면 재조회 실패 후에도 초안과 저장 버전을 유지한다', async draft => {
  const writes: unknown[] = [];
  let finish!: (value: Response) => void;
  let refresh!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const reloading = new Promise<Response>(resolve => { refresh = resolve; });
  stubFetch(({ apiPath, method, body, ifMatch }) => {
    if (apiPath === '/projects/p/wbs') {
      if (writes.length) return reloading;
      return jsonResponse({ projectVersion: 4, tasks: [task], dependencies: [], progress: 25 });
    }
    if (method === 'PATCH' && apiPath === '/projects/p/tasks/t') {
      writes.push({ body, ifMatch });
      return writes.length === 1 ? pending : apiErrorResponse(409, 'STALE_VERSION');
    }
  });
  render(
    <SessionProvider initialLogin="engineer">
      <WbsTab
        project={project}
        members={[{ userId: 'u-engineer', displayName: '담당자', role: 'MEMBER' }]}
        isPm={false} isMember isReadOnly={false}
        onRemoteVersionDetected={() => {}}
        onReloadProject={async () => {}}
      />
    </SessionProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('wbs-edit-t'));
  const dialog = within(screen.getByRole('dialog'));
  const input = dialog.getByTestId('task-progress-input');
  const save = dialog.getByTestId('save-task-btn');
  await user.clear(input);
  await user.type(input, '60{Enter}');
  await user.clear(input);
  if (draft) await user.type(input, draft);
  finish(jsonResponse({ projectId: 'p', projectVersion: 8, result: { ...task, progress: 60 } }));
  await waitFor(() => expect(dialog.getByRole('status')).toHaveTextContent('이후 변경은 저장되지 않았습니다'));
  expect(save).toBeDisabled();
  await user.keyboard('{Enter}');
  refresh(apiErrorResponse(503, 'UNAVAILABLE'));
  await waitFor(() => expect(save).toBeEnabled());
  expect(input).toHaveFocus();
  expect(input).toHaveValue(draft ? Number(draft) : null);
  const first = { body: { progress: 60 }, ifMatch: '"4"' };
  expect(writes).toEqual([first]);
  await user.clear(input);
  await user.type(input, '70{Enter}');
  expect(await dialog.findByRole('alert')).toHaveTextContent('STALE_VERSION');
  expect(writes).toEqual([first, { body: { progress: 70 }, ifMatch: '"8"' }]);
});
