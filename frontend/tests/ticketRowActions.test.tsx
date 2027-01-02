import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, holdEnter, makeProjectState, renderApp, settle } from './lateWriteHarness';

let user: UserEvent;
let backend: FakeBackend;
const get = (testId: string) => screen.getByTestId(testId);
const PATCH1 = /\/tickets\/pa-k1$/;

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
});

const open = async (path: string) => {
  renderApp(path);
  await screen.findByTestId('ticket-row-pa-k1');
  await settle();
};

describe.each(['/projects/pa?tab=tickets', '/tickets?projectId=pa'])('목록의 빠른 변경 (%s)', (path) => {
  it('저장이 끝날 때까지 다시 누르거나 다른 티켓을 눌러도 한 번만 보낸다', async () => {
    const held = backend.hold('PATCH', PATCH1);
    await open(path);
    await user.dblClick(get('resolve-ticket-btn-pa-k1'));
    await user.click(get('resolve-ticket-btn-pa-k2'));
    await user.click(get('toggle-blocking-btn-pa-k2'));
    expect(backend.writes()).toHaveLength(1);
    await held.succeed();
    await settle();
    expect(backend.writes()).toHaveLength(1);
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    // 끝난 뒤에는 새 버전으로 보낸다.
    await user.click(get('resolve-ticket-btn-pa-k2'));
    await settle();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  });

  it('저장하는 동안과 목록을 다시 읽은 뒤에도 누른 버튼에 초점이 있다', async () => {
    const held = backend.hold('PATCH', PATCH1);
    await open(path);
    await user.click(get('toggle-blocking-btn-pa-k1'));
    expect(get('toggle-blocking-btn-pa-k1')).toHaveFocus();
    expect(get('toggle-blocking-btn-pa-k1')).toHaveAttribute('aria-disabled', 'true');
    await held.succeed();
    await settle();
    expect(get('toggle-blocking-btn-pa-k1')).toHaveTextContent('차단 ON');
    expect(get('toggle-blocking-btn-pa-k1')).toHaveFocus();
    expect(get('toggle-blocking-btn-pa-k1')).not.toHaveAttribute('aria-disabled');
  });

  it('해결해서 버튼이 없어지면 같은 행의 수정으로, 행이 없어지면 새로고침으로 초점을 옮긴다', async () => {
    await open(path);
    await user.click(get('resolve-ticket-btn-pa-k1'));
    await settle();
    expect(screen.queryByTestId('resolve-ticket-btn-pa-k1')).not.toBeInTheDocument();
    expect(get('edit-ticket-btn-pa-k1')).toHaveFocus();

    const held = backend.hold('PATCH', /\/tickets\/pa-k2$/);
    await user.click(get('resolve-ticket-btn-pa-k2'));
    await held.succeed();
    await settle();
    expect(get('edit-ticket-btn-pa-k2')).toHaveFocus();

    const last = backend.hold('PATCH', PATCH1);
    await user.click(get('toggle-blocking-btn-pa-k1'));
    backend.projects.pa.tickets = [];
    await last.succeed();
    await settle();
    expect(within(get('tickets-panel')).getByRole('button', { name: '새로고침' })).toHaveFocus();
  });

  it('실패하면 초점을 두고 다시 누를 수 있다', async () => {
    const held = backend.hold('PATCH', PATCH1);
    await open(path);
    await user.click(get('resolve-ticket-btn-pa-k1'));
    await held.fail(500, 'INTERNAL_ERROR', '변경 실패');
    expect(get('resolve-ticket-btn-pa-k1')).toHaveFocus();
    await user.click(get('resolve-ticket-btn-pa-k1'));
    await settle();
    expect(backend.projects.pa.tickets[0].status).toBe('RESOLVED');
  });

  it('기다리는 동안 사용자가 옮긴 초점은 건드리지 않는다', async () => {
    const held = backend.hold('PATCH', PATCH1);
    await open(path);
    await user.click(get('toggle-blocking-btn-pa-k1'));
    await user.click(get('ticket-filter-kind'));
    await held.succeed();
    await settle();
    expect(get('ticket-filter-kind')).toHaveFocus();
  });

  it('Enter를 누르고 있어도 되풀이된 누름은 실행되지 않는다', async () => {
    await open(path);
    for (const id of ['toggle-blocking-btn-pa-k1', 'resolve-ticket-btn-pa-k1', 'edit-ticket-btn-pa-k1']) {
      expect(fireEvent.keyDown(get(id), { key: 'Enter' })).toBe(true);
      // false는 브라우저의 누름을 막았다는 뜻이다.
      expect(fireEvent.keyDown(get(id), { key: 'Enter', repeat: true })).toBe(false);
    }
  });
});

it.each(['/projects/pa?tab=tickets', '/tickets?projectId=pa&status=OPEN'])('해결한 행이 목록에서 빠진 뒤 Enter를 계속 눌러도 목록을 더 읽지 않는다 (%s)', async (path) => {
  await open(path);
  const held = backend.hold('PATCH', PATCH1);
  await user.click(get('resolve-ticket-btn-pa-k1'));
  backend.projects.pa.tickets = backend.projects.pa.tickets.slice(1);
  await held.succeed();
  await settle();
  const refresh = within(get('tickets-panel')).getByRole('button', { name: '새로고침' });
  expect(refresh).toHaveFocus();
  const calls = backend.calls.length;
  await holdEnter();
  expect(backend.calls).toHaveLength(calls);
  expect(backend.writes()).toHaveLength(1);
  expect(refresh).toHaveFocus();
  // 새로 누르면 읽는다.
  await user.keyboard('{Enter}');
  await settle();
  expect(backend.calls.length).toBeGreaterThan(calls);
});

describe('통과한 게이트에 연결된 티켓', () => {
  const select = () => get('ticket-gate-select') as HTMLSelectElement;
  const chosen = () => select().selectedOptions[0].textContent;
  beforeEach(() => {
    const state = backend.projects.pa;
    state.gates = [
      { ...state.gates[0], status: 'PASSED', passedAt: '2027-01-20T05:00:00Z' },
      { ...state.gates[0], id: 'pa-g2', seq: 2, stage: 'DESIGN', status: 'OPEN' },
      { ...state.gates[0], id: 'pa-g3', seq: 3, stage: 'VERIFY', status: 'PASSED' },
    ];
  });

  it('연결된 게이트를 통과로 표시하고, 그대로 저장하면 연결이 남는다', async () => {
    await open('/projects/pa?tab=tickets');
    await user.click(get('edit-ticket-btn-pa-k1'));
    expect(chosen()).toMatch(/\(PLAN\) \(통과\)$/);
    // 다른 통과한 게이트는 새로 연결할 수 없다.
    expect([...select().options].map((o) => o.value)).toEqual(['', 'pa-g', 'pa-g2']);
    await user.click(get('save-ticket-btn'));
    await settle();
    expect(backend.projects.pa.tickets[0].gateId).toBe('pa-g');
  });

  it('프로젝트 공통을 골라 연결을 푼다', async () => {
    await open('/projects/pa?tab=tickets');
    await user.click(get('edit-ticket-btn-pa-k1'));
    await user.selectOptions(select(), '');
    // 저장하기 전에는 되돌릴 수 있다.
    expect([...select().options].map((o) => o.value)).toContain('pa-g');
    await user.click(get('save-ticket-btn'));
    await settle();
    expect(backend.projects.pa.tickets[0].gateId).toBeNull();
  });

  it('새 티켓에는 통과한 게이트를 보이지 않는다', async () => {
    await open('/projects/pa?tab=tickets');
    await user.click(get('open-create-ticket-btn'));
    expect([...select().options].map((o) => o.value)).toEqual(['', 'pa-g2']);
  });
});
