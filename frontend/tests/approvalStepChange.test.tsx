import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Approval } from '../src/api/types';
import { FakeBackend, makeApproval, makeProjectState, renderApp } from './lateWriteHarness';

/** 목록을 다시 읽어 보니 고른 결재가 아직 대기 중이지만 단계나 버전이 바뀐 경우. */

const DETAIL = /^\/approvals\/A$/;
const SENT = /box=sent/;
const MINE = /box=mine/;
const field = () => screen.getByTestId('approval-comment-input');
const query = (id: string) => screen.queryByTestId(id);
/** 상세 영역은 목록보다 늦게 생기고 다시 그려질 수 있어, 매번 새로 찾아 그 결재의 제목까지 기다린다. */
const heading = (id = 'A') =>
  waitFor(() => within(screen.getByTestId('approval-detail')).getByRole('heading', { name: `결재 ${id}` }));
const noActions = () => {
  for (const id of ['approval-comment-input', 'withdraw-approval-btn', 'approve-approval-btn', 'reject-approval-btn']) {
    expect(query(id)).toBeNull();
  }
};
const nextStep = (a: Approval, approverId: string, projectVersion = 6): Approval => ({
  ...a, projectVersion, currentSeq: 2,
  steps: [{ ...a.steps[0], status: 'APPROVED' }, { ...a.steps[0], seq: 2, approverId }],
});

describe('대기 중인 결재의 단계와 버전 변경', () => {
  let user: UserEvent;
  let backend: FakeBackend;
  const refresh = () => user.click(screen.getByRole('button', { name: '새로고침' }));
  beforeEach(() => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'A', 5));
  });

  it.each(['step', 'version'])('Sent: %s가 바뀌면 옛 회수 버튼을 바로 없애고 새 버전으로만 회수한다', async (change) => {
    const a = makeApproval('A', 'pa', 'u-qa', 'u-pm');
    backend.approvals = [a];
    backend.install();
    renderApp('/approvals?box=sent', 'pm');
    await heading();
    await user.type(field(), '  회수  사유 ');
    backend.approvals = [change === 'step' ? nextStep(a, 'u-qa') : { ...a, projectVersion: 6 }];
    const slow = backend.hold('GET', DETAIL);
    await refresh();
    await waitFor(() => expect(slow.arrived()).toBe(true));
    noActions();
    await slow.succeed();
    expect(field()).toHaveValue('  회수  사유 ');
    expect(screen.getByTestId('approval-changed-notice')).toBeInTheDocument();
    if (change === 'step') expect(screen.getByTestId('approval-step-2')).toBeInTheDocument();
    await user.click(screen.getByTestId('withdraw-approval-btn'));
    await waitFor(() => expect(backend.approvals[0].status).toBe('WITHDRAWN'));
    expect(backend.writes()).toEqual([{ method: 'POST', path: '/approvals/A/withdraw', ifMatch: '"6"' }]);
    expect(backend.approvals[0].steps[0].comment).toBe('회수  사유');
  });

  it('바뀌지 않은 결재는 다시 읽지 않고 입력을 둔다', async () => {
    backend.approvals = [makeApproval('A', 'pa', 'u-qa', 'u-pm')];
    backend.install();
    renderApp('/approvals?box=sent', 'pm');
    await heading();
    await user.type(field(), '그대로');
    const reads = () => backend.calls.filter((c) => DETAIL.test(c.path)).length;
    const before = reads();
    await refresh();
    await heading();
    expect(reads()).toBe(before);
    expect(field()).toHaveValue('그대로');
    expect(query('approval-changed-notice')).toBeNull();
  });

  it('목록보다 먼저 시작한 늦은 상세가 옛 단계를 되살리지 않는다', async () => {
    const a = makeApproval('A', 'pa', 'u-qa', 'u-pm');
    backend.approvals = [a, makeApproval('B', 'pa', 'u-qa', 'u-pm')];
    backend.install();
    renderApp('/approvals?box=sent', 'pm');
    await heading();
    const list = backend.hold('GET', SENT);
    await user.click(screen.getByTestId('approval-item-B'));
    await user.click(screen.getByTestId('approval-item-A'));
    await heading();
    // B의 회수 결과로 목록을 읽는 사이 A의 상세를 연다.
    await user.click(screen.getByTestId('approval-item-B'));
    await heading('B');
    await user.click(screen.getByTestId('withdraw-approval-btn'));
    await waitFor(() => expect(list.arrived()).toBe(true));
    const slow = backend.hold('GET', DETAIL);
    await user.click(screen.getByTestId('approval-item-A'));
    await waitFor(() => expect(slow.arrived()).toBe(true));
    backend.approvals = backend.approvals.map((item) => (item.id === 'A' ? nextStep(a, 'u-qa') : item));
    await list.succeed();
    const fresh = backend.hold('GET', DETAIL);
    const current = backend.approvals;
    backend.approvals = current.map((item) => (item.id === 'A' ? a : item));
    await slow.succeed();
    noActions();
    backend.approvals = current;
    await waitFor(() => expect(fresh.arrived()).toBe(true));
    await fresh.succeed();
    expect(screen.getByTestId('approval-step-2')).toBeInTheDocument();
    expect(screen.getByTestId('withdraw-approval-btn')).toBeEnabled();
  });

  it('Mine: 버전만 바뀌면 반려 사유를 지키고 새 버전으로 보낸다', async () => {
    const a = makeApproval('A', 'pa', 'u-qa', 'u-pm');
    backend.approvals = [a];
    backend.install();
    renderApp('/approvals?box=mine', 'qa');
    await heading();
    await user.type(field(), '  근거 부족 ');
    backend.approvals = [{ ...a, projectVersion: 8 }];
    const list = backend.hold('GET', MINE);
    await refresh();
    await list.succeed();
    await heading();
    expect(field()).toHaveValue('  근거 부족 ');
    await user.click(screen.getByTestId('reject-approval-btn'));
    await waitFor(() => expect(backend.approvals[0].status).toBe('REJECTED'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"8"']);
  });

  it('회수 사유와 결재 의견은 서로의 칸에 나타나지 않는다', async () => {
    // 상신자이면서 현재 결재자인 응답. 서버는 이 결정을 거절하지만 화면은 두 글을 섞지 않아야 한다.
    backend.approvals = [makeApproval('A', 'pa', 'u-pm', 'u-pm')];
    backend.install();
    renderApp('/approvals?box=sent', 'pm');
    await heading();
    await user.type(screen.getByTestId('approval-withdrawal-input'), '회수만');
    expect(field()).toHaveValue('');
    await user.click(screen.getByTestId('reject-approval-btn'));
    expect(screen.getByTestId('reject-validation-error')).toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(backend.writes()).toEqual([]);
    await user.type(field(), '의견');
    await user.click(screen.getByTestId('withdraw-approval-btn'));
    await waitFor(() => expect(backend.approvals[0].status).toBe('WITHDRAWN'));
    expect(backend.approvals[0].steps[0].comment).toBe('회수만');
  });
});
