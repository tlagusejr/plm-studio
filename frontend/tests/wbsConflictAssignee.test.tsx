import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 비교할 서버 담당자가 화면의 멤버 목록에 없으면 이름을 먼저 찾는다. */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const MEMBERS = /^\/projects\/pa\/members$/;

/** 내가 담당자를 나로 바꾸는 사이, 다른 PM이 새 멤버를 추가해 담당자로 지정했다. 저장은 이미 거절됐다. */
async function openRefused({ locale = 'ko', added = true } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const state = makeProjectState('pa', 'A', 5);
  const backend = new FakeBackend(state).install();
  renderApp('/projects/pa?tab=wbs');
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
  await user.selectOptions(get('task-assignee-select'), 'u-pm');
  if (added) state.members.push({ userId: 'u-new', displayName: '새담당', role: 'MEMBER' });
  state.tasks = state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, assigneeId: 'u-new' } : task));
  state.project = { ...state.project, projectVersion: 7 };
  await user.click(get('save-task-btn'));
  await settle();
  const memberReads = () => backend.calls.filter((c) => MEMBERS.test(c.path)).length;
  return { state, backend, user, memberReads };
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it('이름을 찾은 뒤에 비교를 보이고, 고른 서버 담당자로 저장한다', async () => {
  const t = await openRefused();
  const held = t.backend.hold('GET', MEMBERS);
  await t.user.click(get('task-compare-btn'));
  await settle();
  expect(held.arrived()).toBe(true);
  expect(query('task-conflict-review')).toBeNull();
  expect(get('task-compare-btn')).toHaveAttribute('aria-disabled', 'true');

  await held.succeed();
  expect(get('task-conflict-assigneeId')).toHaveTextContent('서버 값: 새담당');
  expect(query('task-conflict-assignee-unknown')).toBeNull();
  await t.user.click(get('task-conflict-assigneeId-server'));
  await t.user.click(get('task-conflict-apply'));
  await settle();
  expect(get('task-assignee-select')).toHaveDisplayValue('새담당 (MEMBER)');
  await t.user.click(get('save-task-btn'));
  await waitFor(() => expect(query('task-modal')).toBeNull());
  expect(t.backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"7"']);
});

it.each([
  ['ko', '조회 실패', /서버 담당자의 이름을 확인하지 못했습니다/],
  ['en', '조회 실패', /The name of the server assignee could not be found/],
  ['ko', '목록에 없음', /서버 담당자의 이름을 확인하지 못했습니다/],
])('%s, %s: 알리고도 고를 수 있으며, 다시 확인하면 이름을 다시 찾는다', async (locale, how, text) => {
  const t = await openRefused({ locale, added: how === '조회 실패' });
  const held = t.backend.hold('GET', MEMBERS);
  await t.user.click(get('task-compare-btn'));
  await settle();
  if (how === '조회 실패') await held.fail(503, 'INTERNAL_ERROR', '멤버 조회 실패');
  else await held.succeed();
  expect(get('task-conflict-assignee-unknown')).toHaveTextContent(text);
  expect(get('task-conflict-assigneeId-server')).toBeEnabled();
  await t.user.click(get('task-conflict-assigneeId-server'));
  expect(get('task-conflict-assigneeId-server')).toBeChecked();

  if (how !== '조회 실패') t.state.members.push({ userId: 'u-new', displayName: '새담당', role: 'MEMBER' });
  await t.user.click(get('task-compare-btn'));
  await settle();
  expect(query('task-conflict-assignee-unknown')).toBeNull();
  expect(get('task-conflict-assigneeId')).toHaveTextContent('새담당');
});

it('이름을 찾는 사이 창을 닫으면 늦은 답이 다음 창을 바꾸지 않는다', async () => {
  const t = await openRefused();
  const held = t.backend.hold('GET', MEMBERS);
  await t.user.click(get('task-compare-btn'));
  await settle();
  await t.user.keyboard('{Escape}');
  await settle();
  await t.user.click(get('wbs-edit-pa-t2'));
  await held.succeed();
  expect(query('task-conflict')).toBeNull();
  expect(get('task-title-input')).toHaveValue('A 작업2');
});

it('이미 아는 담당자면 멤버를 다시 읽지 않는다', async () => {
  const t = await openRefused();
  t.state.tasks = t.state.tasks.map((task) => ({ ...task, assigneeId: 'u-qa' }));
  const before = t.memberReads();
  await t.user.click(get('task-compare-btn'));
  await settle();
  expect(get('task-conflict-assigneeId')).toHaveTextContent('이품질 QA');
  expect(t.memberReads()).toBe(before);
});
