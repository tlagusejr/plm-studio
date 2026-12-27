import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Gate, Project } from '../src/api/types';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const gate = (seq: number, stage: Gate['stage'], status: Gate['status'], dueDate: string): Gate => ({
  id: `g${seq}`,
  seq,
  stage,
  status,
  dueDate,
  activeRequestId: null,
  passedAt: status === 'PASSED' ? '2027-02-01T00:00:00Z' : null,
  baselineId: null,
  violations: [],
});

let user: UserEvent;
let backend: FakeBackend;

function open(overrides: Partial<Project> = {}, tab = 'gates') {
  const state = makeProjectState('pa', 'A', 5);
  state.project = { ...state.project, ...overrides };
  state.gates = [
    gate(1, 'PLAN', 'PASSED', '2027-02-15'),
    gate(2, 'DESIGN', 'IN_REVIEW', '2027-04-01'),
    gate(3, 'VERIFY', 'LOCKED', '2027-05-16'),
    gate(4, 'LAUNCH', 'LOCKED', '2027-06-30'),
  ];
  backend = new FakeBackend(state).install();
  renderApp(`/projects/pa?tab=${tab}`);
}

const editButtons = () => screen.queryAllByRole('button', { name: /게이트 예정일 변경$/ }).map((b) => b.dataset.testid);
const dateInput = () => screen.getByTestId<HTMLInputElement>('gate-due-date-input');

beforeEach(() => {
  user = userEvent.setup();
});

describe('게이트 예정일 변경', () => {
  it('종료일을 앞당기다 거절되면 안내를 따라 게이트 예정일을 옮길 수 있다', async () => {
    open({}, 'overview');
    await screen.findByTestId('overview-tab');
    await settle();
    const patch = backend.hold('PATCH', /^\/projects\/pa$/);
    fireEvent.change(screen.getByTestId('overview-end-date'), { target: { value: '2027-06-15' } });
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await patch.fail(409, 'PERIOD_CONFLICT', '프로젝트 기간을 변경할 수 없습니다.', [
      { code: 'GATE_DUE_OUT_OF_RANGE', message: 'LAUNCH 게이트 예정일이 프로젝트 기간을 벗어납니다.', entityId: 'g4' },
    ]);
    const banner = screen.getByTestId('api-error-banner');
    expect(banner).toHaveTextContent('LAUNCH 게이트 예정일이 프로젝트 기간을 벗어납니다.');
    await user.click(within(banner).getByRole('button', { name: /LAUNCH 게이트 예정일/ }));

    await user.click(await screen.findByTestId('edit-gate-due-btn-LAUNCH'));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('출시 (LAUNCH) 게이트 예정일 변경');
    expect(dateInput()).toHaveValue('2027-06-30');
    fireEvent.change(dateInput(), { target: { value: '2027-06-15' } });
    await user.click(screen.getByTestId('save-gate-due-btn'));
    await settle();

    expect(screen.queryByTestId('gate-due-date-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('gate-card-LAUNCH')).toHaveTextContent('2027-06-15');
    expect(screen.getByTestId('edit-gate-due-btn-LAUNCH')).toHaveFocus();
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa/gates/g4', ifMatch: '"5"' });
  });

  it('통과하지 않은 게이트에서만, 진행 중인 프로젝트의 PM에게만 보인다', async () => {
    open();
    await screen.findByTestId('gate-card-PLAN');
    expect(editButtons()).toEqual(['edit-gate-due-btn-DESIGN', 'edit-gate-due-btn-VERIFY', 'edit-gate-due-btn-LAUNCH']);
  });

  it.each<[string, Partial<Project>]>([
    ['MEMBER', { myRole: 'MEMBER' }],
    ['APPROVER', { myRole: 'APPROVER' }],
    ['VIEWER', { myRole: 'VIEWER' }],
    ['ADMIN 조회', { myRole: null }],
    ['취소된 프로젝트', { status: 'CANCELLED' }],
  ])('%s에는 변경 버튼이 없다', async (_, overrides) => {
    open(overrides);
    await screen.findByTestId('gate-card-LAUNCH');
    expect(editButtons()).toEqual([]);
  });

  it('프로젝트 기간을 벗어난 날짜나 빈 값은 보내지 않는다', async () => {
    open();
    await user.click(await screen.findByTestId('edit-gate-due-btn-LAUNCH'));
    expect(dateInput()).toHaveAccessibleDescription('프로젝트 기간 2027-01-01 ~ 2027-06-30 안에서 고르세요.');
    for (const value of ['2026-12-31', '2027-07-01', '']) {
      fireEvent.change(dateInput(), { target: { value } });
      expect(dateInput().validity.valid).toBe(false);
      await user.click(screen.getByTestId('save-gate-due-btn'));
    }
    expect(backend.writes()).toEqual([]);
  });
});
