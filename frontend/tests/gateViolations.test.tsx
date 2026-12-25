import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Deliverable, Gate, Project, Ticket, User } from '../src/api/types';
import { jsonResponse, stubFetch } from './httpMocks';

const PM_USER: User = { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' };

const PROJECT: Project = {
  id: 'p-1',
  code: 'NPD-001',
  name: '전동 구동 모듈',
  ownerId: 'u-pm',
  status: 'ACTIVE',
  currentStage: 'DESIGN',
  progress: 50,
  startDate: '2027-01-01',
  endDate: '2027-06-30',
  myRole: 'PM',
  projectVersion: 8,
};

const GATES: Gate[] = [
  {
    id: 'g-plan',
    seq: 1,
    stage: 'PLAN',
    status: 'PASSED',
    dueDate: '2027-02-15',
    activeRequestId: null,
    passedAt: '2027-01-20T05:00:00Z',
    baselineId: 'base-uuid-9999',
    violations: [],
  },
  {
    id: 'g-design',
    seq: 2,
    stage: 'DESIGN',
    status: 'OPEN',
    dueDate: '2027-04-01',
    activeRequestId: null,
    passedAt: null,
    baselineId: null,
    violations: [
      {
        code: 'DELIVERABLE_NOT_APPROVED',
        entityId: 'deliv-1',
        message: "'설계 사양서'가 아직 승인되지 않았습니다.",
      },
      {
        code: 'BLOCKING_TICKET_OPEN',
        entityId: 'ticket-1',
        message: "차단 이슈 '모터 발열'이 해결되지 않았습니다.",
      },
    ],
  },
];

const DELIVERABLES: Deliverable[] = [
  {
    id: 'deliv-1',
    gateId: 'g-design',
    title: '설계 사양서',
    ownerId: 'u-pm',
    required: true,
    currentRevision: null,
    activeRequestId: null,
  },
];

const TICKETS: Ticket[] = [
  {
    id: 'ticket-1',
    kind: 'ISSUE',
    gateId: 'g-design',
    title: '모터 발열',
    description: '연속 운전 90도 초과',
    ownerId: 'u-pm',
    severity: 'HIGH',
    blocking: true,
    dueDate: '2027-03-01',
    probability: null,
    impact: null,
    score: null,
    status: 'OPEN',
  },
];

describe('Gate violations deep links and PASSED baseline snapshot badge', () => {
  it('shows baselineId on PASSED gate and navigates violation links to deliverables and tickets tabs', async () => {
    const user = userEvent.setup();

    stubFetch(
      ({ url }) => {
        if (url.endsWith('/api/v1/projects')) return jsonResponse({ items: [PROJECT] });
        if (url.endsWith('/api/v1/projects/p-1')) return jsonResponse(PROJECT);
        if (url.endsWith('/api/v1/projects/p-1/members')) {
          return jsonResponse({ projectVersion: 8, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] });
        }
        if (url.endsWith('/api/v1/projects/p-1/gates')) return jsonResponse({ projectVersion: 8, items: GATES });
        if (url.endsWith('/api/v1/projects/p-1/deliverables')) {
          return jsonResponse({ projectVersion: 8, items: DELIVERABLES });
        }
        if (url.includes('/deliverables/deliv-1/revisions')) {
          return jsonResponse({ projectVersion: 8, items: [] });
        }
        if (url.includes('/api/v1/projects/p-1/tickets')) {
          return jsonResponse({ projectVersion: 8, items: TICKETS });
        }
        return undefined;
      },
      { users: [PM_USER], fallback: () => jsonResponse({ projectVersion: 8, items: [] }) },
    );

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=gates']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    // PASSED gate shows baselineId snapshot badge
    const baselineBox = await screen.findByTestId('gate-baseline-PLAN');
    expect(baselineBox).toHaveTextContent('base-uuid-9999');

    // Click DELIVERABLE_NOT_APPROVED violation -> navigates to deliverables tab with highlighted row
    await user.click(screen.getByTestId('violation-deeplink-DELIVERABLE_NOT_APPROVED-deliv-1'));
    await waitFor(() => {
      expect(screen.getByTestId('deliverables-tab')).toBeInTheDocument();
      expect(screen.getByTestId('deliverable-row-deliv-1')).toBeInTheDocument();
    });

    // Switch back to gates and click BLOCKING_TICKET_OPEN -> navigates to tickets tab
    await user.click(screen.getByTestId('project-tab-gates'));
    await screen.findByTestId('violation-deeplink-BLOCKING_TICKET_OPEN-ticket-1');
    await user.click(screen.getByTestId('violation-deeplink-BLOCKING_TICKET_OPEN-ticket-1'));

    await waitFor(() => {
      expect(screen.getByTestId('tickets-panel')).toBeInTheDocument();
      expect(screen.getByTestId('ticket-row-ticket-1')).toBeInTheDocument();
    });
  });
});
