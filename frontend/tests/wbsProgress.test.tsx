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

function renderWbs({ conflict = false, readOnly = false } = {}) {
  const writes: unknown[] = [];
  let current = task;
  stubFetch(({ apiPath, body, method, ifMatch }) => {
    if (apiPath === '/projects/p/wbs') {
      return jsonResponse({ projectVersion: 4 + writes.length, tasks: [current], dependencies: [], progress: current.progress });
    }
    if (method === 'PATCH' && apiPath === '/projects/p/tasks/t') {
      writes.push({ body, ifMatch });
      if (conflict) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      current = { ...task, progress: body.progress };
      return jsonResponse({ projectId: 'p', projectVersion: 5, result: current });
    }
  });

  render(
    <SessionProvider initialLogin="engineer">
      <WbsTab
        project={project}
        members={[{ userId: 'u-engineer', displayName: '담당자', role: 'MEMBER' }]}
        isPm={false}
        isMember
        isReadOnly={readOnly}
        overdueOnly
        onRemoteVersionDetected={() => {}}
        onReloadProject={async () => {}}
      />
    </SessionProvider>,
  );
  return writes;
}

async function completeTask() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '시제품 검증 수정' }));
  const input = screen.getByTestId('task-progress-input');
  await user.clear(input);
  await user.type(input, '100');
  await user.click(screen.getByTestId('save-task-btn'));
}

it('담당자가 진척률만 저장하고 완료한 작업이 지연 목록에서 빠지면 필터로 초점을 돌린다', async () => {
  const writes = renderWbs();
  await completeTask();
  await screen.findByText('지연된 작업이 없습니다.');
  expect(screen.queryByText('등록된 WBS 작업이 없습니다.')).not.toBeInTheDocument();
  expect(writes).toEqual([{ body: { progress: 100 }, ifMatch: '"4"' }]);
  await waitFor(() => expect(screen.getByRole('checkbox', { name: '지연 작업만 보기' })).toHaveFocus());
});

it('진척률 저장이 거절되면 편집 창에 오류와 입력값을 남기고 행은 원래 값을 유지한다', async () => {
  renderWbs({ conflict: true });
  await completeTask();
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByRole('alert')).toHaveTextContent('다른 사용자가 먼저 변경했습니다.');
  expect(dialog.getByTestId('task-progress-input')).toHaveValue(100);
  expect(screen.getByTestId('wbs-progress-t')).toHaveTextContent('25.00%');
});

it('읽기 전용 프로젝트는 담당 작업도 수정할 수 없다', async () => {
  renderWbs({ readOnly: true });
  await screen.findByTestId('wbs-progress-t');
  expect(screen.queryByTestId('wbs-edit-t')).not.toBeInTheDocument();
});
