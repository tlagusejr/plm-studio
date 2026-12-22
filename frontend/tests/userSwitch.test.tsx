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

describe('Demo user switch & AbortController stale response discard', () => {
  it('aborts in-flight requests, discards late response from previous user, closes modals, and reloads', async () => {
    const user = userEvent.setup();
    let resolveSlowPmDashboard!: (res: Response) => void;
    let pmSignalAborted = false;

    const pmDashboard: Dashboard = {
      activeCount: 99,
      overdueTaskCount: 5,
      blockingCount: 4,
      pendingMyCount: 0,
      projects: [],
    };
    const qaDashboard: Dashboard = {
      activeCount: 2,
      overdueTaskCount: 0,
      blockingCount: 1,
      pendingMyCount: 7,
      projects: [],
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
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
          return new Promise<Response>((resolve, reject) => {
            resolveSlowPmDashboard = resolve;
            init?.signal?.addEventListener('abort', () => {
              pmSignalAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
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

    // Wait for demo user dropdown to be populated
    const selector = await screen.findByTestId('demo-user-select');
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /이품질 QA/ })).toBeInTheDocument();
    });

    // Switch user from pm -> qa while pm's dashboard request is still pending
    await user.selectOptions(selector, 'qa');

    expect(pmSignalAborted).toBe(true);

    // Even if the old pm promise somehow tried to resolve late, QA's dashboard must stay rendered
    resolveSlowPmDashboard?.(jsonResponse(pmDashboard));

    await waitFor(() => {
      expect(screen.getByText(/내 대시보드 — 이품질 QA/)).toBeInTheDocument();
      expect(screen.getByTestId('kpi-pending-approvals')).toHaveTextContent('7');
    });

    // Verify stale PM data (99) did NOT overwrite QA data (2)
    expect(screen.getByTestId('kpi-active-projects')).toHaveTextContent('2');
    expect(fetchMock).toHaveBeenCalled();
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
