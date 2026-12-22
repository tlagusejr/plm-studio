import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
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
