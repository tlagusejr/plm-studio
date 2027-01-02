import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from './httpMocks';
import { FakeBackend, makeApproval, makeProjectState, renderApp, settle, type RenderedApp } from './lateWriteHarness';

/** qa는 A·B를 결재하고 S·T를 상신했다. 벨에는 네 건의 알림이 이 순서로 있다. */
const ORDER = ['A', 'B', 'S', 'T'];
const MINE = /^\/approvals\?box=mine$/;
const LIST = { mine: MINE, sent: /^\/approvals\?box=sent$/ };

describe('알림이 가리킨 결재와 화면의 처리 대상', () => {
  let user: UserEvent;
  let backend: FakeBackend;
  let app: RenderedApp;

  beforeEach(() => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 5));
    backend.approvals = [
      makeApproval('A', 'pa', 'u-qa', 'u-pm'),
      makeApproval('B', 'pb', 'u-qa', 'u-pm'),
      makeApproval('S', 'pa', 'u-pm', 'u-qa'),
      makeApproval('T', 'pb', 'u-pm', 'u-qa'),
    ];
    backend.install();
    const approvalFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const path = String(input);
      if (!path.includes('/notifications')) return approvalFetch(input, init);
      if (init?.method === 'POST') return Promise.resolve(new Response(null, { status: 204 }));
      if (path.endsWith('/unread-count')) return Promise.resolve(jsonResponse({ count: 0 }));
      const items = ORDER.map((id) => ({
        id: `n-${id}`, category: 'AB'.includes(id) ? 'APPROVAL_REQUESTED' : 'APPROVAL_REJECTED', title: id, message: id, targetModule: 'PMS',
        targetType: 'APPROVAL', targetId: id, scopeId: 'pa', readAt: '2026-12-26T00:00:00Z', createdAt: '2026-12-26T00:00:00Z',
      }));
      return Promise.resolve(jsonResponse({ items }));
    });
  });

  afterEach(() => vi.restoreAllMocks());

  const page = () => screen.getByTestId('approvals-page');
  const comment = () => screen.getByTestId('approval-comment-input');
  const shows = (id: string) => waitFor(() => expect(within(page()).getByRole('heading', { name: `결재 ${id}` })).toBeInTheDocument());
  const pick = async (id: string) => {
    await user.click(await screen.findByTestId(`approval-item-${id}`));
    await shows(id);
  };
  /** 벨을 열어 그 결재의 알림을 누르고, 사용자를 확인해 옮길 때까지 기다린다. */
  const ring = async (id: string) => {
    await user.click(screen.getByTestId('notification-bell'));
    const rows = await screen.findAllByTestId('notification-item');
    await user.click(within(rows[ORDER.indexOf(id)]).getAllByRole('button')[0]);
    await waitFor(() => expect(screen.queryByTestId('notification-drawer')).not.toBeInTheDocument());
  };
  /** 어떤 결재도 처리할 수 없고 상세와 의견도 없다. */
  const nothingToDecide = () => {
    for (const id of ['approve-approval-btn', 'reject-approval-btn', 'withdraw-approval-btn', 'approval-comment-input']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    expect(within(page()).queryByRole('heading', { level: 2, name: /결재 [A-Z]/ })).not.toBeInTheDocument();
    expect(document.querySelector('[data-testid^="approval-item-"][aria-current="true"]')).toBeNull();
  };
  const status = (id: string) => backend.approvals.find((a) => a.id === id)!;
  const gets = (path: string) => backend.calls.filter((c) => c.method === 'GET' && c.path === path).length;
  const open = async (path: string, id: string) => {
    app = renderApp(path, 'qa');
    await shows(id);
  };

  it('restores only the notified draft after a late rejection and clears it on denied detail', async () => {
    await open('/approvals?box=mine', 'A');
    await user.type(comment(), '  A  reason ');
    const held = backend.hold('POST', /^\/approvals\/A\/reject$/);
    await user.click(screen.getByTestId('reject-approval-btn'));
    await ring('B');
    await shows('B');
    expect(comment()).toHaveValue('');
    await user.type(comment(), 'B reason');
    await held.fail(500, 'INTERNAL_ERROR', 'A error');
    expect(comment()).toHaveFocus();
    expect(comment()).toHaveValue('B reason');
    expect(screen.queryByText('A error')).not.toBeInTheDocument();
    await ring('A');
    await shows('A');
    expect(comment()).toHaveValue('  A  reason ');
    const denied = backend.hold('GET', /^\/approvals\/A$/);
    await ring('A');
    await waitFor(() => expect(denied.arrived()).toBe(true));
    const noForm = () => {
      expect(screen.getByTestId('approval-item-A')).toHaveAttribute('aria-current', 'true');
      for (const id of ['approval-comment-input', 'reject-approval-btn', 'approve-approval-btn', 'withdraw-approval-btn']) {
        expect(screen.queryByTestId(id)).not.toBeInTheDocument();
      }
    };
    noForm();
    await denied.fail(403, 'FORBIDDEN', 'No access');
    noForm();
    await ring('B');
    await shows('B');
    expect(comment()).toHaveValue('B reason');
    await ring('A');
    await shows('A');
    expect(comment()).toHaveValue('');
  });

  it('does not reopen a forbidden detail when an earlier rejection succeeds', async () => {
    await open('/approvals?box=mine', 'A');
    await user.type(comment(), 'private reason');
    const held = backend.hold('POST', /^\/approvals\/A\/reject$/);
    await user.click(screen.getByTestId('reject-approval-btn'));
    const denied = backend.hold('GET', /^\/approvals\/A$/);
    await ring('A');
    await waitFor(() => expect(denied.arrived()).toBe(true));
    await denied.fail(403, 'FORBIDDEN', 'No access');
    expect(screen.getByText('No access')).toBeInTheDocument();
    await held.succeed();
    expect(screen.queryByText(/private reason/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-comment-input')).not.toBeInTheDocument();
    expect(within(page()).queryByRole('heading', { name: '결재 A' })).not.toBeInTheDocument();
  });

  it.each([
    { box: 'mine', linked: 'A', other: 'B', action: 'approve', result: 'APPROVED' },
    { box: 'mine', linked: 'B', other: 'A', action: 'approve', result: 'APPROVED' },
    { box: 'mine', linked: 'A', other: 'B', action: 'reject', result: 'REJECTED' },
    { box: 'mine', linked: 'B', other: 'A', action: 'reject', result: 'REJECTED' },
    { box: 'sent', linked: 'S', other: 'T', action: 'withdraw', result: 'WITHDRAWN' },
    { box: 'sent', linked: 'T', other: 'S', action: 'withdraw', result: 'WITHDRAWN' },
  ])('$box: 벨 $linked → $other 직접 선택 → 같은 벨 $linked이면 $action도 $linked에 한다', async ({ box, linked, other, action, result }) => {
    app = renderApp(`/approvals?box=${box}`, 'qa');
    await screen.findByTestId(`approval-item-${linked}`);
    await ring(linked);
    await shows(linked);
    const url = app.path();
    for (let round = 0; round < 2; round += 1) {
      await pick(other);
      await user.type(comment(), `${other} 의견`);
      await ring(linked);
      await shows(linked);
      expect(app.path()).toBe(url);
      expect(comment()).toHaveValue('');
      expect(screen.getByTestId(`approval-item-${linked}`)).toHaveAttribute('aria-current', 'true');
    }
    const untouched = status(other);
    await user.type(comment(), '새 의견');
    await user.click(screen.getByTestId(`${action}-approval-btn`));
    await waitFor(() => expect(status(linked).status).toBe(result));
    await shows(linked);
    expect(status(linked).steps[0].comment).toBe('새 의견');
    expect(status(other)).toBe(untouched);
    expect(backend.writes()).toEqual([{ method: 'POST', path: `/approvals/${linked}/${action}`, ifMatch: '"5"' }]);
  });

  it.each([
    { box: 'mine' as const, linked: 'A', other: 'B' },
    { box: 'sent' as const, linked: 'S', other: 'T' },
  ])('$box: 목록 확인이 늦거나 실패하면 이전 결재를 남기지 않고 재시도하면 알림의 결재를 연다', async ({ box, linked, other }) => {
    await open(`/approvals?box=${box}&id=${linked}`, linked);
    await pick(other);
    await user.type(comment(), '이전 의견');
    const slow = backend.hold('GET', LIST[box]);
    await ring(linked);
    await waitFor(() => expect(slow.arrived()).toBe(true));
    nothingToDecide();
    await slow.fail(500, 'INTERNAL_ERROR', '목록 오류');
    expect(screen.getByText('목록 오류')).toBeInTheDocument();
    nothingToDecide();

    const retry = backend.hold('GET', LIST[box]);
    await user.click(within(page()).getByRole('button', { name: /최신 데이터 다시 불러오기|새로고침/ }));
    await waitFor(() => expect(retry.arrived()).toBe(true));
    nothingToDecide();
    await retry.succeed();
    await shows(linked);
    expect(comment()).toHaveValue('');
    expect(backend.writes()).toEqual([]);
  });

  it.each([
    [403, 'FORBIDDEN', '볼 권한이 없습니다'],
    [500, 'INTERNAL_ERROR', '상세 오류'],
  ])('상세가 %i이면 이전 결재도 첫 결재도 대신 열지 않는다', async (code, name, message) => {
    await open('/approvals?box=mine&id=B', 'B');
    await pick('A');
    const slow = backend.hold('GET', /^\/approvals\/B$/);
    await ring('B');
    await waitFor(() => expect(slow.arrived()).toBe(true));
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    await slow.fail(code, name, message);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    expect(within(page()).queryByRole('heading', { level: 2, name: /결재 [A-Z]/ })).not.toBeInTheDocument();
    await user.click(within(page()).getByRole('button', { name: '새로고침' }));
    await shows('B');
  });

  it('목록 조회가 실패한 뒤 직접 고른 결재는 새로고침해도 유지한다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    const slow = backend.hold('GET', MINE);
    await ring('A');
    await waitFor(() => expect(slow.arrived()).toBe(true));
    await slow.fail(500, 'INTERNAL_ERROR', '목록 오류');
    await pick('B');
    await user.click(within(page()).getByRole('button', { name: '새로고침' }));
    await settle();
    await shows('B');
  });

  it('이미 보고 있는 결재의 알림이면 쓰던 의견을 두고 최신 상세를 다시 확인한다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await user.type(comment(), '쓰던 의견');
    const slow = backend.hold('GET', /^\/approvals\/A$/);
    await ring('A');
    await waitFor(() => expect(slow.arrived()).toBe(true));
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    await slow.succeed();
    await shows('A');
    expect(comment()).toHaveValue('쓰던 의견');
  });

  it('앞서 누른 알림의 목록과 상세가 늦게 와도 마지막에 누른 알림을 연다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await pick('B');
    const lateList = backend.hold('GET', MINE);
    await ring('A');
    await waitFor(() => expect(lateList.arrived()).toBe(true));
    const lateDetail = backend.hold('GET', /^\/approvals\/B$/);
    await ring('B');
    await waitFor(() => expect(lateDetail.arrived()).toBe(true));
    await lateList.succeed();
    await ring('A');
    await shows('A');
    await lateDetail.succeed();
    await shows('A');
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(status('A').status).toBe('APPROVED'));
    expect(status('B').status).toBe('PENDING');
  });

  it.each(['성공', '실패'])('B를 처리하는 동안 벨로 A를 열면 늦은 %s가 A의 상세와 의견을 바꾸지 않는다', async (outcome) => {
    await open('/approvals?box=mine&id=B', 'B');
    await user.type(comment(), 'B 의견');
    const held = backend.hold('POST', /^\/approvals\/B\/approve$/);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await ring('A');
    await shows('A');
    await user.type(comment(), 'A 의견');
    if (outcome === '성공') await held.succeed();
    else await held.fail(409, 'CONFLICT', 'B 오류');
    await shows('A');
    expect(comment()).toHaveValue('A 의견');
    expect(screen.queryByText('B 오류')).not.toBeInTheDocument();
    expect(app.path()).toBe('/approvals?id=A');
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(status('A').steps[0].comment).toBe('A 의견'));
  });

  it('A의 목록을 확인하는 중에 B의 처리가 끝나도 A를 연다', async () => {
    await open('/approvals?box=mine&id=B', 'B');
    const held = backend.hold('POST', /^\/approvals\/B\/approve$/);
    await user.click(screen.getByTestId('approve-approval-btn'));
    const slow = backend.hold('GET', MINE);
    await ring('A');
    await waitFor(() => expect(slow.arrived()).toBe(true));
    await held.succeed();
    await shows('A');
    await slow.succeed();
    await shows('A');
    expect(status('A').status).toBe('PENDING');
  });

  it('처리한 결재의 알림을 다시 눌러도 결과를 보여 주고 다음 결재로 넘어가지 않는다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument());
    await ring('A');
    await shows('A');
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    await pick('B');
    await ring('A');
    await shows('A');
  });

  it('받은 결재와 내 상신을 오가면 그 상자의 알림 결재만 연다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await pick('B');
    await ring('T');
    await shows('T');
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    await pick('S');
    await ring('A');
    await shows('A');
    expect(screen.queryByTestId('withdraw-approval-btn')).not.toBeInTheDocument();
  });

  it('뒤로 가면 그 주소의 결재를 열고, 주소에 결재가 없으면 보던 결재를 둔다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await ring('B');
    await shows('B');
    await pick('A');
    await app.go('/approvals?box=mine&id=B');
    await shows('B');
    const before = gets('/approvals/B');
    await app.go('/approvals?box=mine');
    await settle();
    await shows('B');
    await user.type(comment(), '쓰던 의견');
    await app.go('/approvals?box=mine');
    await settle();
    expect(comment()).toHaveValue('쓰던 의견');
    expect(gets('/approvals/B')).toBe(before);
  });

  it('사용자를 바꾸면 늦은 이전 목록으로 결재를 열지 않는다', async () => {
    await open('/approvals?box=mine&id=A', 'A');
    await pick('B');
    const slow = backend.hold('GET', MINE);
    await ring('A');
    await waitFor(() => expect(slow.arrived()).toBe(true));
    await act(async () => {
      fireEvent.change(screen.getByTestId('demo-user-select'), { target: { value: 'pm' } });
    });
    await settle();
    await slow.succeed();
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    expect(backend.writes()).toEqual([]);
  });
});
