import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { PdmRole, Project } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { OverviewTab } from '../../src/features/pms/projects/OverviewTab';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope, renderWithProviders } from './testUtils';

const MEMBERS = [
  { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
  { userId: 'u-director', displayName: '정임원', role: 'EDITOR' },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
];

const INELIGIBLE = () => apiErrorResponse(400, 'INVALID_INPUT', '이 범위의 활성 멤버가 아닙니다.');

function openPart(login: string, myRole: PdmRole, reject = false, rejection = INELIGIBLE) {
  const state = { ownerId: 'u-engineer', version: 5, puts: [] as unknown[], scopeLoads: 0 };
  installMockFetch((req) => {
    const base = '/api/v1/pdm/scopes/scope-1';
    const part = makePart({ id: 'part-1', ownerId: state.ownerId });
    if (req.pathname === '/api/v1/pdm/scopes') {
      state.scopeLoads += 1;
      return jsonResponse({ items: [makeScope({ id: 'scope-1', myRole, ownerId: 'u-pm' })] });
    }
    if (req.pathname === `${base}/members`) return jsonResponse({ scopeVersion: state.version, items: MEMBERS });
    if (req.pathname === `${base}/parts`) return jsonResponse({ scopeVersion: state.version, items: [part] });
    if (req.pathname === `${base}/parts/part-1`) return jsonResponse({ scopeVersion: state.version, item: part });
    if (req.pathname === `${base}/parts/part-1/revisions`) return jsonResponse({ scopeVersion: state.version, items: [part.revision] });
    if (req.pathname === `${base}/owners/PART/part-1` && req.method === 'PUT') {
      state.puts.push([req.headers.get('If-Match'), req.body]);
      if (reject) return rejection();
      state.ownerId = req.body.ownerId;
      state.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { entityType: 'PART', entityId: 'part-1', ownerId: state.ownerId } });
    }
    return undefined;
  });
  renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1&part=part-1'], login });
  return state;
}

describe('소유자 변경', () => {
  it('MANAGER가 남의 품목을 편집 역할 멤버에게 넘긴다', async () => {
    const state = openPart('pm', 'MANAGER');
    const user = userEvent.setup();
    const detail = await screen.findByTestId('pdm-part-detail');
    await user.click(await within(detail).findByTestId('pdm-owner-change-btn'));
    const modal = await screen.findByTestId('pdm-owner-change-modal');
    const select = await within(modal).findByTestId('pdm-owner-change-select');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(3));
    // 현재 소유자와 편집 권한이 없는 멤버는 고를 수 없다.
    expect(within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'u-pm', 'u-director']);
    expect(within(modal).getByTestId('pdm-owner-change-submit')).toBeDisabled();
    await user.selectOptions(select, 'u-director');
    await user.click(within(modal).getByTestId('pdm-owner-change-submit'));

    await waitFor(() => expect(screen.queryByTestId('pdm-owner-change-modal')).not.toBeInTheDocument());
    expect(state.puts).toEqual([['"5"', { ownerId: 'u-director' }]]);
    await waitFor(() => expect(within(detail).getByText(/소유자 정임원/)).toBeInTheDocument());
  });

  it('범위 소유자는 멤버 창 안에서 MANAGER에게만 넘긴다', async () => {
    const puts: unknown[] = [];
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' })] });
      if (req.pathname === `${base}/members`) {
        return jsonResponse({ scopeVersion: 5, items: [...MEMBERS, { userId: 'u-viewer', displayName: '최관리', role: 'MANAGER' }] });
      }
      if (req.pathname === `${base}/parts`) return jsonResponse({ scopeVersion: 5, items: [] });
      if (req.pathname === `${base}/owners/SCOPE/scope-1`) {
        puts.push([req.headers.get('If-Match'), req.body]);
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: { entityType: 'SCOPE', entityId: 'scope-1', ownerId: 'u-viewer' } });
      }
      return undefined;
    });
    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
    await user.click(await screen.findByTestId('pdm-owner-change-btn'));
    const panel = await screen.findByTestId('pdm-owner-change-panel');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await waitFor(() => expect(within(panel).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'u-viewer']));
    await user.selectOptions(within(panel).getByTestId('pdm-owner-change-select'), 'u-viewer');
    await user.click(within(panel).getByTestId('pdm-owner-change-submit'));
    await waitFor(() => expect(puts).toEqual([['"5"', { ownerId: 'u-viewer' }]]));
    await waitFor(() => expect(screen.queryByTestId('pdm-owner-change-panel')).not.toBeInTheDocument());
  });

  it('현재 소유자는 편집 역할이면 직접 넘길 수 있다', async () => {
    openPart('engineer', 'EDITOR');
    expect(await screen.findByTestId('pdm-owner-change-btn')).toBeEnabled();
  });

  it('소유자가 아닌 편집자에게는 버튼을 보이지 않는다', async () => {
    openPart('director', 'EDITOR');
    await screen.findByTestId('pdm-part-readonly-reason');
    expect(screen.queryByTestId('pdm-owner-change-btn')).not.toBeInTheDocument();
  });

  it('거절되면 창을 닫지 않고 이유를 보여 준다', async () => {
    openPart('pm', 'MANAGER', true);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-owner-change-btn'));
    const modal = await screen.findByTestId('pdm-owner-change-modal');
    await waitFor(() => expect(within(modal).getByRole('option', { name: /정임원/ })).toBeInTheDocument());
    await user.selectOptions(within(modal).getByTestId('pdm-owner-change-select'), 'u-director');
    await user.click(within(modal).getByTestId('pdm-owner-change-submit'));
    expect(await within(modal).findByTestId('api-error-banner')).toHaveTextContent('이 범위의 활성 멤버가 아닙니다.');
  });

  it('규칙이 바뀐 뒤 403이면 창을 닫지 않고 이유를 보여 준다', async () => {
    const reason = '이 범위에서는 MANAGER만 소유자를 바꿀 수 있습니다.';
    const state = openPart('engineer', 'EDITOR', true, () => apiErrorResponse(403, 'FORBIDDEN', reason));
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-owner-change-btn'));
    const modal = await screen.findByTestId('pdm-owner-change-modal');
    await waitFor(() => expect(within(modal).getByRole('option', { name: /정임원/ })).toBeInTheDocument());
    await user.selectOptions(within(modal).getByTestId('pdm-owner-change-select'), 'u-director');
    const loads = state.scopeLoads;
    await user.click(within(modal).getByTestId('pdm-owner-change-submit'));
    expect(await within(modal).findByTestId('api-error-banner')).toHaveTextContent(reason);
    // 범위를 다시 읽으면 버튼과 함께 이유가 사라진다.
    expect(state.scopeLoads).toBe(loads);
    expect(state.puts).toHaveLength(1);
  });

  it('프로젝트에는 규칙 선택이 없고 고정 안내만 있다', async () => {
    installMockFetch(() => jsonResponse({ projectVersion: 7, items: [] }));
    const project: Project = {
      id: 'p-1', code: 'NPD-1', name: '모듈', ownerId: 'u-pm', status: 'ACTIVE', currentStage: 'PLAN', progress: 0,
      startDate: '2027-01-01', endDate: '2027-06-30', myRole: 'PM', projectVersion: 7,
    };
    render(
      <MemoryRouter>
        <SessionProvider initialLogin="pm">
          <OverviewTab
            project={project}
            members={[{ userId: 'u-pm', displayName: '박피엠', role: 'PM' }]}
            membersVersion={7}
            reloadToken={0}
            explicitReloadToken={0}
            isPm
            canCancelProject
            isReadOnly={false}
            onRemoteVersionDetected={() => {}}
            onReloadAll={async () => {}}
            onNavigateViolation={() => {}}
          />
        </SessionProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('project-owner-change-policy')).toHaveTextContent(
      '소유자는 항상 PM이며 PM이면 누구나 바꿀 수 있습니다.',
    );
    expect(screen.queryByLabelText('소유자 변경 권한')).not.toBeInTheDocument();
  });

  it('프로젝트 소유자는 다른 PM에게만 확인을 거쳐 넘긴다', async () => {
    const puts: unknown[] = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/projects/p-1/owner' && req.method === 'PUT') {
        puts.push([req.headers.get('If-Match'), req.body]);
        return jsonResponse({ projectId: 'p-1', projectVersion: 8, result: {} });
      }
      return jsonResponse({ projectVersion: 7, items: [] });
    });
    const project: Project = {
      id: 'p-1', code: 'NPD-1', name: '모듈', ownerId: 'u-pm', status: 'ACTIVE', currentStage: 'PLAN', progress: 0,
      startDate: '2027-01-01', endDate: '2027-06-30', myRole: 'PM', projectVersion: 7,
    };
    const onReloadAll = vi.fn(async () => {});
    render(
      <MemoryRouter>
        <SessionProvider initialLogin="director">
          <OverviewTab
            project={project}
            members={[
              { userId: 'u-pm', displayName: '박피엠', role: 'PM' },
              { userId: 'u-director', displayName: '정임원', role: 'PM' },
              { userId: 'u-engineer', displayName: '김설계', role: 'MEMBER' },
            ]}
            membersVersion={7}
            reloadToken={0}
            explicitReloadToken={0}
            isPm
            canCancelProject={false}
            isReadOnly={false}
            onRemoteVersionDetected={() => {}}
            onReloadAll={onReloadAll}
            onNavigateViolation={() => {}}
          />
        </SessionProvider>
      </MemoryRouter>,
    );
    const user = userEvent.setup();
    expect(screen.queryByTestId('member-make-owner-u-pm')).not.toBeInTheDocument();
    expect(screen.queryByTestId('member-make-owner-u-engineer')).not.toBeInTheDocument();
    await user.click(await screen.findByTestId('member-make-owner-u-director'));
    const modal = await screen.findByTestId('project-owner-change-modal');
    expect(modal).toHaveTextContent(/프로젝트 취소 권한은 박피엠.*에게 남습니다/);
    expect(puts).toEqual([]);
    await user.click(within(modal).getByTestId('project-owner-change-submit'));
    await waitFor(() => expect(onReloadAll).toHaveBeenCalled());
    expect(puts).toEqual([['"7"', { ownerId: 'u-director' }]]);
    await waitFor(() => expect(screen.queryByTestId('project-owner-change-modal')).not.toBeInTheDocument());
  });

  it('취소 권한이 원래 소유자에게 남으면 그 사람만 취소와 권한 넘기기를 본다', async () => {
    const puts: unknown[] = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/projects/p-1/owner' && req.method === 'PUT') {
        puts.push(req.body);
        return jsonResponse({ projectId: 'p-1', projectVersion: 8, result: {} });
      }
      return jsonResponse({ projectVersion: 7, items: [] });
    });
    const project: Project = {
      id: 'p-1', code: 'NPD-1', name: '모듈', ownerId: 'u-director', status: 'ACTIVE', currentStage: 'PLAN', progress: 0,
      startDate: '2027-01-01', endDate: '2027-06-30', myRole: 'PM', projectVersion: 7, cancelOwnerId: 'u-pm',
    };
    const tab = (canCancelProject: boolean, login: string) => (
      <MemoryRouter key={login}>
        <SessionProvider initialLogin={login}>
          <OverviewTab
            project={project}
            members={[
              { userId: 'u-pm', displayName: '박피엠', role: 'PM' },
              { userId: 'u-director', displayName: '정임원', role: 'PM' },
            ]}
            membersVersion={7}
            reloadToken={0}
            explicitReloadToken={0}
            isPm
            canCancelProject={canCancelProject}
            isReadOnly={false}
            onRemoteVersionDetected={() => {}}
            onReloadAll={async () => {}}
            onNavigateViolation={() => {}}
          />
        </SessionProvider>
      </MemoryRouter>
    );
    const view = render(tab(false, 'director'));
    await waitFor(() => expect(screen.getByTestId('project-cancel-owner')).toHaveTextContent('취소 권한 박피엠'));
    expect(screen.queryByTestId('open-cancel-project-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-give-cancel-btn')).not.toBeInTheDocument();

    view.rerender(tab(true, 'pm'));
    expect(await screen.findByTestId('open-cancel-project-btn')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('project-give-cancel-btn'));
    const modal = await screen.findByTestId('project-owner-change-modal');
    expect(modal).toHaveTextContent('이제 정임원만 프로젝트를 취소할 수 있습니다.');
    await user.click(within(modal).getByTestId('project-owner-change-submit'));
    await waitFor(() => expect(puts).toEqual([{ ownerId: 'u-director' }]));
  });
});
