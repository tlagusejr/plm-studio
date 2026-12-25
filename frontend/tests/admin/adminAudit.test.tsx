import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Audit } from '../../src/api/types';
import { renderApp, settle } from '../lateWriteHarness';
import { FakeAdminServer } from './adminHarness';

const audit = (id: string, action: string, target: string, beforeState: string | null, afterState: string | null): Audit => ({
  id,
  actorId: 'id-admin',
  action,
  subjectRef: { module: 'CORE', entityType: 'USER', entityId: `id-${target}`, revisionId: null },
  beforeState,
  afterState,
  occurredAt: '2026-12-25T01:02:03Z',
  traceId: null,
});

async function openAudit(server: FakeAdminServer) {
  server.audit = [
    audit('a5', 'USER_RENAMED', 'kim', '이전', '이후'),
    audit('a4', 'USER_REACTIVATED', 'kim', 'INACTIVE', 'ACTIVE'),
    audit('a3', 'USER_DEACTIVATED', 'old', 'ACTIVE', 'INACTIVE'),
    audit('a2', 'USER_ROLE_CHANGED', 'kim', 'USER', 'ADMIN'),
    audit('a1', 'USER_CREATED', 'kim', null, 'login=kim, role=USER'),
  ];
  server.install();
  renderApp('/admin/audit', 'admin');
  return screen.findByRole('region', { name: '변경 기록 표' });
}
const cells = (id: string) => within(screen.getByTestId(`admin-audit-row-${id}`)).getAllByRole('cell').map((c) => c.textContent);

describe('사용자 변경 기록', () => {
  it('AUDIT-01 네 action을 문장으로, 모르는 action은 원문으로 받은 순서대로 보인다', async () => {
    const table = await openAudit(new FakeAdminServer());
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['시각 (UTC)', '한 사람', '대상', '내용']);
    expect(['a5', 'a4', 'a3', 'a2', 'a1'].map((id) => cells(id)[3])).toEqual([
      'USER_RENAMED: 이전 → 이후',
      '재활성화',
      '비활성화',
      '역할 변경: 일반 사용자 (USER) → 관리자 (ADMIN)',
      '사용자 추가: login kim, 역할 일반 사용자 (USER)',
    ]);
    expect(within(table).getAllByTestId(/^admin-audit-row-/)[0]).toBe(screen.getByTestId('admin-audit-row-a5'));
    expect(cells('a1').slice(0, 3)).toEqual(['2026-12-25 01:02:03Z', '이름 admin (admin)', '이름 kim (kim)']);
    expect(screen.getByText('최근 200건')).toBeInTheDocument();
  });

  it('AUDIT-02 비활성 사용자도 이름으로 보인다', async () => {
    await openAudit(new FakeAdminServer());
    expect(cells('a3')[2]).toBe('이름 old (old)');
  });

  it('AUDIT-03 사용자 목록을 못 읽어도 기록은 보이고 알린다', async () => {
    const server = new FakeAdminServer();
    server.failNext('GET', /^\/admin\/users$/, 500, 'INTERNAL_ERROR');
    await openAudit(server);
    expect(screen.getByText(/사용자 목록을 읽지 못해/)).toBeInTheDocument();
    expect(cells('a3')[2]).toBe('이름 old (old)');
  });

  it('AUDIT-04 기록을 못 읽은 것을 기록이 없는 것으로 보이지 않고 다시 읽을 수 있다', async () => {
    const server = new FakeAdminServer();
    server.failNext('GET', /^\/admin\/audit$/, 500, 'INTERNAL_ERROR');
    server.install();
    renderApp('/admin/audit', 'admin');
    const retry = await screen.findByRole('button', { name: '변경 기록 다시 읽기' });
    expect(screen.queryByText('변경 기록이 없습니다.')).not.toBeInTheDocument();
    await userEvent.setup().click(retry);
    expect(await screen.findByText('변경 기록이 없습니다.')).toBeInTheDocument();
  });

  it('AUDIT-06 변경 기록 요청이 403이면 이 화면에서 바로 안내한다', async () => {
    const server = new FakeAdminServer();
    const held = server.hold('GET', /^\/admin\/audit$/);
    server.install();
    renderApp('/admin/audit', 'admin');
    await waitFor(() => expect(held.arrived()).toBe(true));
    await settle();
    server.change('admin', { systemRole: 'USER' });
    await held.release();
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('AUDIT-05 보는 중에 403이 오면 표를 비우고 안내한다', async () => {
    const server = new FakeAdminServer();
    await openAudit(server);
    server.change('admin', { systemRole: 'USER' });
    await userEvent.setup().click(within(screen.getByRole('navigation', { name: '관리자 화면' })).getByRole('link', { name: '사용자' }));
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});
