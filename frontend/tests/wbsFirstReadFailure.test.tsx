import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 한 번도 읽지 못한 WBS를 작업이 없는 WBS로 보이지 않는다. */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const LIST = /^\/projects\/pa\/wbs$/;
const EMPTY = '등록된 WBS 작업이 없습니다.';

async function open({ locale = 'ko', tasks = true, status = 503 } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  if (!tasks) state.tasks = [];
  const backend = new FakeBackend(state).install();
  const first = backend.hold('GET', LIST);
  renderApp('/projects/pa?tab=wbs');
  await screen.findByTestId('wbs-tab');
  await settle();
  const user = userEvent.setup();
  expect(screen.queryByText(EMPTY)).toBeNull();
  await first.fail(status, 'INTERNAL_ERROR', '처음 조회 실패');
  const reads = () => backend.calls.filter((c) => LIST.test(c.path)).length;
  return { state, backend, user, reads };
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it.each([
  ['ko', '작업을 불러오지 못했습니다.', '목록 다시 불러오기'],
  ['en', 'The tasks could not be loaded.', 'Reload list'],
])('%s: 첫 조회가 실패하면 불러오지 못했다고 알리고, 다시 읽으면 작업을 보인다', async (locale, title, retry) => {
  const t = await open({ locale });
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(get('wbs-load-failed')).toHaveTextContent(title);
  expect(screen.getAllByText('처음 조회 실패')).toHaveLength(1);
  // 닫아서 이유와 다시 읽는 방법을 함께 잃지 않는다.
  expect(within(get('wbs-tab')).queryByRole('button', { name: '오류 닫기' })).toBeNull();

  const again = t.backend.hold('GET', LIST);
  const button = screen.getByRole('button', { name: retry });
  await t.user.click(button);
  expect(again.arrived()).toBe(true);
  expect(button).toHaveFocus();
  expect(screen.queryByText(EMPTY)).toBeNull();
  await again.fail(503, 'INTERNAL_ERROR', '두 번째 실패');
  expect(get('wbs-load-failed')).toBeInTheDocument();
  expect(screen.getByText('두 번째 실패')).toBeInTheDocument();
  expect(button).toHaveFocus();

  // 누르고 있는 Enter는 다시 읽지 않는다.
  const before = t.reads();
  expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
  expect(t.reads()).toBe(before);

  await t.user.keyboard('{Enter}');
  await settle();
  expect(get('wbs-tree-row-pa-t1')).toBeInTheDocument();
  expect(query('wbs-load-failed')).toBeNull();
  expect(screen.queryByRole('button', { name: retry })).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
});

it('다시 읽은 목록이 정말 비어 있으면 그때 작업이 없다고 알린다', async () => {
  const t = await open({ tasks: false });
  expect(screen.queryByText(EMPTY)).toBeNull();
  await t.user.click(get('error-retry-btn'));
  await settle();
  expect(screen.getByText(EMPTY)).toBeInTheDocument();
  expect(query('wbs-load-failed')).toBeNull();
});

it('다시 시도해도 같은 오류에는 단추가 없고, 새로고침으로 다시 읽는다', async () => {
  const t = await open({ status: 400 });
  expect(get('wbs-load-failed')).toBeInTheDocument();
  expect(query('error-retry-btn')).toBeNull();
  await t.user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
  await settle();
  expect(get('wbs-tree-row-pa-t1')).toBeInTheDocument();
});

it('한 번 읽은 뒤의 실패는 전처럼 행을 남기고 닫을 수 있다', async () => {
  const t = await open();
  await t.user.click(get('error-retry-btn'));
  await settle();
  const later = t.backend.hold('GET', LIST);
  await t.user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
  await later.fail(503, 'INTERNAL_ERROR', '나중 조회 실패');
  expect(screen.getByText('나중 조회 실패')).toBeInTheDocument();
  expect(get('wbs-tree-row-pa-t1')).toBeInTheDocument();
  expect(query('wbs-load-failed')).toBeNull();
  await t.user.click(within(get('wbs-tab')).getByRole('button', { name: '오류 닫기' }));
  expect(screen.queryByText('나중 조회 실패')).toBeNull();
  expect(get('wbs-tree-row-pa-t1')).toBeInTheDocument();
});
