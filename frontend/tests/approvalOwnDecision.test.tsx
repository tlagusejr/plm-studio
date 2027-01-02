import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Approval } from '../src/api/types';
import { jsonResponse } from './httpMocks';
import { FakeBackend, makeApproval, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 내 결재에서 1차만 승인하면 요청은 대기 중인 채로 목록에서 빠진다. 다른 사람이 바꾼 것이 아니다. */

const MINE = /box=mine/;
const notice = () => screen.queryByTestId('approval-changed-notice');
const detail = () => within(screen.getByTestId('approval-detail'));
const twoSteps = (id: string): Approval => {
  const a = makeApproval(id, 'pa', 'u-qa', 'u-pm');
  return { ...a, steps: [a.steps[0], { ...a.steps[0], seq: 2, approverId: 'u-pm', status: 'WAITING' }] };
};
const toStep2 = (a: Approval): Approval => ({
  ...a, projectVersion: a.projectVersion + 1, currentSeq: 2,
  steps: [{ ...a.steps[0], status: 'APPROVED' }, { ...a.steps[1], status: 'PENDING' }],
});

describe('내 결재의 1차 승인', () => {
  let user: UserEvent;
  let backend: FakeBackend;
  const reads = (id: string) => backend.calls.filter((c) => c.method === 'GET' && c.path === `/approvals/${id}`).length;

  beforeEach(async () => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'A', 5));
    backend.approvals = [twoSteps('A'), twoSteps('B'), twoSteps('C')];
    backend.install();
    const inner = globalThis.fetch;
    // 공용 가짜 서버는 한 단계 결재만 안다. 지금 차례를 기준으로 목록과 승인을 답하게 한다.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const waiting = backend.approvals;
      const res = await inner(input, init);
      const url = String(input);
      const approved = /\/approvals\/(\w+)\/approve$/.exec(url)?.[1];
      if (approved && res.ok) {
        const before = waiting.find((a) => a.id === approved)!;
        const result: Approval = before.currentSeq === 1 ? toStep2(before) : { ...before, projectVersion: before.projectVersion + 1, status: 'APPROVED' };
        backend.approvals = backend.approvals.map((a) => (a.id === approved ? result : a));
        return jsonResponse({ projectId: 'pa', projectVersion: result.projectVersion, result });
      }
      if (MINE.test(url) && res.ok) {
        const me = `u-${new Headers(init?.headers).get('X-Demo-User')}`;
        const items = backend.approvals.filter((a) => a.status === 'PENDING' && a.steps.find((s) => s.seq === a.currentSeq)?.approverId === me);
        return jsonResponse({ items });
      }
      return res;
    }) as typeof fetch;
    renderApp('/approvals?box=mine', 'qa');
    await waitFor(() => detail().getByRole('heading', { name: '결재 A' }));
  });

  it('내가 승인해 목록에서 빠지면 바뀌었다고 알리거나 상세를 다시 읽지 않는다', async () => {
    const before = reads('A');
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument());
    await settle();
    expect(detail().getByRole('heading', { name: '결재 A' })).toBeInTheDocument();
    expect(screen.getByTestId('approval-step-1')).toHaveTextContent('승인');
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    expect(reads('A')).toBe(before);
  });

  it('목록이 늦는 사이 다른 결재를 보고 돌아와도 알리지 않는다', async () => {
    const list = backend.hold('GET', MINE);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(list.arrived()).toBe(true));
    await user.click(screen.getByTestId('approval-item-B'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 B' }));
    await user.click(screen.getByTestId('approval-item-A'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 A' }));
    await list.succeed();
    await settle();
    expect(screen.queryByTestId('approval-item-A')).not.toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
  });

  it('앞선 결정의 목록이 내 승인 응답보다 먼저 와도 알리지 않는다', async () => {
    const list = backend.hold('GET', MINE);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(list.arrived()).toBe(true));
    await user.click(screen.getByTestId('approval-item-B'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 B' }));
    const slow = backend.hold('POST', /\/approvals\/B\/approve$/);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(slow.arrived()).toBe(true));
    // 서버는 B의 승인을 마쳤고 그 응답만 늦다.
    backend.approvals = backend.approvals.map((a) => (a.id === 'B' ? toStep2(a) : a));
    await list.succeed();
    backend.approvals = backend.approvals.map((a) => (a.id === 'B' ? twoSteps('B') : a));
    await slow.succeed();
    await settle();
    expect(detail().getByRole('heading', { name: '결재 B' })).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
  });

  it('내가 승인한 뒤라도 고른 다른 결재를 남이 바꾸면 알린다', async () => {
    const list = backend.hold('GET', MINE);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(list.arrived()).toBe(true));
    await user.click(screen.getByTestId('approval-item-B'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 B' }));
    backend.approvals = backend.approvals.map((a) => (a.id === 'B' ? { ...a, status: 'WITHDRAWN' } : a));
    await list.succeed();
    await waitFor(() => expect(notice()).toBeInTheDocument());
  });

  it('앞선 사용자가 승인한 결재를 다음 사용자가 보는 동안 남이 바꾸면 알린다', async () => {
    await user.click(screen.getByTestId('approve-approval-btn'));
    await settle();
    backend.approvals = backend.approvals.map((a) => (a.id === 'C' ? toStep2(a) : a));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await settle();

    // PM의 차례인 A와 C만 보인다. C를 승인한 답의 목록이 늦는 사이 A를 연다.
    await user.click(screen.getByTestId('approval-item-C'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 C' }));
    const list = backend.hold('GET', MINE);
    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(list.arrived()).toBe(true));
    await user.click(screen.getByTestId('approval-item-A'));
    await waitFor(() => detail().getByRole('heading', { name: '결재 A' }));
    expect(screen.getByTestId('approve-approval-btn')).toBeInTheDocument();

    backend.approvals = backend.approvals.map((a) => (a.id === 'A' ? { ...a, status: 'WITHDRAWN' } : a));
    await list.succeed();
    await settle();
    expect(notice()).toBeInTheDocument();
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
  });
});
