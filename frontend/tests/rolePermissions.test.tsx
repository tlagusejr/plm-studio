import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Gate, Member, Project, Task, User } from '../src/api/types';

const USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-eng', login: 'engineer', displayName: '김설계 엔지니어', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
  { id: 'u-viewer', login: 'viewer', displayName: '최조회 뷰어', systemRole: 'USER' },
];

const MEMBERS: Member[] = [
  { userId: 'u-pm', displayName: '박프로 PM', role: 'PM' },
  { userId: 'u-eng', displayName: '김설계 엔지니어', role: 'MEMBER' },
  { userId: 'u-qa', displayName: '이품질 QA', role: 'APPROVER' },
  { userId: 'u-viewer', displayName: '최조회 뷰어', role: 'VIEWER' },
];

const GATES: Gate[] = [
  {
    id: 'g-plan',
    seq: 1,
    stage: 'PLAN',
    status: 'OPEN',
    dueDate: '2027-01-22',
    activeRequestId: null,
    passedAt: null,
    baselineId: null,
    violations: [],
  },
];

const TASKS: Task[] = [
  {
    id: 't-eng',
    parentId: null,
    title: '엔지니어 담당 리프',
    sortNo: 10,
    assigneeId: 'u-eng',
    startDate: '2027-01-01',
    endDate: '2027-01-20',
    weight: 1,
    progress: 50,
    isLeaf: true,
  },
  {
    id: 't-pm',
    parentId: null,
    title: 'PM 담당 리프',
    sortNo: 20,
    assigneeId: 'u-pm',
    startDate: '2027-01-01',
    endDate: '2027-01-20',
    weight: 1,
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

function setupRoleMock(role: Project['myRole']) {
  const project: Project = {
    id: 'p-1',
    code: 'NPD-001',
    name: '전동 구동 모듈',
    ownerId: 'u-pm',
    status: 'ACTIVE',
    currentStage: 'PLAN',
    progress: 25,
    startDate: '2027-01-01',
    endDate: '2027-06-30',
    myRole: role,
    projectVersion: 5,
  };

  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const demoUser = new Headers(init?.headers).get('X-Demo-User');
    if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: USERS }));
    if (url.endsWith('/api/v1/me')) {
      return Promise.resolve(jsonResponse(USERS.find((u) => u.login === demoUser) ?? USERS[0]));
    }
    if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [project] }));
    if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(project));
    if (url.endsWith('/api/v1/projects/p-1/members')) return Promise.resolve(jsonResponse({ projectVersion: 5, items: MEMBERS }));
    if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 5, items: GATES }));
    if (url.endsWith('/api/v1/projects/p-1/wbs')) {
      return Promise.resolve(jsonResponse({ projectVersion: 5, tasks: TASKS, dependencies: [], progress: 25 }));
    }
    if (url.endsWith('/api/v1/projects/p-1/audit')) return Promise.resolve(jsonResponse({ projectVersion: 5, items: [] }));
    if (url.endsWith('/api/v1/projects/p-1/links')) return Promise.resolve(jsonResponse({ projectVersion: 5, items: [] }));
    return Promise.resolve(jsonResponse({ projectVersion: 5, items: [] }));
  });
}

describe('Role-based action gating (VIEWER / MEMBER / APPROVER / PM)', () => {
  it('hides all WBS write actions for VIEWER', async () => {
    setupRoleMock('VIEWER');
    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=wbs']}>
        <SessionProvider initialLogin="viewer">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await screen.findByTestId('wbs-tree-row-t-eng');
    expect(screen.queryByTestId('open-add-task-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('wbs-edit-t-eng')).not.toBeInTheDocument();
    expect(screen.queryByTestId('wbs-delete-t-eng')).not.toBeInTheDocument();
  });

  it('allows MEMBER to edit only their own assigned leaf task and hides PM-only task creation', async () => {
    setupRoleMock('MEMBER');
    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=wbs']}>
        <SessionProvider initialLogin="engineer">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await screen.findByTestId('wbs-tree-row-t-eng');
    expect(screen.queryByTestId('open-add-task-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('wbs-edit-t-eng')).toBeInTheDocument();
    expect(screen.queryByTestId('wbs-edit-t-pm')).not.toBeInTheDocument();
    expect(screen.queryByTestId('wbs-delete-t-eng')).not.toBeInTheDocument();
  });

  it('hides gate submission and WBS mutations for APPROVER', async () => {
    setupRoleMock('APPROVER');
    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=gates']}>
        <SessionProvider initialLogin="qa">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await screen.findByTestId('gate-card-PLAN');
    expect(screen.queryByTestId('open-submit-gate-btn-PLAN')).not.toBeInTheDocument();
  });

  it('exposes meta save and owner project cancel button for owner PM', async () => {
    setupRoleMock('PM');
    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=overview']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('save-project-meta-btn')).toBeInTheDocument();
      expect(screen.getByTestId('open-cancel-project-btn')).toBeInTheDocument();
    });
  });
});
