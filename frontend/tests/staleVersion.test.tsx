import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Deliverable, Gate, Project, User } from '../src/api/types';

const PM_USER: User = { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('409 STALE_VERSION conflict banner, snapshot If-Match integrity & manual reload recovery', () => {
  it('does NOT auto-retry on 409 STALE_VERSION and updates If-Match after user clicks reload', async () => {
    const user = userEvent.setup();
    let serverVersion = 10;
    let projectName = '전동 구동 모듈';
    const patchHeaders: string[] = [];

    const makeProject = (): Project => ({
      id: 'p-1',
      code: 'NPD-001',
      name: projectName,
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 25,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'PM',
      projectVersion: serverVersion,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: [PM_USER] }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(PM_USER));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [makeProject()] }));
      if (url.endsWith('/api/v1/projects/p-1') && method === 'GET') {
        return Promise.resolve(jsonResponse(makeProject()));
      }
      if (url.endsWith('/api/v1/projects/p-1') && method === 'PATCH') {
        const ifMatch = new Headers(init?.headers).get('If-Match') ?? '';
        patchHeaders.push(ifMatch);
        if (ifMatch !== `"${serverVersion}"`) {
          return Promise.resolve(
            jsonResponse(
              {
                code: 'STALE_VERSION',
                message: '다른 사용자가 먼저 변경했습니다. 새로고침 후 다시 시도하세요.',
                traceId: 'trace-stale-409',
                violations: [],
              },
              409,
            ),
          );
        }
        serverVersion += 1;
        projectName = JSON.parse(String(init?.body)).name;
        return Promise.resolve(
          jsonResponse({ projectId: 'p-1', projectVersion: serverVersion, result: makeProject() }),
        );
      }
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(
          jsonResponse({ projectVersion: serverVersion, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }),
        );
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: serverVersion, items: [] }));
      if (url.endsWith('/api/v1/projects/p-1/audit')) return Promise.resolve(jsonResponse({ projectVersion: serverVersion, items: [] }));
      if (url.endsWith('/api/v1/projects/p-1/links')) return Promise.resolve(jsonResponse({ projectVersion: serverVersion, items: [] }));
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=overview']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const nameInput = await screen.findByTestId('overview-project-name');
    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v10');

    await waitFor(() => {
      expect(screen.getByTestId('member-row-u-pm')).toHaveTextContent('박프로 PM');
      expect(screen.getByText('감사 기록이 없습니다.')).toBeInTheDocument();
      expect(screen.getByText('연결된 PDM 항목이 없습니다.')).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /NPD-001/ })).toBeInTheDocument();
    });

    // Simulate another user bumping version on the server to 11
    serverVersion = 11;

    await user.clear(nameInput);
    await user.type(nameInput, '동시 수정 이름');
    await user.click(screen.getByTestId('save-project-meta-btn'));

    // Conflict banner appears, NO auto-retry (only 1 PATCH sent with "10")
    const banner = await screen.findByTestId('stale-version-banner');
    expect(banner).toHaveTextContent('409 STALE_VERSION');
    expect(banner).toHaveTextContent('trace-stale-409');
    expect(patchHeaders).toEqual(['"10"']);

    // Click manual reload button
    await user.click(screen.getByTestId('stale-reload-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('project-header-version')).toHaveTextContent('v11');
      expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    });

    // Now edit & save again -> sends If-Match: "11" and succeeds (v12)
    await user.clear(screen.getByTestId('overview-project-name'));
    await user.type(screen.getByTestId('overview-project-name'), '재조회 후 저장 성공');
    await user.click(screen.getByTestId('save-project-meta-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('project-header-version')).toHaveTextContent('v12');
    });
    expect(patchHeaders).toEqual(['"10"', '"11"']);
  });

  it('Counter-example 1: auxiliary GET /audit returning v11 does NOT bump OverviewTab If-Match ("10") or erase user input', async () => {
    const user = userEvent.setup();
    let serverName = '전동 구동 모듈 (B가 수정함)';
    let serverVersion = 11;
    const patchHeaders: string[] = [];

    const initialProjectV10: Project = {
      id: 'p-1',
      code: 'NPD-001',
      name: '전동 구동 모듈',
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 25,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'PM',
      projectVersion: 10,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: [PM_USER] }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(PM_USER));
      if (url.endsWith('/api/v1/projects')) {
        // Even if listProjects returns v11, it must NOT overwrite OverviewTab's v10 snapshot
        return Promise.resolve(jsonResponse({ items: [{ ...initialProjectV10, name: serverName, projectVersion: 11 }] }));
      }
      if (url.endsWith('/api/v1/projects/p-1') && method === 'GET') {
        return Promise.resolve(jsonResponse(initialProjectV10));
      }
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(
          jsonResponse({ projectVersion: 10, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }),
        );
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) {
        return Promise.resolve(jsonResponse({ projectVersion: 10, items: [] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/audit')) {
        // Auxiliary GET /audit observes v11 after user B renamed the project!
        return Promise.resolve(jsonResponse({ projectVersion: 11, items: [] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/links')) {
        return Promise.resolve(jsonResponse({ projectVersion: 11, items: [] }));
      }
      if (url.endsWith('/api/v1/projects/p-1') && method === 'PATCH') {
        const ifMatch = new Headers(init?.headers).get('If-Match') ?? '';
        patchHeaders.push(ifMatch);
        if (ifMatch !== `"${serverVersion}"`) {
          return Promise.resolve(
            jsonResponse(
              {
                code: 'STALE_VERSION',
                message: '다른 사용자가 먼저 변경했습니다.',
                traceId: 'trace-ce1',
                violations: [],
              },
              409,
            ),
          );
        }
        serverName = JSON.parse(String(init?.body)).name;
        serverVersion += 1;
        return Promise.resolve(
          jsonResponse({
            projectId: 'p-1',
            projectVersion: serverVersion,
            result: { ...initialProjectV10, name: serverName, projectVersion: serverVersion },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=overview']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const endDateInput = await screen.findByTestId('overview-end-date');

    // Non-destructive remote update banner appears because /audit saw v11 while page holds v10
    await screen.findByTestId('remote-update-banner');
    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v10');

    // User A modifies endDate and saves -> MUST send If-Match: "10" and get 409, preserving B's rename
    await user.clear(endDateInput);
    await user.type(endDateInput, '2027-07-31');
    await user.click(screen.getByTestId('save-project-meta-btn'));

    const conflictBanner = await screen.findByTestId('stale-version-banner');
    expect(conflictBanner).toHaveTextContent('409 STALE_VERSION');
    expect(patchHeaders).toEqual(['"10"']);
    expect(serverName).toBe('전동 구동 모듈 (B가 수정함)');
  });

  it('Counter-example 2: GET /revisions returning v11 does NOT bump DeliverablesTab slot PATCH If-Match ("10")', async () => {
    const user = userEvent.setup();
    const patchHeaders: string[] = [];

    const projectV10: Project = {
      id: 'p-1',
      code: 'NPD-001',
      name: '전동 구동 모듈',
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 25,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'PM',
      projectVersion: 10,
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
        violations: [],
      },
    ];

    const deliverablesV10: Deliverable[] = [
      { id: 'd-1', gateId: 'g-plan', title: '요구사항서', ownerId: 'u-pm', required: true, currentRevision: null, activeRequestId: null },
      { id: 'd-2', gateId: 'g-plan', title: '시험계획서', ownerId: 'u-pm', required: false, currentRevision: null, activeRequestId: null },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: [PM_USER] }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(PM_USER));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [projectV10] }));
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(projectV10));
      if (url.endsWith('/api/v1/projects/p-1/members')) {
        return Promise.resolve(
          jsonResponse({ projectVersion: 10, items: [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }] }),
        );
      }
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 10, items: gates }));
      if (url.endsWith('/api/v1/projects/p-1/deliverables') && method === 'GET') {
        return Promise.resolve(jsonResponse({ projectVersion: 10, items: deliverablesV10 }));
      }
      if (url.endsWith('/api/v1/projects/p-1/deliverables/d-1/revisions')) {
        return Promise.resolve(jsonResponse({ projectVersion: 10, items: [] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/deliverables/d-2/revisions')) {
        // Clicking row d-2 observes server v11 from an auxiliary GET /revisions!
        return Promise.resolve(jsonResponse({ projectVersion: 11, items: [] }));
      }
      if (url.endsWith('/api/v1/projects/p-1/deliverables/d-1') && method === 'PATCH') {
        const ifMatch = new Headers(init?.headers).get('If-Match') ?? '';
        patchHeaders.push(ifMatch);
        return Promise.resolve(
          jsonResponse(
            {
              code: 'STALE_VERSION',
              message: '다른 사용자가 먼저 변경했습니다.',
              traceId: 'trace-ce2',
              violations: [],
            },
            409,
          ),
        );
      }
      return Promise.resolve(jsonResponse({ items: [] }));
    });

    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=deliverables']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    await screen.findByTestId('deliverable-row-d-1');

    // Click row d-2 -> triggers GET /deliverables/d-2/revisions returning v11
    await user.click(screen.getByTestId('deliverable-row-d-2'));
    await screen.findByTestId('remote-update-banner');

    // Open edit modal on stale v10 slot d-1 and save -> MUST send If-Match: "10" (NOT "11"!)
    await user.click(screen.getByTestId('edit-deliverable-btn-d-1'));
    const titleInput = await screen.findByTestId('slot-title-input');
    await user.clear(titleInput);
    await user.type(titleInput, '요구사항서 수정');
    await user.click(screen.getByTestId('save-slot-btn'));

    await waitFor(() => {
      expect(patchHeaders).toEqual(['"10"']);
    });
    const modal = screen.getByTestId('deliverable-slot-modal');
    expect(await within(modal).findByTestId('stale-version-banner')).toBeInTheDocument();
  });
});
