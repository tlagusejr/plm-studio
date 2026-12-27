import { beforeEach, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

let backend: FakeBackend;
let user: ReturnType<typeof userEvent.setup>;
const input = () => screen.getByTestId<HTMLInputElement>('gate-due-date-input');
const save = () => screen.getByTestId('save-gate-due-btn');
const edit = () => user.click(screen.getByTestId('edit-gate-due-btn-PLAN'));
const change = (value: string) => fireEvent.change(input(), { target: { value } });
const holdSave = () => backend.hold('PATCH', /^\/projects\/pa\/gates\/pa-g$/);

beforeEach(async () => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  renderApp('/projects/pa?tab=gates');
  await screen.findByTestId('gate-card-PLAN');
  await settle();
});

it('저장 중 날짜와 중복 제출을 잠그고 실패하면 보낸 날짜를 다시 편집한다', async () => {
  const patch = holdSave();
  await edit();
  change('2027-06-15');
  await user.click(save());
  expect(patch.arrived()).toBe(true);
  expect(input()).toBeDisabled();
  expect(save()).toBeDisabled();
  expect(screen.getByRole('dialog')).toHaveTextContent('저장 중');
  change('2027-06-14');
  fireEvent.submit(input().form!);
  expect(backend.writes()).toHaveLength(1);
  await patch.fail(400, 'INVALID_INPUT', '날짜 저장 실패');
  expect(input()).toBeEnabled();
  expect(input()).toHaveValue('2027-06-15');
  change('2027-06-14');
  await user.click(save());
  await settle();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(backend.writes().map(w => w.ifMatch)).toEqual(['"5"', '"5"']);
});

it.each(['VIEWER', 'CANCELLED', 'COMPLETED', 'PASSED', '교체'])('재조회로 %s 상태가 되면 열린 창에서 전송할 수 없다', async (reason) => {
  const first = holdSave();
  await edit();
  await user.click(save());
  await user.click(within(screen.getByRole('dialog')).getByText('취소'));
  await edit();
  expect(input()).toBeEnabled();
  change('2027-06-15');
  const state = backend.projects.pa;
  if (reason === 'VIEWER') state.project.myRole = 'VIEWER';
  if (reason === 'CANCELLED' || reason === 'COMPLETED') state.project.status = reason;
  if (reason === 'PASSED') state.gates[0].status = 'PASSED';
  if (reason === '교체') state.gates[0].id = 'new-gate';
  await first.succeed();
  await settle();
  expect(screen.getByTestId('project-header-version')).toHaveTextContent('v6');
  expect(save()).toBeDisabled();
  expect(input()).toHaveValue('2027-06-15');
  expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeVisible();
  fireEvent.submit(input().form!);
  expect(backend.writes()).toHaveLength(1);
  await user.click(within(screen.getByRole('dialog')).getByText('취소'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('늦은 조건 점검 실패가 새 창의 예정일 저장 오류를 덮지 않는다', async () => {
  const check = backend.hold('GET', /\/gates\/pa-g\/check$/);
  await user.click(screen.getByTestId('check-gate-btn-PLAN'));
  const patch = holdSave();
  await edit();
  await user.click(save());
  await patch.fail(400, 'INVALID_INPUT', '날짜 저장 실패');
  await check.fail(500, 'INTERNAL_ERROR', '이전 점검 실패');
  expect(screen.getByRole('dialog')).toHaveTextContent('날짜 저장 실패');
  expect(screen.queryByText(/이전 점검 실패/)).toBeNull();
});

it('점검 중 상신 창을 열면 이전 오류가 보이지 않고 새 점검 실패는 보드에 표시한다', async () => {
  const check = backend.hold('GET', /\/gates\/pa-g\/check$/);
  await user.click(screen.getByTestId('check-gate-btn-PLAN'));
  await user.click(screen.getByTestId('open-submit-gate-btn-PLAN'));
  await check.fail(500, 'INTERNAL_ERROR', '이전 점검 실패');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('이전 점검 실패');
  await user.click(within(screen.getByRole('dialog')).getByText('취소'));
  const next = backend.hold('GET', /\/gates\/pa-g\/check$/);
  await user.click(screen.getByTestId('check-gate-btn-PLAN'));
  await next.fail(500, 'INTERNAL_ERROR', '현재 점검 실패');
  expect(screen.getByTestId('api-error-banner')).toHaveTextContent('현재 점검 실패');
});
