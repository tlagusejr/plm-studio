import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { apiErrorResponse, jsonResponse } from './httpMocks';
import { FakeBackend, holdEnter, makeApproval, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 읽지 못한 것을 없는 것으로 말하지 않고, 오류를 닫은 뒤에도 다시 읽을 수 있다. */

let user: UserEvent;
let backend: FakeBackend;
const only = (path: string) => new RegExp(`^${path}$`);
const down = ['INTERNAL_ERROR', '잠시 응답할 수 없습니다'] as const;
const retryIn = (el: HTMLElement) => within(el).getByRole('button', { name: '다시 시도' });

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 3)).install();
});

const LISTS = [
  {
    name: '산출물 탭', at: '/projects/pa?tab=deliverables', read: '/projects/pa/deliverables', root: 'deliverables-tab', row: 'deliverable-row-pa-d1',
    failed: '산출물 목록을 불러오지 못했습니다.', none: '등록된 산출물이 없습니다.', clear: () => void (backend.projects.pa.deliverables = []),
  },
  {
    name: '티켓 탭', at: '/projects/pa?tab=tickets', read: '/projects/pa/tickets', root: 'tickets-panel', row: 'ticket-row-pa-k1',
    failed: '이슈/리스크 목록을 불러오지 못했습니다.', none: '조건에 맞는 이슈/리스크가 없습니다.', clear: () => void (backend.projects.pa.tickets = []),
  },
  {
    name: '결재함', at: '/approvals?box=sent', read: '/approvals\\?box=sent', root: 'approvals-page', row: 'approval-item-A',
    failed: '결재 목록을 불러오지 못했습니다.', none: '상신한 결재 이력이 없습니다.', clear: () => void (backend.approvals = []),
  },
];

describe.each(LISTS)('$name', ({ at, read, root, row, failed, none, clear }) => {
  beforeEach(() => void (backend.approvals = [makeApproval('A', 'pa', 'u-qa', 'u-pm')]));
  const area = () => screen.getByTestId(root);
  const failFirst = async () => {
    const held = backend.hold('GET', only(read));
    renderApp(at);
    await screen.findByTestId(root);
    await waitFor(() => expect(held.arrived()).toBe(true));
    await held.fail(503, ...down);
  };

  it('첫 조회가 실패하면 오류를 닫아도 불러오지 못했다고 말하고, 다시 시도하면 목록이 나온다', async () => {
    await failFirst();
    expect(screen.queryByText(none)).not.toBeInTheDocument();
    await user.click(within(area()).getByRole('button', { name: '오류 닫기' }));
    expect(screen.queryByText(none)).not.toBeInTheDocument();
    expect(screen.getByText(failed)).toBeInTheDocument();

    const again = backend.hold('GET', only(read));
    await user.click(retryIn(area()));
    await user.click(retryIn(area()));
    expect(backend.calls.filter((c) => only(read).test(c.path))).toHaveLength(2);
    await again.fail(503, ...down);
    expect(retryIn(area())).toHaveFocus();

    await user.click(retryIn(area()));
    await settle();
    expect(screen.getByTestId(row)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(within(area()).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(area()).getByRole('button', { name: '새로고침' })).toHaveFocus();
  });

  it('다시 시도한 Enter를 계속 눌러도 초점이 옮겨 간 새로고침을 실행하지 않는다', async () => {
    await failFirst();
    retryIn(area()).focus();
    await user.keyboard('{Enter}');
    await settle();
    const refresh = within(area()).getByRole('button', { name: '새로고침' });
    expect(refresh).toHaveFocus();
    const reads = backend.calls.length;
    await holdEnter();
    expect(backend.calls).toHaveLength(reads);
    expect(refresh).toHaveFocus();
  });

  it('읽어 보니 없을 때만 없다고 말한다', async () => {
    clear();
    await failFirst();
    await user.click(retryIn(area()));
    await settle();
    expect(screen.getByText(none)).toBeInTheDocument();

    // 비어 있던 목록을 다시 읽지 못했으면 지금도 비었는지 알 수 없다.
    const held = backend.hold('GET', only(read));
    await user.click(within(area()).getByRole('button', { name: '새로고침' }));
    await held.fail(503, ...down);
    expect(screen.queryByText(none)).not.toBeInTheDocument();
    expect(screen.getByText(failed)).toBeInTheDocument();
  });

  it('나중 조회가 실패하면 앞선 행을 남기고 오류 곁에서 다시 읽는다', async () => {
    renderApp(at);
    await screen.findByTestId(row);
    await settle();
    const held = backend.hold('GET', only(read));
    await user.click(within(area()).getByRole('button', { name: '새로고침' }));
    await held.fail(503, ...down);
    expect(screen.getByTestId(row)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(within(area()).getAllByRole('button', { name: '다시 시도' })).toHaveLength(1);
    await user.click(retryIn(area()));
    await settle();
    expect(screen.queryByText(/잠시 응답할 수 없습니다/)).not.toBeInTheDocument();
    expect(screen.getByTestId(row)).toBeInTheDocument();
  });
});

it('거절된 저장에는 다시 읽는 버튼을 붙이지 않는다', async () => {
  renderApp('/projects/pa?tab=tickets');
  await screen.findByTestId('ticket-row-pa-k1');
  await settle();
  const held = backend.hold('PATCH', /pa-k1$/);
  await user.click(screen.getByTestId('resolve-ticket-btn-pa-k1'));
  await held.fail(503, ...down);
  expect(screen.getByRole('alert')).toHaveTextContent(down[1]);
  expect(screen.queryByRole('button', { name: '다시 시도' })).not.toBeInTheDocument();
});

it('개정 이력을 읽지 못하면 개정이 없다고 하지 않고, 이력만 다시 읽는다', async () => {
  const path = '/projects/pa/deliverables/pa-d1/revisions';
  const held = backend.hold('GET', only(path));
  renderApp('/projects/pa?tab=deliverables');
  await waitFor(() => expect(held.arrived()).toBe(true));
  await held.fail(503, ...down);
  const panel = screen.getByTestId('revision-history-panel');
  await user.click(screen.getByRole('button', { name: '오류 닫기' }));
  expect(panel).toHaveTextContent('개정 이력을 불러오지 못했습니다.');
  expect(panel).not.toHaveTextContent('등록된 개정이 없습니다');
  const lists = backend.calls.filter((c) => c.path === '/projects/pa/deliverables').length;
  await user.click(retryIn(panel));
  await settle();
  expect(panel).toHaveTextContent('등록된 개정이 없습니다');
  expect(panel).toContainElement(document.activeElement as HTMLElement);
  expect(backend.calls.filter((c) => c.path === '/projects/pa/deliverables')).toHaveLength(lists);
});

it('결재 상세를 읽지 못하면 그 자리에서 다시 읽고, 실패한 결정에는 다시 읽는 버튼을 붙이지 않는다', async () => {
  backend.approvals = [makeApproval('A', 'pa', 'u-qa', 'u-pm')];
  const held = backend.hold('GET', only('/approvals/A'));
  renderApp('/approvals?box=mine', 'qa');
  await waitFor(() => expect(held.arrived()).toBe(true));
  await held.fail(503, ...down);
  const detail = screen.getByTestId('approval-detail');
  await user.click(retryIn(detail));
  await settle();
  expect(within(detail).getByRole('heading', { name: '결재 A' })).toBeInTheDocument();
  const decision = backend.hold('POST', /approve$/);
  await user.click(screen.getByTestId('approve-approval-btn'));
  await decision.fail(503, ...down);
  expect(within(detail).getByRole('alert')).toHaveTextContent(down[1]);
  expect(within(detail).queryByRole('button', { name: '다시 시도' })).not.toBeInTheDocument();
});

it('목록을 읽지 못한 오류는 다른 산출물의 이력을 읽어도 남는다', async () => {
  renderApp('/projects/pa?tab=deliverables');
  await screen.findByTestId('deliverable-row-pa-d1');
  await settle();
  const held = backend.hold('GET', only('/projects/pa/deliverables'));
  await user.click(within(screen.getByTestId('deliverables-tab')).getByRole('button', { name: '새로고침' }));
  await held.fail(503, ...down);
  await user.click(screen.getByTestId('deliverable-row-pa-d2'));
  await settle();
  expect(screen.getByRole('alert')).toHaveTextContent(down[1]);
});

describe('개요의 감사 기록과 PDM 연결', () => {
  const audit = () => screen.getByRole('region', { name: '최근 감사 로그' });
  const links = () => screen.getByRole('region', { name: 'PDM 모듈 연결' });
  const open = async () => {
    renderApp('/projects/pa?tab=overview');
    await screen.findByTestId('overview-tab');
    await settle();
  };

  it('한쪽의 첫 조회가 실패해도 다른 쪽은 보이고, 실패한 쪽만 다시 읽는다', async () => {
    const held = backend.hold('GET', only('/projects/pa/links'));
    await open();
    expect(audit()).toHaveTextContent('감사 기록이 없습니다.');
    await held.fail(503, ...down);
    expect(links()).toHaveTextContent('PDM 연결을 불러오지 못했습니다.');
    expect(links()).not.toHaveTextContent('연결된 PDM 항목이 없습니다');
    expect(within(audit()).queryByRole('button')).not.toBeInTheDocument();
    await user.click(retryIn(links()));
    await settle();
    expect(links()).toHaveTextContent('연결된 PDM 항목이 없습니다.');
    expect(links()).toHaveFocus();
    expect(backend.calls.filter((c) => c.path === '/projects/pa/audit')).toHaveLength(1);
  });

  it('감사 기록의 첫 조회가 실패하면 없다고 하거나 0건이라고 적지 않는다', async () => {
    const held = backend.hold('GET', only('/projects/pa/audit'));
    await open();
    await held.fail(503, ...down);
    expect(audit()).toHaveTextContent('감사 기록을 불러오지 못했습니다.');
    expect(audit()).not.toHaveTextContent('감사 기록이 없습니다');
    expect(audit()).not.toHaveTextContent('(0)');
    expect(links()).toHaveTextContent('연결된 PDM 항목이 없습니다.');
    await user.click(retryIn(audit()));
    await settle();
    expect(audit()).toHaveTextContent('감사 기록이 없습니다.');
    expect(audit()).toHaveFocus();
  });
});

describe('티켓 메뉴의 프로젝트 조회', () => {
  const loading = () => screen.queryByText('프로젝트 티켓 정보를 불러오는 중입니다...');

  it.each(['/projects/pa', '/projects/pa/gates', '/projects/pa/members'])('%s의 첫 조회가 실패하면 로딩을 끝내고 다시 읽게 한다', async (path) => {
    const held = backend.hold('GET', only(path));
    renderApp('/tickets?projectId=pa');
    await waitFor(() => expect(held.arrived()).toBe(true));
    expect(loading()).toBeInTheDocument();
    await held.fail(503, ...down);
    expect(screen.getByRole('alert')).toHaveTextContent(down[1]);
    expect(loading()).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '다시 시도' }));
    await settle();
    expect(screen.getByTestId('ticket-row-pa-k1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('티켓을 바꾼 뒤 프로젝트를 다시 읽지 못해도 앞선 행이 남는다', async () => {
    renderApp('/tickets?projectId=pa');
    await screen.findByTestId('ticket-row-pa-k1');
    await settle();
    const held = backend.hold('GET', only('/projects/pa'));
    await user.click(screen.getByTestId('resolve-ticket-btn-pa-k1'));
    await settle();
    await held.fail(503, ...down);
    expect(screen.getByTestId('ticket-row-pa-k1')).toHaveTextContent('해결됨');
    expect(screen.getByRole('alert')).toHaveTextContent(down[1]);
    // 내가 저장해 오른 버전을 다른 변경이라고 하지 않는다.
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '다시 시도' }));
    await settle();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('ticket-row-pa-k1')).toBeInTheDocument();
  });

  it('권한이 없어졌으면 다른 조회의 일시적인 실패가 먼저 와도 행을 남기지 않는다', async () => {
    renderApp('/tickets?projectId=pa');
    await screen.findByTestId('ticket-row-pa-k1');
    await settle();
    const gates = backend.hold('GET', only('/projects/pa/gates'));
    const project = backend.hold('GET', only('/projects/pa'));
    await user.click(screen.getByTestId('resolve-ticket-btn-pa-k1'));
    await settle();
    await gates.fail(503, ...down);
    await project.fail(403, 'FORBIDDEN', '볼 권한이 없습니다');
    expect(screen.queryByTestId('tickets-panel')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('볼 권한이 없습니다');
    expect(loading()).not.toBeInTheDocument();
  });

  it('일시적인 실패가 먼저 와도 뒤이어 온 권한 없음을 놓치지 않는다', async () => {
    renderApp('/tickets?projectId=pa');
    await screen.findByTestId('ticket-row-pa-k1');
    await settle();
    // 읽는 순서로도 일시적인 실패가 앞선다.
    const project = backend.hold('GET', only('/projects/pa'));
    const members = backend.hold('GET', only('/projects/pa/members'));
    await user.click(screen.getByTestId('resolve-ticket-btn-pa-k1'));
    await settle();
    await project.fail(503, ...down);
    await members.fail(403, 'FORBIDDEN', '볼 권한이 없습니다');
    expect(screen.queryByTestId('ticket-row-pa-k1')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('볼 권한이 없습니다');
  });

  it('다른 프로젝트로 옮기면 앞선 프로젝트의 행과 오류를 지운다', async () => {
    const app = renderApp('/tickets?projectId=pa');
    await screen.findByTestId('ticket-row-pa-k1');
    await settle();
    const held = backend.hold('GET', only('/projects/pb'));
    await app.go('/tickets?projectId=pb');
    await held.fail(503, ...down);
    expect(screen.queryByTestId('ticket-row-pa-k1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
  });
});

it('사용자를 바꾼 뒤 대시보드를 읽지 못하면 앞선 사용자의 수를 남기지 않는다', async () => {
  const inner = globalThis.fetch;
  let fail = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes('/dashboard?')) return inner(input, init);
    if (fail) return apiErrorResponse(503, ...down);
    return jsonResponse({
      activeCount: 41, overdueTaskCount: 42, blockingCount: 43, pendingMyCount: 44,
      page: 0, size: 50, totalProjects: 0, totalPages: 0, projects: [],
    });
  }) as typeof fetch;
  renderApp('/');
  expect(await screen.findByText('41')).toBeInTheDocument();
  fail = true;
  await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
  await settle();
  expect(screen.queryByText('41')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
});
