import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { getBusinessTodayIso } from '../src/api/dateUtils';
import { SessionProvider } from '../src/context/SessionContext';
import type { Approval, Gate, Project, Task, User } from '../src/api/types';

const USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Review fixes: race guards, REQUIRED_DELIVERABLE_MISSING deeplink, Approvals violation link, KST overdue filter', () => {
  it('F-W4-2: switching approvals A -> B clears detail/comment and discards late response for A', async () => {
    const user = userEvent.setup();
    let resolveDetailA!: (res: Response) => void;

    const approvalA: Approval = {
      id: 'app-a',
      projectId: 'p-1',
      projectVersion: 1,
      subjectRef: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'd-a', revisionId: 'r-a' },
      subjectTitle: '결재 A (지연)',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-22T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };
    const approvalB: Approval = {
      id: 'app-b',
      projectId: 'p-1',
      projectVersion: 2,
      subjectRef: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'd-b', revisionId: 'r-b' },
      subjectTitle: '결재 B (정상)',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-22T02:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: USERS }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(USERS[1]));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [] }));
      if (url.includes('/api/v1/approvals?box=mine')) {
        return Promise.resolve(jsonResponse({ items: [approvalA, approvalB] }));
      }
      if (url.endsWith('/api/v1/approvals/app-a')) {
        return new Promise<Response>((resolve) => {
          resolveDetailA = resolve;
        });
      }
      if (url.endsWith('/api/v1/approvals/app-b')) {
        return Promise.resolve(jsonResponse(approvalB));
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/approvals?box=mine']}>
        <SessionProvider initialLogin="qa">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const itemB = await screen.findByTestId('approval-item-app-b');
    await user.click(itemB);

    await waitFor(() => {
      expect(screen.getByTestId('approval-detail')).toHaveTextContent('결재 B (정상)');
    });

    // Late-arriving response for A must NOT overwrite B!
    resolveDetailA(jsonResponse(approvalA));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('approval-detail')).toHaveTextContent('결재 B (정상)');
    expect(screen.getByTestId('approval-detail')).not.toHaveTextContent('결재 A (지연)');
  });

  it('F-W4-4 & F-W4-5: REQUIRED_DELIVERABLE_MISSING filters by gateId without 404 /revisions call, and Approvals GATE_BLOCKED links to tickets', async () => {
    const user = userEvent.setup();
    const fetchedUrls: string[] = [];

    const project: Project = {
      id: 'p-1',
      code: 'NPD-001',
      name: '전동 구동 모듈',
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 0,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'PM',
      projectVersion: 3,
    };

    const gates: Gate[] = [
      {
        id: 'g-plan',
        seq: 1,
        stage: 'PLAN',
        status: 'OPEN',
        dueDate: '2027-02-01',
        activeRequestId: null,
        passedAt: null,
        baselineId: null,
        violations: [
          {
            code: 'REQUIRED_DELIVERABLE_MISSING',
            entityId: 'g-plan',
            message: 'PLAN 단계에 필수 산출물이 1개 이상 필요합니다.',
          },
        ],
      },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchedUrls.push(url);
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: USERS }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(USERS[0]));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [project] }));
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(project));
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(jsonResponse({ projectVersion: 3, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 3, items: gates }));
      if (url.endsWith('/api/v1/projects/p-1/deliverables')) {
        return Promise.resolve(jsonResponse({ projectVersion: 3, items: [] }));
      }
      return Promise.resolve(jsonResponse({ projectVersion: 3, items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=gates']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const missingLink = await screen.findByTestId('violation-deeplink-REQUIRED_DELIVERABLE_MISSING-g-plan');
    await user.click(missingLink);

    await screen.findByTestId('deliverables-tab');
    await waitFor(() => {
      expect(screen.getByTestId('deliverable-gate-filter')).toHaveValue('g-plan');
    });

    // Must NEVER call GET /deliverables/g-plan/revisions!
    expect(fetchedUrls.some((u) => u.includes('/deliverables/g-plan/revisions'))).toBe(false);
  });

  it('F-W4-6: getBusinessTodayIso uses Asia/Seoul and WBS overdue filter reveals overdue leaf inside collapsed parent', async () => {
    const user = userEvent.setup();

    // 2026-12-22 15:30 UTC is already 2026-12-23 00:30 in Asia/Seoul!
    expect(getBusinessTodayIso(new Date('2026-12-22T15:30:00Z'))).toBe('2026-12-23');

    const project: Project = {
      id: 'p-1',
      code: 'NPD-001',
      name: '전동 구동 모듈',
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 0,
      startDate: '2025-01-01',
      endDate: '2028-12-31',
      myRole: 'PM',
      projectVersion: 2,
    };

    const tasks: Task[] = [
      {
        id: 't-parent',
        parentId: null,
        title: '접힌 그룹 작업',
        sortNo: 10,
        assigneeId: null,
        startDate: '2025-01-01',
        endDate: '2028-06-01',
        weight: 1,
        progress: 0,
        isLeaf: false,
      },
      {
        id: 't-overdue',
        parentId: 't-parent',
        title: '지연된 하위 리프',
        sortNo: 10,
        assigneeId: 'u-pm',
        startDate: '2025-01-01',
        endDate: '2025-01-15',
        weight: 1,
        progress: 20,
        isLeaf: true,
      },
      {
        id: 't-future',
        parentId: 't-parent',
        title: '미래 정상 리프',
        sortNo: 20,
        assigneeId: 'u-pm',
        startDate: '2028-01-01',
        endDate: '2028-06-01',
        weight: 1,
        progress: 0,
        isLeaf: true,
      },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: USERS }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(USERS[0]));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [project] }));
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(project));
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(jsonResponse({ projectVersion: 2, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 2, items: [] }));
      if (url.endsWith('/api/v1/projects/p-1/wbs')) {
        return Promise.resolve(jsonResponse({ projectVersion: 2, tasks, dependencies: [], progress: 10 }));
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

    await screen.findByTestId('wbs-tree-row-t-overdue');

    // Collapse parent -> hides both children
    await user.click(screen.getByTestId('wbs-toggle-t-parent'));
    expect(screen.queryByTestId('wbs-tree-row-t-overdue')).not.toBeInTheDocument();

    // Turn on overdue filter -> reveals overdue leaf inside collapsed parent (and hides non-overdue future leaf)
    await user.click(screen.getByLabelText('지연 작업만 보기'));
    expect(screen.getByTestId('wbs-tree-row-t-overdue')).toBeInTheDocument();
    expect(screen.queryByTestId('wbs-tree-row-t-future')).not.toBeInTheDocument();
  });

  it('F-W4-5: ApprovalsPage 409 GATE_BLOCKED banner violation deep-links directly to project tickets tab', async () => {
    const user = userEvent.setup();

    const gateApproval: Approval = {
      id: 'app-gate-1',
      projectId: 'p-1',
      projectVersion: 9,
      subjectRef: { module: 'PMS', entityType: 'GATE', entityId: 'g-plan', revisionId: null },
      subjectTitle: 'PLAN 게이트 통과',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-22T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };

    const project: Project = {
      id: 'p-1',
      code: 'NPD-001',
      name: '전동 구동 모듈',
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 0,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'APPROVER',
      projectVersion: 9,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: USERS }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(USERS[1]));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [project] }));
      if (url.includes('/api/v1/approvals?box=mine')) return Promise.resolve(jsonResponse({ items: [gateApproval] }));
      if (url.endsWith('/api/v1/approvals/app-gate-1') && method === 'GET') return Promise.resolve(jsonResponse(gateApproval));
      if (url.endsWith('/api/v1/approvals/app-gate-1/approve') && method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              code: 'GATE_BLOCKED',
              message: '게이트 통과 조건을 충족하지 못했습니다.',
              traceId: 'trace-gb',
              violations: [
                {
                  code: 'BLOCKING_TICKET_OPEN',
                  entityId: 'ticket-99',
                  message: "차단 이슈 '모터 발열'이 해결되지 않았습니다.",
                },
              ],
            },
            409,
          ),
        );
      }
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(project));
      if (url.endsWith('/api/v1/projects/p-1/members')) return Promise.resolve(jsonResponse({ projectVersion: 9, items: [] }));
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 9, items: [] }));
      if (url.includes('/api/v1/projects/p-1/tickets')) {
        return Promise.resolve(
          jsonResponse({
            projectVersion: 9,
            items: [
              {
                id: 'ticket-99',
                kind: 'ISSUE',
                gateId: null,
                title: '모터 발열',
                description: null,
                ownerId: 'u-pm',
                severity: 'HIGH',
                blocking: true,
                dueDate: null,
                probability: null,
                impact: null,
                score: null,
                status: 'OPEN',
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/approvals?box=mine']}>
        <SessionProvider initialLogin="qa">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const approveBtn = await screen.findByTestId('approve-approval-btn');
    await user.click(approveBtn);

    const violationBtn = await screen.findByTestId('banner-violation-link-BLOCKING_TICKET_OPEN-ticket-99');
    await user.click(violationBtn);

    await waitFor(() => {
      expect(screen.getByTestId('tickets-panel')).toBeInTheDocument();
      expect(screen.getByTestId('ticket-row-ticket-99')).toBeInTheDocument();
    });
  });
});
