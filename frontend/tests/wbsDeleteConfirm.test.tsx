import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);

async function openWbs(change?: (state: ReturnType<typeof makeProjectState>) => void, locale = 'ko') {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  change?.(state);
  const backend = new FakeBackend(state).install();
  renderApp('/projects/pa?tab=wbs');
  await screen.findByTestId('wbs-tree-row-pa-t1');
  return { state, backend, user: userEvent.setup() };
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('WBS 작업 삭제 확인', () => {
  it.each([['ko', '작업 삭제: A 작업1', '취소'], ['en', 'Delete task: A 작업1', 'Cancel']])(
    '%s: 이름을 밝히고, 취소하면 아무것도 보내지 않고 누른 버튼으로 돌아간다',
    async (locale, name, cancel) => {
      const { backend, user } = await openWbs(undefined, locale);
      get('wbs-delete-pa-t1').focus();
      await user.keyboard('{Enter}');
      const dialog = screen.getByRole('dialog', { name });
      expect(get('delete-task-name')).toHaveTextContent('"A 작업1"');
      await user.click(within(dialog).getByRole('button', { name: cancel }));
      expect(query('delete-task-modal')).toBeNull();
      expect(get('wbs-delete-pa-t1')).toHaveFocus();
      expect(backend.writes()).toEqual([]);
    },
  );

  it('목록에서 두 번 눌러도 한 번만 지우고 초점을 남긴다', async () => {
    const { backend, user } = await openWbs();
    const held = backend.hold('DELETE', /\/tasks\/pa-t1$/);
    await user.click(get('wbs-delete-pa-t1'));
    await user.dblClick(get('confirm-delete-task-btn'));
    expect(held.arrived()).toBe(true);
    expect(backend.writes()).toEqual([{ method: 'DELETE', path: '/projects/pa/tasks/pa-t1', ifMatch: '"5"' }]);
    expect(get('wbs-delete-pa-t2')).toBeDisabled();
    expect(document.body).not.toHaveFocus();
    await held.succeed();
    expect(backend.writes()).toHaveLength(1);
  });

  it('편집 창에서 취소하면 저장하지 않은 입력이 그대로 있다', async () => {
    const { backend, user } = await openWbs();
    await user.click(get('wbs-edit-pa-t1'));
    await user.type(get('task-title-input'), '  고침 ');
    await user.click(get('task-modal-delete-btn'));
    expect(get('delete-task-unsaved')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(query('delete-task-modal')).toBeNull();
    expect(get('task-title-input')).toHaveValue('A 작업1  고침 ');
    expect(get('task-modal-delete-btn')).toHaveFocus();
    expect(backend.writes()).toEqual([]);
  });

  it('편집 창의 삭제가 거절되면 입력을 둔 채 창 안에 알린다', async () => {
    const { backend, user } = await openWbs();
    await user.click(get('wbs-edit-pa-t1'));
    await user.type(get('task-title-input'), ' 고침');
    const held = backend.hold('DELETE', /\/tasks\/pa-t1$/);
    await user.click(get('task-modal-delete-btn'));
    await user.click(get('confirm-delete-task-btn'));
    expect(get('save-task-btn')).toBeDisabled();
    await held.fail(409, 'REFERENCE_IN_USE', '하위 작업이 있습니다.');
    expect(within(get('task-modal')).getByRole('alert')).toHaveTextContent('하위 작업이 있습니다.');
    expect(get('task-title-input')).toHaveValue('A 작업1 고침');
    expect(get('save-task-btn')).toBeEnabled();
  });

  it('편집 창에서 확인하면 창을 닫고 지운다', async () => {
    const { backend, user } = await openWbs();
    await user.click(get('wbs-edit-pa-t1'));
    await user.click(get('task-modal-delete-btn'));
    expect(query('delete-task-unsaved')).toBeNull();
    await user.click(get('confirm-delete-task-btn'));
    await settle();
    expect(query('task-modal')).toBeNull();
    expect(backend.writes()).toHaveLength(1);
  });

  it('PM이 아니면 편집 창에도 삭제가 없다', async () => {
    const { user } = await openWbs((state) => {
      state.project.myRole = 'MEMBER';
      state.tasks[0].assigneeId = 'u-pm';
    });
    expect(query('wbs-delete-pa-t1')).toBeNull();
    await user.click(get('wbs-edit-pa-t1'));
    expect(query('task-modal-delete-btn')).toBeNull();
  });
});

describe('WBS 지연 필터', () => {
  const nested = (state: ReturnType<typeof makeProjectState>) => {
    const [parent, child] = state.tasks;
    Object.assign(parent, { isLeaf: false });
    Object.assign(child, { parentId: parent.id, startDate: '2020-01-01', endDate: '2020-01-31' });
  };

  it('강제로 펼친 행에는 접기 버튼이 없고, 해제하면 접어 둔 상태가 돌아온다', async () => {
    const { user } = await openWbs(nested);
    await user.click(get('wbs-toggle-pa-t1'));
    expect(query('wbs-tree-row-pa-t2')).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: '지연 작업만 보기' }));
    expect(get('wbs-tree-row-pa-t2')).toBeInTheDocument();
    expect(query('wbs-toggle-pa-t1')).toBeNull();
    await user.click(get('wbs-filter-reset'));
    expect(screen.getByRole('checkbox', { name: '지연 작업만 보기' })).toHaveFocus();
    expect(query('wbs-tree-row-pa-t2')).toBeNull();
    expect(get('wbs-toggle-pa-t1')).toBeInTheDocument();
  });

  it('지연이 없는 것과 작업이 없는 것을 구분한다', async () => {
    const { user } = await openWbs((state) => state.tasks.forEach((task) => Object.assign(task, { progress: 100 })));
    await user.click(screen.getByRole('checkbox', { name: '지연 작업만 보기' }));
    expect(get('wbs-filter-empty')).toHaveTextContent('지연된 작업이 없습니다.');
    expect(screen.queryByText('등록된 WBS 작업이 없습니다.')).toBeNull();
    await user.click(get('wbs-filter-reset'));
    expect(get('wbs-tree-row-pa-t1')).toBeInTheDocument();
  });
});
