import { render, screen, within } from '@testing-library/react';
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

it.each(['초점 이탈', '취소로 이동'])('진척률 저장 중 %s 후 409가 오면 편집 창 안에 초점을 유지한다', async (action) => {
  let rejectSave!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { rejectSave = resolve; });
  stubFetch(({ apiPath, method }) => {
    if (apiPath === '/projects/p/wbs') {
      return jsonResponse({ projectVersion: 4, tasks: [task], dependencies: [], progress: task.progress });
    }
    if (method === 'PATCH' && apiPath === '/projects/p/tasks/t') return pending;
  });
  render(
    <SessionProvider initialLogin="engineer">
      <WbsTab
        project={project}
        members={[{ userId: 'u-engineer', displayName: '담당자', role: 'MEMBER' }]}
        isPm={false}
        isMember
        isReadOnly={false}
        overdueOnly={false}
        onRemoteVersionDetected={() => {}}
        onReloadProject={async () => {}}
      />
    </SessionProvider>,
  );

  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '시제품 검증 수정' }));
  const dialog = within(screen.getByRole('dialog'));
  const input = dialog.getByTestId('task-progress-input');
  const save = dialog.getByTestId('save-task-btn');
  const cancel = dialog.getByRole('button', { name: '취소' });
  await user.clear(input);
  await user.type(input, '60.34');
  await user.click(save);
  expect(save).toBeDisabled();
  // jsdom은 브라우저와 달리 버튼을 비활성화해도 초점을 놓지 않는다.
  cancel.focus();
  if (action === '초점 이탈') cancel.blur();
  expect(document.activeElement).toBe(action === '취소로 이동' ? cancel : document.body);

  rejectSave(apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.'));
  expect(await dialog.findByRole('alert')).toHaveTextContent('다른 사용자가 먼저 변경했습니다.');
  expect(input).toHaveValue(60.34);
  if (action === '취소로 이동') {
    expect(cancel).toHaveFocus();
  } else {
    const notice = dialog.getByRole('group', { name: '작업 저장 충돌' });
    expect(notice).toContainElement(dialog.getByRole('alert'));
    expect(notice).toHaveFocus();
  }
});
