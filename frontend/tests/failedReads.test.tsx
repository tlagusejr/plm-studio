import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 읽지 못한 것을 없는 것으로 말하지 않고, 오류를 닫은 뒤에도 다시 읽을 수 있다. */

let user: UserEvent;
let backend: FakeBackend;
const only = (path: string) => new RegExp(`^${path}$`);
const down = ['INTERNAL_ERROR', '잠시 응답할 수 없습니다'] as const;

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 3)).install();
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
