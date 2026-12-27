import { expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PermissionMatrix } from '../../src/api/adminAudit';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockHandler } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const admin = { id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const };
const table = (key: string, title: string, roles: string[]): PermissionMatrix['tables'][number] => ({
  key,
  title,
  roles,
  rows: [
    {
      key: `${key}_ROW`,
      action: `${title} 행위`,
      basis: 'Internal.check',
      cells: roles.map((role, i) => ({
        role,
        decision: (['ALLOW', 'CONDITIONAL', 'DENY'] as const)[i % 3],
        condition: i % 3 === 1 ? '본인이 담당자일 때' : null,
      })),
    },
  ],
});
const matrix: PermissionMatrix = {
  tables: [
    table('SYSTEM', '시스템 역할', ['ADMIN', 'USER']),
    table('PROJECT', '프로젝트 역할', ['PM', 'MEMBER', 'APPROVER', 'VIEWER']),
    table('PDM', 'PDM 역할', ['PDM_ADMIN', 'ENGINEER', 'APPROVER', 'VIEWER']),
  ],
};

function open(login: string, answer: MockHandler) {
  const calls: Array<{ method: string; path: string }> = [];
  stubFetch(
    (req) => {
      calls.push({ method: req.method, path: req.apiPath });
      return req.apiPath === '/admin/permissions/matrix' ? answer(req) : undefined;
    },
    { users: [admin, ...DEFAULT_DEMO_USERS], emptyProjects: true },
  );
  const app = renderApp('/admin/permissions', login);
  return { app, user: userEvent.setup(), adminCalls: () => calls.filter((c) => c.path.startsWith('/admin')) };
}

it('세 표의 판정을 글자로 보이고 조건부 칸에 조건을 함께 보인다', async () => {
  const { adminCalls } = open('admin', () => jsonResponse(matrix));
  const project = await screen.findByRole('region', { name: '프로젝트 역할 권한 표' });
  expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label')).filter(Boolean)).toEqual([
    '시스템 역할 권한 표',
    '프로젝트 역할 권한 표',
    'PDM 역할 권한 표',
  ]);
  expect(within(project).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['행위', 'PM', 'MEMBER', 'APPROVER', 'VIEWER']);
  const row = screen.getByTestId('permission-row-PROJECT_ROW');
  expect(within(row).getByRole('rowheader')).toHaveTextContent('프로젝트 역할 행위');
  const cells = within(row).getAllByRole('cell');
  expect(cells[0]).toHaveTextContent('허용');
  expect(cells[1]).toHaveTextContent('조건부');
  expect(cells[1]).toHaveTextContent('본인이 담당자일 때');
  expect(cells[2]).toHaveTextContent('불가');
  // 조회 전용이다.
  const page = screen.getByTestId('admin-permissions-page');
  expect(within(page).queryAllByRole('button')).toHaveLength(0);
  expect(adminCalls()).toEqual([{ method: 'GET', path: '/admin/permissions/matrix' }]);
});

it('읽지 못하면 오류를 보이고 다시 읽을 수 있다', async () => {
  let failed = false;
  const { user } = open('admin', () => {
    if (failed) return jsonResponse(matrix);
    failed = true;
    return apiErrorResponse(500, 'INTERNAL_ERROR');
  });
  await user.click(await screen.findByRole('button', { name: '권한 매트릭스 다시 읽기' }));
  expect(await screen.findByRole('region', { name: 'PDM 역할 권한 표' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('보는 중에 권한을 잃어 403이 오면 표 대신 안내를 보인다', async () => {
  open('admin', () => apiErrorResponse(403, 'FORBIDDEN'));
  expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
  expect(screen.queryByTestId('admin-permissions-page')).not.toBeInTheDocument();
});

it('관리자가 아니면 관리자 API를 한 번도 부르지 않는다', async () => {
  const { adminCalls } = open('viewer', () => jsonResponse(matrix));
  expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
  await settle();
  expect(adminCalls()).toEqual([]);
});

it('화면을 떠난 뒤 늦게 온 응답은 다른 화면에 나타나지 않는다', async () => {
  let release: (() => void) | undefined;
  const { app } = open('admin', () => new Promise<Response>((resolve) => { release = () => resolve(jsonResponse(matrix)); }));
  await waitFor(() => expect(release).toBeDefined());
  await app.go('/admin/audit');
  await act(async () => release!());
  await settle();
  expect(screen.getByTestId('admin-audit-page')).toBeInTheDocument();
  expect(screen.queryByText('시스템 역할 행위')).not.toBeInTheDocument();
});
