import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const GROUP_REFUSAL = '진행 중인 작업은 그룹으로 바꿀 수 없습니다.';
const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);

/** pa-t1은 진행 중(25%)이고 pa-t2는 시작 전이다. */
async function open() {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'ko');
  const state = makeProjectState('pa', 'A', 5);
  state.project.myRole = 'PM';
  Object.assign(state.tasks[0], { progress: 25 });
  const backend = new FakeBackend(state).install();
  renderApp('/projects/pa?tab=wbs', 'pm');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  return { state, backend, user };
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('진행 중인 작업을 그룹으로 만들려는 저장', () => {
  const refuse = { code: 'NOT_A_LEAF', entityId: 'pa-t1', message: GROUP_REFUSAL } as const;

  it.each([
    ['하위 작업 추가', 'POST', /\/projects\/pa\/tasks$/, async (t: Awaited<ReturnType<typeof open>>) => {
      await t.user.click(get('open-add-task-btn'));
      await t.user.type(get('task-title-input'), '새 하위 작업');
    }],
    ['상위 작업으로 선택', 'PATCH', /\/tasks\/pa-t2$/, async (t: Awaited<ReturnType<typeof open>>) => {
      await t.user.click(get('wbs-edit-pa-t2'));
      await t.user.clear(get('task-title-input'));
      await t.user.type(get('task-title-input'), '새 하위 작업');
    }],
  ] as const)('%s: 서버의 이유를 보이고 입력과 저장 버튼을 그대로 둔다', async (_name, method, path, fill) => {
    const t = await open();
    await fill(t);
    await t.user.selectOptions(get('task-parent-select'), 'pa-t1');
    const held = t.backend.hold(method, path);
    await t.user.click(get('save-task-btn'));
    await held.fail(409, 'INVALID_TRANSITION', GROUP_REFUSAL, [refuse]);

    expect(get('task-modal')).toHaveTextContent(GROUP_REFUSAL);
    expect(query('task-conflict')).toBeNull();
    expect(query('task-compare-btn')).toBeNull();
    expect(get('save-task-btn')).toBeEnabled();
    expect(get('task-title-input')).toHaveValue('새 하위 작업');
    expect(get('task-parent-select')).toHaveValue('pa-t1');

    // 다른 상위 작업을 고르면 같은 창에서 바로 저장된다.
    await t.user.selectOptions(get('task-parent-select'), '');
    await t.user.click(get('save-task-btn'));
    await waitFor(() => expect(query('task-modal')).toBeNull());
    expect(t.backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
  });

  it('종료된 프로젝트의 거절은 그대로 최신 내용을 확인하게 한다', async () => {
    const t = await open();
    await t.user.click(get('wbs-edit-pa-t2'));
    const held = t.backend.hold('PATCH', /\/tasks\/pa-t2$/);
    await t.user.click(get('save-task-btn'));
    t.state.project = { ...t.state.project, status: 'COMPLETED', projectVersion: 6 };
    await held.fail(409, 'INVALID_TRANSITION', '종료된 프로젝트입니다.');
    expect(get('save-task-btn')).toBeDisabled();
    await t.user.click(get('task-compare-btn'));
    await settle();
    expect(get('task-conflict-closed')).toBeInTheDocument();
  });
});

describe('충돌 안내의 버튼을 Enter로 누르고 있을 때', () => {
  /** 브라우저처럼 그때 초점이 있는 버튼에 keydown을 보내고, 막지 않았으면 누른다. */
  const pressEnter = async (repeat: boolean) => {
    const target = document.activeElement as HTMLButtonElement;
    if (fireEvent.keyDown(target, { key: 'Enter', code: 'Enter', repeat }) && !target.disabled) {
      fireEvent.click(target, { detail: 0 });
    }
    await settle();
  };

  it.each(['task-conflict-apply', 'task-conflict-use-server'])('%s: 저장은 새로 누를 때만 한 번 보낸다', async (button) => {
    const t = await open();
    await t.user.click(get('wbs-edit-pa-t1'));
    await t.user.clear(get('task-progress-input'));
    await t.user.type(get('task-progress-input'), '60');
    t.state.project = { ...t.state.project, projectVersion: 6 };
    await t.user.click(get('save-task-btn'));
    await settle();
    await t.user.click(get('task-compare-btn'));
    await settle();

    get(button).focus();
    await pressEnter(false);
    expect(get('save-task-btn')).toHaveFocus();
    for (let i = 0; i < 3; i += 1) await pressEnter(true);
    expect(t.backend.writes().map((w) => w.ifMatch)).toEqual(['"5"']);
    expect(get('save-task-btn')).toHaveFocus();
    fireEvent.keyUp(get('save-task-btn'), { key: 'Enter' });

    await pressEnter(false);
    await waitFor(() => expect(query('task-modal')).toBeNull());
    expect(t.backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  });
});
