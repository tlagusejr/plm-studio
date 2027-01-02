import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, makeApproval, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';

const GATE_BLOCKED = [{ code: 'BLOCKING_TICKET_OPEN', entityId: 'pa-k1', message: '결재 A의 차단 티켓' }] as const;

/** qa decides A and B in "mine", and has S submitted in "sent". */
describe('CDX-R2-02: a late approval decision must not touch the screen the user moved to', () => {
  let user: UserEvent;
  let backend: FakeBackend;

  beforeEach(() => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 5));
    backend.approvals = [
      makeApproval('A', 'pa', 'u-qa', 'u-pm'),
      makeApproval('B', 'pb', 'u-qa', 'u-pm'),
      makeApproval('S', 'pb', 'u-pm', 'u-qa'),
    ];
    backend.install();
  });

  const detail = () => screen.getByTestId('approval-detail');
  const comment = () => screen.getByTestId('approval-comment-input');

  async function showDetail(id: string) {
    await waitFor(() => expect(within(detail()).getByRole('heading', { name: `결재 ${id}` })).toBeInTheDocument());
  }

  async function approveAAndHold(): Promise<Held> {
    const held = backend.hold('POST', /^\/approvals\/A\/approve$/);
    renderApp('/approvals?box=mine', 'qa');
    await screen.findByTestId('approval-item-A');
    await showDetail('A');
    await user.type(comment(), 'A 의견');
    await user.click(screen.getByTestId('approve-approval-btn'));
    expect(held.arrived()).toBe(true);
    return held;
  }

  async function moveToSent() {
    await user.click(screen.getByTestId('approvals-tab-sent'));
    await screen.findByTestId('approval-item-S');
    await showDetail('S');
    await user.type(comment(), 'S 회수 의견');
  }

  async function selectB() {
    await user.click(screen.getByTestId('approval-item-B'));
    await showDetail('B');
    await user.type(comment(), 'B 의견');
  }

  const raw = '  Need  more evidence  ';
  describe('review refresh boundaries', () => {
    const refresh = () => user.click(screen.getByRole('button', { name: '새로고침' }));
    const unavailable = () => {
      for (const id of ['approval-comment-input', 'withdraw-approval-btn', 'approve-approval-btn', 'reject-approval-btn']) {
        expect(screen.queryByTestId(id)).not.toBeInTheDocument();
      }
    };

    it.each(['pending', 'withdrawn', 'forbidden', 'retry'])('rechecks outside Sent detail on refresh: %s', async (outcome) => {
      renderApp('/approvals?box=sent&id=A', 'qa');
      await showDetail('A');
      expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
      await user.type(comment(), raw);
      const slow = backend.hold('GET', /^\/approvals\/A$/);
      await refresh();
      expect(slow.arrived()).toBe(true);
      unavailable();
      const pending = backend.approvals[0];
      if (outcome === 'withdrawn') backend.approvals[0] = { ...pending, status: 'WITHDRAWN', projectVersion: 6 };
      if (outcome === 'forbidden') await slow.fail(403, 'FORBIDDEN', 'Access lost');
      else if (outcome === 'retry') await slow.fail(500, 'INTERNAL_ERROR', 'Try again');
      else await slow.succeed();
      if (outcome !== 'pending') {
        unavailable();
        backend.approvals[0] = pending;
        await refresh();
      }
      await showDetail('A');
      expect(comment()).toHaveValue(outcome === 'pending' || outcome === 'retry' ? raw : '');
      expect(screen.getByTestId('reject-approval-btn')).toBeEnabled();
      expect(backend.writes()).toEqual([]);
    });

    it('ignores an older outside refresh after selecting a different request', async () => {
      renderApp('/approvals?box=sent&id=A', 'qa');
      await showDetail('A');
      await user.type(comment(), raw);
      const slow = backend.hold('GET', /^\/approvals\/A$/);
      await refresh();
      expect(slow.arrived()).toBe(true);
      await user.click(await screen.findByTestId('approval-item-S'));
      await showDetail('S');
      await user.type(comment(), 'S only');
      await slow.succeed();
      expect(comment()).toHaveValue('S only');
      expect(comment()).toHaveFocus();
      expect(screen.queryByTestId('reject-approval-btn')).not.toBeInTheDocument();
    });

    it.each(['edited', 'empty', 'denied', 'retry', 'recover', 'listed', 'navigate'])(
      'rechecks a missing Mine assignment after A completes: %s',
      async (mode) => {
        const b = backend.approvals[1];
        if (mode === 'navigate') backend.approvals.push(makeApproval('C', 'pa', 'u-qa', 'u-pm'));
        const decision = await approveAAndHold();
        await user.click(screen.getByTestId('approval-item-B'));
        await showDetail('B');
        if (mode !== 'empty') await user.type(comment(), raw);
        if (mode !== 'listed') backend.approvals[1] = { ...b, status: 'WITHDRAWN', projectVersion: 6 };
        const list = backend.hold('GET', /box=mine/);
        await decision.succeed();
        expect(list.arrived()).toBe(true);
        const newer = !['empty', 'recover'].includes(mode);
        if (newer) await user.type(comment(), 'more  ');
        const check = backend.hold('GET', /^\/approvals\/B$/);
        await list.succeed();
        if (mode === 'listed') {
          expect(check.arrived()).toBe(false);
          expect(comment()).toHaveFocus();
          expect(comment()).toHaveValue(raw + 'more  ');
          expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
          return;
        }
        expect(screen.queryByTestId('approval-item-B')).not.toBeInTheDocument();
        unavailable();
        expect(check.arrived()).toBe(true);
        if (mode === 'navigate') {
          await user.click(screen.getByTestId('approval-item-C'));
          await showDetail('C');
          await user.type(comment(), 'C only');
          await check.succeed();
          expect(comment()).toHaveFocus();
          expect(comment()).toHaveValue('C only');
          return;
        }
        if (mode === 'recover') backend.approvals[1] = b;
        if (mode === 'denied') await check.fail(403, 'FORBIDDEN', 'Access lost');
        else if (mode === 'retry') await check.fail(500, 'INTERNAL_ERROR', 'Try again');
        else await check.succeed();
        if (mode !== 'recover') {
          unavailable();
          backend.approvals[1] = b;
          await refresh();
        }
        await showDetail('B');
        expect(comment()).toHaveValue(mode === 'recover' ? raw : mode === 'retry' ? raw + 'more  ' : '');
        expect(screen.getByTestId('reject-approval-btn')).toBeEnabled();
        expect(backend.writes()).toHaveLength(1);
      },
    );

    it.each(['edited', 'empty', 'pending'])('resolves B against a delayed list after withdrawal of A: %s', async (mode) => {
      const b = makeApproval('B', 'pb', 'u-pm', 'u-qa');
      backend.approvals = [makeApproval('A', 'pa', 'u-pm', 'u-qa'), b];
      renderApp('/approvals?box=sent', 'qa');
      await showDetail('A');
      const withdraw = backend.hold('POST', /^\/approvals\/A\/withdraw$/);
      await user.click(screen.getByTestId('withdraw-approval-btn'));
      await user.click(screen.getByTestId('approval-item-B'));
      await showDetail('B');
      if (mode !== 'empty') await user.type(comment(), raw);
      if (mode !== 'pending') backend.approvals[1] = { ...b, status: 'REJECTED', projectVersion: 6 };
      const list = backend.hold('GET', /box=sent/);
      await withdraw.succeed();
      expect(list.arrived()).toBe(true);
      if (mode !== 'empty') await user.type(comment(), 'newer');
      await list.succeed();
      if (mode === 'pending') {
        expect(comment()).toHaveValue(raw + 'newer');
        expect(comment()).toHaveFocus();
        expect(screen.getByTestId('withdraw-approval-btn')).toBeEnabled();
      } else {
        unavailable();
        await showDetail('B');
        expect(detail()).toHaveTextContent('반려됨');
        backend.approvals[1] = b;
        await user.click(screen.getByTestId('approval-item-A'));
        await showDetail('A');
        await user.click(screen.getByTestId('approval-item-B'));
        await showDetail('B');
        expect(comment()).toHaveValue('');
      }
      expect(backend.writes()).toHaveLength(1);
    });

    it('cleans the draft when the entire completion occurs off-route', async () => {
      const held = await rejectAAndHold();
      await user.click(screen.getByRole('link', { name: '대시보드' }));
      await screen.findByTestId('kpi-pending-approvals');
      await held.succeed();
      backend.approvals[0] = makeApproval('A', 'pa', 'u-qa', 'u-pm');
      await user.click(screen.getByTestId('kpi-pending-approvals'));
      await showDetail('A');
      expect(comment()).toHaveValue('');
      expect(backend.writes()).toHaveLength(1);
    });

    it('supersedes a slow pending B detail when the newer Sent list confirms rejection', async () => {
      const b = makeApproval('B', 'pb', 'u-pm', 'u-qa');
      backend.approvals = [makeApproval('A', 'pa', 'u-pm', 'u-qa'), b];
      renderApp('/approvals?box=sent', 'qa');
      await showDetail('A');
      const withdraw = backend.hold('POST', /^\/approvals\/A\/withdraw$/);
      await user.click(screen.getByTestId('withdraw-approval-btn'));
      const stale = backend.hold('GET', /^\/approvals\/B$/);
      await user.click(screen.getByTestId('approval-item-B'));
      await waitFor(() => expect(stale.arrived()).toBe(true));
      backend.approvals[1] = { ...b, status: 'REJECTED', projectVersion: 6 };
      await withdraw.succeed();
      // The harness constructs the older response on release.
      backend.approvals[1] = b;
      await stale.succeed();
      unavailable();
      await showDetail('B');
      expect(detail()).toHaveTextContent('반려됨');
    });

    it('a late pending detail cannot re-enable a denied withdrawal', async () => {
      renderApp('/approvals?box=sent', 'qa');
      await showDetail('S');
      await user.type(comment(), raw);
      const write = backend.hold('POST', /^\/approvals\/S\/withdraw$/);
      await user.click(screen.getByTestId('withdraw-approval-btn'));
      await user.click(screen.getByTestId('approvals-tab-mine'));
      await showDetail('A');
      const stale = backend.hold('GET', /^\/approvals\/S$/);
      await user.click(screen.getByTestId('approvals-tab-sent'));
      await waitFor(() => expect(stale.arrived()).toBe(true));
      await write.fail(403, 'FORBIDDEN', 'Lost access');
      unavailable();
      await stale.succeed();
      unavailable();
      expect(screen.getByText('Lost access')).toBeInTheDocument();
    });
  });

  async function rejectAAndHold() {
    const held = backend.hold('POST', /^\/approvals\/A\/reject$/);
    renderApp('/approvals?box=mine', 'qa');
    await showDetail('A');
    await user.type(comment(), raw);
    await user.dblClick(screen.getByTestId('reject-approval-btn'));
    expect(held.arrived()).toBe(true);
    expect(screen.getByTestId('reject-approval-btn')).toBeDisabled();
    expect(screen.getByTestId('approve-approval-btn')).toBeDisabled();
    expect(backend.writes()).toEqual([{ method: 'POST', path: '/approvals/A/reject', ifMatch: '"5"' }]);
    return held;
  }

  it('keeps intervening edits on rejection failure and submits only the corrected reason on explicit retry', async () => {
    const held = await rejectAAndHold();
    await user.type(comment(), 'later');
    await held.fail(400, 'INVALID_INPUT', 'Review the reason');
    expect(screen.getByText('Review the reason')).toBeInTheDocument();
    expect(comment()).toHaveValue(raw + 'later');
    expect(comment()).toHaveFocus();
    await user.type(comment(), ' correction');
    expect(backend.writes()).toHaveLength(1);
    await user.click(screen.getByTestId('reject-approval-btn'));
    await waitFor(() => expect(backend.approvals[0].status).toBe('REJECTED'));
    expect(backend.approvals[0].steps[0].comment).toBe((raw + 'later correction').trim());
    expect(backend.writes()).toHaveLength(2);
  });

  it('keeps the latest raw reason across a manual stale reload without replay', async () => {
    const held = await rejectAAndHold();
    await held.fail(409, 'STALE_VERSION', 'Version conflict');
    expect(comment()).toHaveValue(raw);
    await user.type(comment(), ' updated ');
    backend.approvals[0].projectVersion = 6;
    await user.click(screen.getByTestId('stale-reload-btn'));
    await showDetail('A');
    expect(comment()).toHaveValue(raw + ' updated ');
    expect(backend.writes()).toHaveLength(1);
    await user.click(screen.getByTestId('reject-approval-btn'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  });

  it('keeps pending rejection isolated across boxes and leaving the inbox, then clears it on completion', async () => {
    const held = await rejectAAndHold();
    await user.type(comment(), 'later');
    await moveToSent();
    await expectSentUntouched();
    await user.click(screen.getByRole('link', { name: '대시보드' }));
    await user.click(await screen.findByTestId('kpi-pending-approvals'));
    await showDetail('A');
    expect(comment()).toHaveValue(raw + 'later');
    expect(screen.getByTestId('reject-approval-btn')).toBeDisabled();
    await held.succeed();
    await waitFor(() => expect(screen.queryByTestId('approval-comment-input')).not.toBeInTheDocument());
    expect(backend.approvals[0].steps[0].comment).toBe(raw.trim());
    expect(backend.writes()).toHaveLength(1);
    await user.click(screen.getByTestId('approvals-tab-sent'));
    await expectSentUntouched();
  });

  it('clears only the completed draft when a rejection lands on another request', async () => {
    const held = await rejectAAndHold();
    await selectB();
    await held.succeed();
    expect(comment()).toHaveValue('B 의견');
    expect(comment()).toHaveFocus();
    // Even a stale list/detail fixture showing A as actionable must not revive its text.
    backend.approvals[0] = makeApproval('A', 'pa', 'u-qa', 'u-pm');
    await user.click(screen.getByRole('button', { name: '새로고침' }));
    await user.click(await screen.findByTestId('approval-item-A'));
    await showDetail('A');
    expect(comment()).toHaveValue('');
    expect(backend.writes()).toHaveLength(1);
  });

  it('drops an accessible but no longer actionable draft when the current step changes', async () => {
    const app = renderApp('/approvals?box=mine', 'qa');
    await showDetail('A');
    await user.type(comment(), raw);
    await selectB();
    const a = backend.approvals[0];
    backend.approvals[0] = { ...a, currentSeq: 2, steps: [
      { ...a.steps[0], status: 'APPROVED' },
      { ...a.steps[0], seq: 2, approverId: 'u-pm' },
    ] };
    await app.go('/approvals?id=A');
    await showDetail('A');
    expect(screen.queryByTestId('approval-comment-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('reject-approval-btn')).not.toBeInTheDocument();
    backend.approvals[0] = a;
    await user.click(screen.getByTestId('approval-item-B'));
    await showDetail('B');
    expect(comment()).toHaveValue('B 의견');
    await user.click(screen.getByTestId('approval-item-A'));
    await showDetail('A');
    expect(comment()).toHaveValue('');
  });

  it('forgets a removed inbox request without discarding the other request on refresh', async () => {
    renderApp('/approvals?box=mine', 'qa');
    await showDetail('A');
    await user.type(comment(), raw);
    await selectB();
    const refresh = () => user.click(screen.getByRole('button', { name: '새로고침' }));
    backend.approvals = backend.approvals.filter((a) => a.id !== 'A');
    await refresh();
    await showDetail('B');
    expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
    expect(comment()).toHaveValue('B 의견');
    backend.approvals.unshift(makeApproval('A', 'pa', 'u-qa', 'u-pm'));
    await refresh();
    await user.click(await screen.findByTestId('approval-item-A'));
    await showDetail('A');
    expect(comment()).toHaveValue('');
  });

  it.each([403, 500])('handles late rejection failure %i only for the affected draft', async (status) => {
    const held = await rejectAAndHold();
    await selectB();
    await held.fail(status, status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR', 'A error');
    expect(comment()).toHaveFocus();
    expect(comment()).toHaveValue('B 의견');
    expect(screen.queryByText('A error')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('approval-item-A'));
    await showDetail('A');
    expect(comment()).toHaveValue(status === 403 ? '' : raw);
  });

  it('does not revive an earlier session draft or let its late rejection clear a new one', async () => {
    const held = await rejectAAndHold();
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await showDetail('S');
    expect(comment()).toHaveValue('');
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await showDetail('A');
    expect(comment()).toHaveValue('');
    expect(screen.getByTestId('reject-approval-btn')).toBeEnabled();
    await user.type(comment(), 'new session');
    await held.fail(403, 'FORBIDDEN', 'old account');
    expect(comment()).toHaveValue('new session');
    expect(comment()).toHaveFocus();
    expect(screen.queryByText('old account')).not.toBeInTheDocument();
  });

  it('does not share drafts or pending state with a fresh session for the same account', async () => {
    const held = await rejectAAndHold();
    cleanup();
    renderApp('/approvals?box=mine', 'qa');
    await showDetail('A');
    expect(comment()).toHaveValue('');
    expect(screen.getByTestId('reject-approval-btn')).toBeEnabled();
    await user.type(comment(), 'new session');
    await held.fail(500, 'INTERNAL_ERROR', 'old failure');
    expect(comment()).toHaveValue('new session');
    expect(screen.queryByText('old failure')).not.toBeInTheDocument();
  });

  async function expectSentUntouched() {
    await showDetail('S');
    expect(screen.getByTestId('approval-item-S')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-item-B')).not.toBeInTheDocument();
    expect(comment()).toHaveValue('S 회수 의견');
    expect(screen.queryByText('결재 A의 차단 티켓')).not.toBeInTheDocument();
    expect(screen.getByTestId('withdraw-approval-btn')).toBeEnabled();
  }

  it('(a) box switch + late success keeps the sent list, detail and comment', async () => {
    const held = await approveAAndHold();
    await moveToSent();
    await held.succeed();
    await expectSentUntouched();
  });

  it('(a) box switch + late failure shows no error or violation from the other box', async () => {
    const held = await approveAAndHold();
    await moveToSent();
    await held.fail(409, 'GATE_BLOCKED', 'A 게이트가 차단되었습니다.', [...GATE_BLOCKED]);
    await expectSentUntouched();
    expect(screen.queryByText(/A 게이트가 차단/)).not.toBeInTheDocument();
  });

  it('(b) selecting B + late success keeps B detail and comment, and drops decided A from the same box', async () => {
    const held = await approveAAndHold();
    await selectB();
    await held.succeed();
    await showDetail('B');
    expect(comment()).toHaveValue('B 의견');
    expect(screen.getByTestId('approval-item-B')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
  });

  it('(b) selecting B + late failure does not attach A violations to B', async () => {
    const held = await approveAAndHold();
    await selectB();
    await held.fail(409, 'GATE_BLOCKED', 'A 게이트가 차단되었습니다.', [...GATE_BLOCKED]);
    await showDetail('B');
    expect(comment()).toHaveValue('B 의견');
    expect(screen.queryByText(/A 게이트가 차단/)).not.toBeInTheDocument();
    expect(screen.queryByText('결재 A의 차단 티켓')).not.toBeInTheDocument();
    expect(screen.getByTestId('approval-item-A')).toBeInTheDocument();
  });

  it('tracks progress per approval: A in flight never blocks B, and A finishing never unlocks B', async () => {
    const heldA = await approveAAndHold();
    await selectB();
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();

    const heldB = backend.hold('POST', /^\/approvals\/B\/approve$/);
    await user.click(screen.getByTestId('approve-approval-btn'));
    expect(screen.getByTestId('approve-approval-btn')).toBeDisabled();

    // Coming back to A while its decision is still in flight must not allow a second submit
    await user.click(screen.getByTestId('approval-item-A'));
    await showDetail('A');
    expect(screen.getByTestId('approve-approval-btn')).toBeDisabled();

    await user.click(screen.getByTestId('approval-item-B'));
    await showDetail('B');
    await heldA.fail(500, 'INTERNAL_ERROR', 'A 실패');
    expect(screen.getByTestId('approve-approval-btn')).toBeDisabled();

    await heldB.fail(500, 'INTERNAL_ERROR', 'B 실패');
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
    expect(screen.getByText(/B 실패/)).toBeInTheDocument();
  });

  it('returning to A before its decision lands shows the decided result, not the older pending detail', async () => {
    const held = await approveAAndHold();
    await selectB();
    const slowDetail = backend.hold('GET', /^\/approvals\/A$/);
    await user.click(screen.getByTestId('approval-item-A'));
    await waitFor(() => expect(slowDetail.arrived()).toBe(true));
    await held.succeed();
    await showDetail('A');
    expect(within(detail()).queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    expect(within(detail()).getByText('의견: A 의견')).toBeInTheDocument();
    await slowDetail.fail(403, 'FORBIDDEN', 'Obsolete detail');
    expect(screen.queryByText('Obsolete detail')).not.toBeInTheDocument();
    expect(within(detail()).getByText('의견: A 의견')).toBeInTheDocument();
  });

  it('a quick mine -> sent -> mine round trip still ends with a loaded detail', async () => {
    const held = await approveAAndHold();
    const slowSent = backend.hold('GET', /box=sent/);
    await user.click(screen.getByTestId('approvals-tab-sent'));
    await waitFor(() => expect(slowSent.arrived()).toBe(true));
    await user.click(screen.getByTestId('approvals-tab-mine'));
    await screen.findByTestId('approval-item-B');
    await showDetail('A');
    await held.succeed();
    await slowSent.succeed();
    await showDetail('A');
    expect(screen.queryByTestId('approval-item-S')).not.toBeInTheDocument();
  });

  it('6fb7e49: staying on the screen keeps the decided detail selected and only refreshes the list', async () => {
    const held = await approveAAndHold();
    await held.succeed();
    await showDetail('A');
    expect(within(detail()).getByText('의견: A 의견')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
    expect(screen.getByTestId('approval-item-B')).toBeInTheDocument();
  });

  it('staying on the screen still shows the failure and re-enables the buttons', async () => {
    const held = await approveAAndHold();
    await held.fail(409, 'GATE_BLOCKED', 'A 게이트가 차단되었습니다.', [...GATE_BLOCKED]);
    expect(screen.getByText('결재 A의 차단 티켓')).toBeInTheDocument();
    expect(comment()).toHaveValue('A 의견');
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
  });

  it('OPS-R2-02: switching user never requests or reports the previous user\'s selected approval', async () => {
    backend.approvals = [makeApproval('X', 'pa', 'u-qa', 'u-eng'), makeApproval('Y', 'pb', 'u-pm', 'u-eng')];
    const forbidden = () => backend.calls.filter((c) => c.user === 'pm' && c.path === '/approvals/X');
    renderApp('/approvals?box=mine&id=X', 'qa');
    await screen.findByTestId('approval-item-X');
    await showDetail('X');

    const slowList = backend.hold('GET', /box=mine/);
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await waitFor(() => expect(slowList.arrived()).toBe(true));
    await settle();
    expect(screen.queryByText(/이 결재를 볼 권한이 없습니다/)).not.toBeInTheDocument();
    expect(forbidden()).toEqual([]);

    await slowList.succeed();
    await showDetail('Y');
    expect(screen.queryByText(/이 결재를 볼 권한이 없습니다/)).not.toBeInTheDocument();
  });

  it('switching user while a decision is in flight discards its late result', async () => {
    const held = await approveAAndHold();
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await screen.findByTestId('approval-item-S');
    await showDetail('S');
    await user.type(comment(), 'S 의견');
    await held.fail(409, 'GATE_BLOCKED', 'A 게이트가 차단되었습니다.', [...GATE_BLOCKED]);
    await showDetail('S');
    expect(comment()).toHaveValue('S 의견');
    expect(screen.queryByText(/A 게이트가 차단/)).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
  });
});
