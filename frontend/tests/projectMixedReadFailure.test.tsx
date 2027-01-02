import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { FakeBackend, makeProjectState, renderApp, settle, type Held } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/** 한 번의 상세 조회에서 일시 실패와 거절이 함께 오면, 도착 순서와 관계없이 거절을 알리고 다시 읽기를 권하지 않는다. */

const PROJECT = /^\/projects\/pa$/;
const MEMBERS = /^\/projects\/pa\/members$/;
const retry = () => screen.queryByTestId('project-detail-retry');
const page = () => screen.getByTestId('project-detail-error');
const list = () => screen.getByRole('link', { name: '프로젝트 목록으로 돌아가기' });
const down = (held: Held) => held.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');

async function start() {
  const backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 3)).install();
  const { holdRead } = serveInServerOrder(backend);
  const project = holdRead(PROJECT);
  const members = holdRead(MEMBERS);
  const user = userEvent.setup();
  renderApp('/projects/pa?tab=wbs', 'qa');
  await settle();
  const reads = () => backend.calls.filter((call) => call.path.startsWith('/projects/pa')).length;
  return { backend, holdRead, project, members, user, reads };
}

it.each([[403, 'FORBIDDEN'], [401, 'UNAUTHENTICATED'], [404, 'NOT_FOUND']])(
  '일시 실패 뒤에 온 %i을 알리고 다시 읽기를 거둔다', async (status, code) => {
    const t = await start();
    await down(t.members);
    expect(retry()).toBeInTheDocument();
    const before = t.reads();
    await t.project.fail(status, code, '읽을 수 없음');
    expect(page()).toHaveTextContent(code);
    expect(page()).not.toHaveTextContent('상세 조회 실패');
    expect(retry()).toBeNull();
    // 늦은 답 하나만 더 기록될 뿐 스스로 다시 읽거나 쓰지 않는다.
    expect(t.reads()).toBe(before + 1);
    expect(t.backend.writes()).toEqual([]);
  });

it('거절 뒤에 온 일시 실패는 거절을 바꾸지 않는다', async () => {
  const t = await start();
  await t.project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  await down(t.members);
  expect(page()).toHaveTextContent('FORBIDDEN');
  expect(retry()).toBeNull();
});

it('다시 읽기 버튼에 있던 초점은 버튼이 사라지면 목록 링크로 간다', async () => {
  const t = await start();
  await down(t.members);
  await down(t.project);
  const project = t.holdRead(PROJECT);
  const members = t.holdRead(MEMBERS);
  retry()!.focus();
  await t.user.keyboard('{Enter}');
  await settle();
  await down(members);
  expect(retry()).toHaveFocus();
  await project.fail(403, 'FORBIDDEN', '읽을 수 없음');
  expect(retry()).toBeNull();
  expect(list()).toHaveFocus();
});

it('다시 읽기가 대신한 이전 조회의 거절은 새 화면을 바꾸지 않는다', async () => {
  const t = await start();
  await down(t.members);
  await t.user.click(retry()!);
  await settle();
  expect(screen.getByTestId('wbs-tab')).toHaveTextContent('A 작업1');
  await t.project.fail(403, 'FORBIDDEN', '늦은 거절');
  expect(screen.getByTestId('wbs-tab')).toHaveTextContent('A 작업1');
  expect(screen.queryByText('늦은 거절')).toBeNull();
});

it('둘 다 일시 실패이면 다시 읽기를 남긴다', async () => {
  const t = await start();
  await down(t.members);
  await down(t.project);
  expect(page()).toHaveTextContent('상세 조회 실패');
  expect(retry()).toBeInTheDocument();
});
