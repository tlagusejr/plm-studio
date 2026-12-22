import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Project, Task, User } from '../src/api/types';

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('WBS tree & read-only Gantt 1:1 row alignment and rollup', () => {
  it('renders identical row order & 44px row heights in tree and Gantt, updating 1:1 on collapse/expand', async () => {
    const user = userEvent.setup();

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: [PM_USER] }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(PM_USER));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [PROJECT] }));
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(PROJECT));
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(jsonResponse({ projectVersion: 4, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 4, items: [] }));
      if (url.endsWith('/api/v1/projects/p-1/wbs')) {
        return Promise.resolve(
          jsonResponse({
            projectVersion: 4,
            tasks: TASKS,
            dependencies: [{ id: 'd-1', predecessorId: 't-child-1', successorId: 't-child-2', type: 'FS' }],
            progress: 25,
          }),
        );
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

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
});
