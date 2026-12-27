import { expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GateCheck } from '../src/api/types';
import { parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const checkPath = /^\/projects\/pa\/gates\/plan\/check$/;
const patchPath = /^\/projects\/pa\/gates\/launch$/;
const board = () => within(screen.getByTestId('gates-tab'));
const modal = () => screen.queryByTestId('gate-due-date-modal');
const input = () => screen.getByTestId('gate-due-date-input');
const save = () => screen.getByTestId('save-gate-due-btn');
const version = () => screen.getByTestId('project-header-version');
const change = (value: string) => fireEvent.change(input(), { target: { value } });

/** 06-15 저장 뒤 06-14 응답을 기다리는 동안 상세를 v6으로 복구하고 PLAN 점검까지 보류한 상태. */
async function pendingCheckAndSave(planStatus: 'OPEN' | 'IN_REVIEW' = 'OPEN') {
  const user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  const plan = state.gates[0];
  state.gates = [
    { ...plan, id: 'plan', status: planStatus, activeRequestId: planStatus === 'IN_REVIEW' ? 'request' : null },
    { ...plan, id: 'launch', seq: 4, stage: 'LAUNCH', status: 'LOCKED', dueDate: '2027-06-30' },
  ];
  const api = new FakeBackend(state).install();

  // 공용 도우미에는 점검 응답이 없어 성공 응답만 실제 계약 모양으로 바꾼다.
  let checkBody: GateCheck = { projectVersion: 6, eligible: true, violations: [] };
  const respond = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const response = await respond(url, init);
    return response.ok && checkPath.test(parseMockRequest(url, init).apiPath) ? Response.json(checkBody) : response;
  });

  const cancel = () => user.click(within(modal()!).getByRole('button', { name: '취소' }));
  const open = () => user.click(screen.getByTestId('edit-gate-due-btn-LAUNCH'));
  const startCheck = async () => {
    const held = api.hold('GET', checkPath);
    await user.click(screen.getByTestId('check-gate-btn-PLAN'));
    expect(held.arrived()).toBe(true);
    return held;
  };
  // 보낸 모든 쓰기의 날짜와 버전. 자동 재전송이 있으면 여기서 드러난다.
  const writes = () =>
    vi.mocked(fetch).mock.calls
      .map(([url, init]) => parseMockRequest(url, init))
      .filter((req) => req.method !== 'GET')
      .map((req) => [req.apiPath, req.ifMatch, req.body.dueDate]);

  renderApp('/projects/pa?tab=gates');
  await screen.findByTestId('edit-gate-due-btn-LAUNCH');
  await settle();
  const first = api.hold('PATCH', patchPath);
  await open();
  change('2027-06-15');
  await user.click(save());
  await cancel();
  await open();
  change('2027-06-14');
  const members = api.hold('GET', /^\/projects\/pa\/members$/);
  await first.succeed();
  const second = api.hold('PATCH', patchPath);
  await user.click(save());
  expect(second.arrived()).toBe(true);
  await members.fail(500, 'INTERNAL_ERROR', '멤버 조회 실패');
  await user.click(screen.getByRole('button', { name: '프로젝트 다시 불러오기' }));
  await settle();
  expect(version()).toHaveTextContent('v6');
  expect(modal()).toBeNull();
  const check = await startCheck();

  const sent = [
    ['/projects/pa/gates/launch', '"5"', '2027-06-15'],
    ['/projects/pa/gates/launch', '"5"', '2027-06-14'],
  ];
  const expectRecovered = () => {
    expect(within(modal()!).getByTestId('stale-version-banner')).toHaveTextContent('409 STALE_VERSION');
    expect(board().getAllByTestId('stale-reload-btn')).toHaveLength(1);
    expect(screen.queryByText(/PLAN 점검 실패/)).toBeNull();
    expect(input()).toHaveValue('2027-06-14');
    expect(save()).toBeEnabled();
    expect(state.gates[1].dueDate).toBe('2027-06-15');
    expect(state.project.projectVersion).toBe(6);
    expect(writes()).toEqual(sent);
  };
  return {
    user, state, second, check, sent, writes, open, cancel, startCheck, expectRecovered,
    setCheckBody: (body: GateCheck) => { checkBody = body; },
  };
}

it.each(['OPEN', 'IN_REVIEW'] as const)('자동 복구한 창의 충돌 안내와 복구 버튼을 늦은 점검 실패가 지우지 않는다 PLAN %s', async (status) => {
  const t = await pendingCheckAndSave(status);
  await t.second.succeed();
  t.expectRecovered();
  await t.check.fail(500, 'INTERNAL_ERROR', 'PLAN 점검 실패');
  t.expectRecovered();
  expect(screen.getByTestId('check-gate-btn-PLAN')).toBeEnabled();

  // 직접 다시 저장해도 처음 연 버전을 보낸다.
  await t.user.click(save());
  await settle();
  expect(t.writes()).toEqual([...t.sent, t.sent[1]]);
  expect(within(modal()!).getByTestId('stale-version-banner')).toBeVisible();

  // 창을 닫고 보드의 버튼으로 다시 읽은 뒤에는 새 버전으로 저장한다.
  await t.cancel();
  await t.user.click(board().getByTestId('stale-reload-btn'));
  await settle();
  expect(screen.queryByTestId('stale-version-banner')).toBeNull();
  await t.open();
  expect(input()).toHaveValue('2027-06-15');
  change('2027-06-14');
  await t.user.click(save());
  await settle();
  expect(modal()).toBeNull();
  expect(t.writes().slice(3)).toEqual([['/projects/pa/gates/launch', '"6"', '2027-06-14']]);
  expect(t.state.gates[1].dueDate).toBe('2027-06-14');
});

it('자동 복구 뒤 늦게 성공한 점검은 결과와 새 버전을 보드에 반영한다', async () => {
  const t = await pendingCheckAndSave();
  t.setCheckBody({
    projectVersion: 7,
    eligible: false,
    violations: [{ code: 'BLOCKING_TICKET_OPEN', entityId: 'ticket', message: '늦게 확인한 차단 티켓' }],
  });
  await t.second.succeed();
  await t.check.succeed();
  t.expectRecovered();
  expect(screen.getByTestId('gate-violations-PLAN')).toHaveTextContent('늦게 확인한 차단 티켓');
  expect(screen.getByTestId('remote-update-banner')).toHaveTextContent('v7');
  expect(version()).toHaveTextContent('v6');
});

it('점검이 먼저 실패하면 보드에 알리고 뒤이은 충돌 안내로 바꾼다', async () => {
  const t = await pendingCheckAndSave();
  await t.check.fail(500, 'INTERNAL_ERROR', 'PLAN 점검 실패');
  expect(board().getByTestId('api-error-banner')).toHaveTextContent('PLAN 점검 실패');
  expect(modal()).toBeNull();
  await t.second.succeed();
  t.expectRecovered();
});

it('직접 새로 연 창에는 이전 충돌과 늦은 점검 실패가 모두 섞이지 않는다', async () => {
  const t = await pendingCheckAndSave();
  await t.open();
  expect(input()).toHaveValue('2027-06-15');
  change('2027-06-13');
  await t.second.succeed();
  await t.check.fail(500, 'INTERNAL_ERROR', 'PLAN 점검 실패');
  expect(within(modal()!).queryByRole('alert')).toBeNull();
  expect(screen.queryByText(/PLAN 점검 실패/)).toBeNull();
  expect(input()).toHaveValue('2027-06-13');
  expect(t.writes()).toEqual(t.sent);
  await t.user.click(save());
  await settle();
  expect(modal()).toBeNull();
  expect(t.writes()).toEqual([...t.sent, ['/projects/pa/gates/launch', '"6"', '2027-06-13']]);
});

it('복구한 창을 닫은 뒤 새로 시작한 점검의 실패는 보드에 표시한다', async () => {
  const t = await pendingCheckAndSave();
  await t.second.succeed();
  await t.check.fail(500, 'INTERNAL_ERROR', 'PLAN 점검 실패');
  t.expectRecovered();
  await t.cancel();
  const next = await t.startCheck();
  await next.fail(500, 'INTERNAL_ERROR', '새 점검 실패');
  expect(board().getByTestId('api-error-banner')).toHaveTextContent('새 점검 실패');
  expect(t.writes()).toEqual(t.sent);
});
