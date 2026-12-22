import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Project, User } from '../src/api/types';

const PM_USER: User = { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('409 STALE_VERSION conflict banner & manual reload recovery', () => {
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

    // Wait for all initial background fetches (/projects, /members, /audit, /links) to settle
    // before bumping serverVersion, preventing a late initial GET from overwriting v10 with v11.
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
});
