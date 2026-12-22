import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Dashboard, User } from '../src/api/types';

const DEMO_USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const demoUser = headers.get('X-Demo-User');

      if (url.endsWith('/api/v1/demo/users')) {
        return Promise.resolve(jsonResponse({ items: DEMO_USERS }));
      }
      if (url.endsWith('/api/v1/me')) {
        const found = DEMO_USERS.find((u) => u.login === demoUser) ?? DEMO_USERS[0];
        return Promise.resolve(jsonResponse(found));
      }
      if (url.endsWith('/api/v1/projects')) {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      if (url.endsWith('/api/v1/dashboard')) {
        if (demoUser === 'pm') {
          // Intentionally keep the Promise unsettled on abort (only record pmSignalAborted)
          // so we can resolve it AFTER QA renders and truly exercise the sessionEpoch discard path!
          return new Promise<Response>((resolve) => {
            resolveSlowPmDashboard = resolve;
            init?.signal?.addEventListener('abort', () => {
              pmSignalAborted = true;
            });
          });
        }
        return Promise.resolve(jsonResponse(qaDashboard));
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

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

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const demoUser = headers.get('X-Demo-User');
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: DEMO_USERS }));
      if (url.endsWith('/api/v1/me')) {
        return Promise.resolve(jsonResponse(DEMO_USERS.find((u) => u.login === demoUser) ?? DEMO_USERS[0]));
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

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
