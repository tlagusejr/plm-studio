import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Project, Task, User } from '../src/api/types';
import { jsonResponse, stubFetch } from './httpMocks';

const PM_USER: User = { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' };

const PROJECT: Project = {
  id: 'p-1',
  code: 'NPD-001',
  name: '전동 구동 모듈',
  ownerId: 'u-pm',
  status: 'ACTIVE',
  currentStage: 'PLAN',
  progress: 25,
  startDate: '2026-12-01',
  endDate: '2027-06-30',
  myRole: 'PM',
  projectVersion: 4,
};

const TASKS: Task[] = [
  {
    id: 't-root',
    parentId: null,
    title: '1. 기획 단계',
    sortNo: 10,
    assigneeId: null,
    startDate: '2026-12-01',
    endDate: '2027-01-15',
    weight: 1,
    progress: 25,
    isLeaf: false,
  },
  {
    id: 't-child-1',
    parentId: 't-root',
    title: '요구사항 분석',
    sortNo: 10,
    assigneeId: 'u-pm',
    startDate: '2026-12-01',
    endDate: '2026-12-12',
    weight: 1,
    progress: 100,
    isLeaf: true,
  },
  {
    id: 't-child-2',
    parentId: 't-root',
    title: '시제품 제작',
    sortNo: 20,
    assigneeId: 'u-pm',
    startDate: '2026-12-14',
    endDate: '2027-01-15',
    weight: 3,
    progress: 0,
    isLeaf: true,
  },
];

describe('WBS tree & read-only Gantt 1:1 row alignment and rollup', () => {
  it('renders identical row order & 44px row heights in tree and Gantt, updating 1:1 on collapse/expand', async () => {
    const user = userEvent.setup();

    stubFetch(
      ({ url }) => {
        if (url.endsWith('/api/v1/projects')) return jsonResponse({ items: [PROJECT] });
        if (url.endsWith('/api/v1/projects/p-1')) return jsonResponse(PROJECT);
        if (url.endsWith('/api/v1/projects/p-1/members')) {
          return jsonResponse({ projectVersion: 4, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] });
        }
        if (url.endsWith('/api/v1/projects/p-1/gates')) return jsonResponse({ projectVersion: 4, items: [] });
        if (url.endsWith('/api/v1/projects/p-1/wbs')) {
          return jsonResponse({
            projectVersion: 4,
            tasks: TASKS,
            dependencies: [{ id: 'd-1', predecessorId: 't-child-1', successorId: 't-child-2', type: 'FS' }],
            progress: 25,
          });
        }
        return undefined;
      },
      { users: [PM_USER] },
    );

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=wbs']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await screen.findByTestId('wbs-tree-row-t-root');

    // Weighted rollup display (25.00%)
    expect(screen.getByTestId('wbs-project-progress')).toHaveTextContent('25.00%');
    expect(screen.getByTestId('wbs-progress-t-root')).toHaveTextContent('25.00%');

    // Verify 1:1 row alignment & height between left tree and right Gantt
    const treePane = screen.getByTestId('wbs-tree-pane');
    const ganttPane = screen.getByTestId('gantt-scroll-container');
    expect(ganttPane.className).toContain('overflow-x-auto');

    const getRowIds = (root: HTMLElement) =>
      Array.from(root.querySelectorAll('[data-row-task-id]')).map((el) => ({
        id: el.getAttribute('data-row-task-id'),
        height: (el as HTMLElement).style.height,
      }));

    expect(getRowIds(treePane)).toEqual([
      { id: 't-root', height: '44px' },
      { id: 't-child-1', height: '44px' },
      { id: 't-child-2', height: '44px' },
    ]);
    expect(getRowIds(ganttPane)).toEqual(getRowIds(treePane));

    // Collapse parent row -> BOTH tree and Gantt drop children identically
    await user.click(screen.getByTestId('wbs-toggle-t-root'));
    expect(getRowIds(treePane)).toEqual([{ id: 't-root', height: '44px' }]);
    expect(getRowIds(ganttPane)).toEqual([{ id: 't-root', height: '44px' }]);

    // Expand again -> BOTH restore 3 aligned rows
    await user.click(screen.getByTestId('wbs-toggle-t-root'));
    expect(getRowIds(treePane)).toHaveLength(3);
    expect(getRowIds(ganttPane)).toEqual(getRowIds(treePane));
  });

  it('disables task and dependency delete buttons while saving to prevent duplicate DELETE on double-click', async () => {
    const user = userEvent.setup();
    const deleteCalls: string[] = [];
    let releaseTaskDelete!: () => void;
    let releaseDepDelete!: () => void;
    let tasks = [...TASKS];
    let dependencies = [{ id: 'd-1', predecessorId: 't-child-1', successorId: 't-child-2', type: 'FS' as const }];

    stubFetch(
      async ({ url, method }) => {
        if (url.endsWith('/api/v1/projects')) return jsonResponse({ items: [PROJECT] });
        if (url.endsWith('/api/v1/projects/p-1')) return jsonResponse(PROJECT);
        if (url.endsWith('/api/v1/projects/p-1/members')) {
          return jsonResponse({ projectVersion: 4, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] });
        }
        if (url.endsWith('/api/v1/projects/p-1/gates')) return jsonResponse({ projectVersion: 4, items: [] });
        if (url.endsWith('/api/v1/projects/p-1/wbs')) {
          return jsonResponse({ projectVersion: 4, tasks, dependencies, progress: 25 });
        }
        if (method === 'DELETE' && url.endsWith('/api/v1/projects/p-1/tasks/t-child-2')) {
          deleteCalls.push('DELETE task');
          await new Promise<void>((resolve) => {
            releaseTaskDelete = resolve;
          });
          tasks = tasks.filter((t) => t.id !== 't-child-2');
          return jsonResponse({ projectId: 'p-1', projectVersion: 5, result: null });
        }
        if (method === 'DELETE' && url.endsWith('/api/v1/projects/p-1/dependencies/d-1')) {
          deleteCalls.push('DELETE dep');
          await new Promise<void>((resolve) => {
            releaseDepDelete = resolve;
          });
          dependencies = [];
          return jsonResponse({ projectId: 'p-1', projectVersion: 5, result: null });
        }
        return undefined;
      },
      { users: [PM_USER] },
    );

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=wbs']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const depDeleteBtn = await screen.findByTestId('wbs-delete-dep-d-1');
    const taskDeleteBtn = screen.getByTestId('wbs-delete-t-child-2');

    // Double-click dependency delete -> disabled while saving, only 1 DELETE sent
    await user.dblClick(depDeleteBtn);
    expect(depDeleteBtn).toBeDisabled();
    expect(taskDeleteBtn).toBeDisabled();
    expect(deleteCalls).toEqual(['DELETE dep']);
    releaseDepDelete();
    await waitFor(() => expect(screen.queryByTestId('dep-row-d-1')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('wbs-delete-t-child-2')).toBeEnabled());

    // Double-click task delete -> disabled while saving, only 1 DELETE sent
    await user.click(screen.getByTestId('wbs-delete-t-child-2'));
    expect(screen.getByTestId('delete-task-name')).toHaveTextContent('시제품 제작');
    expect(deleteCalls).toEqual(['DELETE dep']);
    await user.dblClick(screen.getByTestId('confirm-delete-task-btn'));
    expect(screen.getByTestId('wbs-delete-t-child-2')).toBeDisabled();
    expect(deleteCalls).toEqual(['DELETE dep', 'DELETE task']);
    releaseTaskDelete();
    await waitFor(() => expect(screen.queryByTestId('wbs-tree-row-t-child-2')).not.toBeInTheDocument());
  });
});
