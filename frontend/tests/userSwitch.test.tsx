import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Dashboard, User } from '../src/api/types';
import { jsonResponse, stubFetch } from './httpMocks';

const DEMO_USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
];

describe('Demo user switch & AbortController + epoch stale response discard', () => {
  it('signals abort AND genuinely discards a late-resolved previous-user response via sessionEpoch', async () => {
    const user = userEvent.setup();
    let resolveSlowPmDashboard!: (res: Response) => void;
    let pmSignalAborted = false;

    const pmDashboard: Dashboard = {
      activeCount: 99,
      overdueTaskCount: 5,
      blockingCount: 4,
      pendingMyCount: 55,
      projects: [],
    };
    const qaDashboard: Dashboard = {
      activeCount: 2,
      overdueTaskCount: 0,
      blockingCount: 1,
      pendingMyCount: 7,
      projects: [],
    };

    stubFetch(
      ({ pathname, demoUser, signal }) => {
        if (pathname === '/api/v1/dashboard') {
          if (demoUser === 'pm') {
            // Intentionally keep the Promise unsettled on abort (only record pmSignalAborted)
            // so we can resolve it AFTER QA renders and truly exercise the sessionEpoch discard path!
            return new Promise<Response>((resolve) => {
              resolveSlowPmDashboard = resolve;
              signal?.addEventListener('abort', () => {
                pmSignalAborted = true;
              });
            });
          }
          return jsonResponse(qaDashboard);
        }
        return undefined;
      },
      { users: DEMO_USERS, emptyProjects: true },
    );

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const selector = await screen.findByTestId('demo-user-select');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /이품질 QA/ })).toBeInTheDocument();
    });

    // Switch user pm -> qa while PM's dashboard promise is still pending
    await user.selectOptions(selector, 'qa');
    expect(pmSignalAborted).toBe(true);

    // Wait for QA's dashboard to completely finish rendering first
    await waitFor(() => {
      expect(screen.getByText(/내 대시보드 — 이품질 QA/)).toBeInTheDocument();
      expect(screen.getByTestId('kpi-pending-approvals')).toHaveTextContent('7');
      expect(screen.getByTestId('kpi-active-projects')).toHaveTextContent('2');
    });

    // NOW resolve the still-unsettled old PM response late!
    resolveSlowPmDashboard(jsonResponse(pmDashboard));

    // Flush microtasks/renders and confirm stale PM data (99 / 55) was discarded by sessionEpoch guard
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('kpi-active-projects')).toHaveTextContent('2');
    expect(screen.getByTestId('kpi-pending-approvals')).toHaveTextContent('7');
    expect(screen.queryByText('99')).not.toBeInTheDocument();
  });

  it('closes an open modal immediately when switching demo user', async () => {
    const user = userEvent.setup();

    stubFetch(() => undefined, { users: DEMO_USERS });

    render(
      <MemoryRouter initialEntries={['/projects']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const openBtn = await screen.findByTestId('open-create-project-btn');
    await user.click(openBtn);
    expect(screen.getByTestId('create-project-modal')).toBeInTheDocument();

    const selector = screen.getByTestId('demo-user-select');
    await user.selectOptions(selector, 'qa');

    await waitFor(() => {
      expect(screen.queryByTestId('create-project-modal')).not.toBeInTheDocument();
    });
  });
});
