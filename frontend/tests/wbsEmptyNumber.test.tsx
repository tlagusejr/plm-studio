import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { parseMockRequest } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 비운 숫자 칸은 0이나 1로 바꿔 보내지 않는다. 그 칸에서 막고 나머지 입력은 그대로 둔다. */

const get = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const query = (id: string) => screen.queryByTestId(id);

const FIELDS = [
  ['진척률', 'task-progress-input', 'progress', '45', 45],
  ['가중치', 'task-weight-input', 'weight', '2.5', 2.5],
  ['정렬 순서', 'task-sortno-input', 'sortNo', '7', 7],
] as const;
const ZERO = [
  ['진척률', 'task-progress-input', 'progress'],
  ['정렬 순서', 'task-sortno-input', 'sortNo'],
] as const;

async function open(form: 'create' | 'edit', { role = 'PM' as 'PM' | 'MEMBER', group = false } = {}) {
  const state = makeProjectState('pa', 'A', 5);
  state.project.myRole = role;
  state.members[1].role = role === 'MEMBER' ? 'MEMBER' : 'APPROVER';
  Object.assign(state.tasks[0], { assigneeId: 'u-qa', progress: 80, weight: 3, isLeaf: !group });
  if (group) state.tasks[1].parentId = 'pa-t1';
  const backend = new FakeBackend(state).install();
  renderApp('/projects/pa?tab=wbs', role === 'PM' ? 'pm' : 'qa');
  const user = userEvent.setup();
  await screen.findByTestId('wbs-edit-pa-t1');
  await user.click(get(form === 'create' ? 'open-add-task-btn' : 'wbs-edit-pa-t1'));
  const title = role === 'PM' ? '입력한 이름' : 'A 작업1';
  if (role === 'PM') {
    await user.clear(get('task-title-input'));
    await user.type(get('task-title-input'), title);
  }
  const body = () => vi.mocked(fetch).mock.calls.map(([url, init]) => parseMockRequest(url, init))
    .filter((req) => req.method === 'PATCH' || req.method === 'POST').at(-1)?.body;
  return { backend, user, body, title };
}
type Opened = Awaited<ReturnType<typeof open>>;

async function expectRefused(t: Opened, input: string) {
  await t.user.clear(get(input));
  await t.user.click(get('save-task-btn'));
  await settle();
  expect(t.backend.writes()).toEqual([]);
  await t.user.type(get(input), '{Enter}');
  await settle();
  expect(t.backend.writes()).toEqual([]);
  expect(get(input)).toBeInvalid();
  expect(get(input).validity.valueMissing).toBe(true);
  expect(get(input)).toHaveValue(null);
  expect(get('task-title-input')).toHaveValue(t.title);
  expect(get('save-task-btn')).toBeEnabled();
}

describe.each(['create', 'edit'] as const)('PM %s', (form) => {
  it.each(FIELDS)('%s 칸을 비우면 보내지 않고, 값을 넣으면 그 값으로 저장한다', async (_label, input, field, typed, sent) => {
    const t = await open(form);
    await expectRefused(t, input);
    await t.user.type(get(input), typed);
    await t.user.click(get('save-task-btn'));
    await waitFor(() => expect(query('task-modal')).toBeNull());
    expect(t.backend.writes()).toHaveLength(1);
    expect(t.body()).toMatchObject({ title: t.title, [field]: sent });
  });

  it.each(ZERO)('직접 넣은 %s 0은 그대로 저장한다', async (_label, input, field) => {
    const t = await open(form);
    await t.user.clear(get(input));
    await t.user.type(get(input), '0');
    await t.user.click(get('save-task-btn'));
    await waitFor(() => expect(query('task-modal')).toBeNull());
    expect(t.body()).toMatchObject({ [field]: 0 });
  });

  it('가중치 0은 전처럼 막는다', async () => {
    const t = await open(form);
    await t.user.clear(get('task-weight-input'));
    await t.user.type(get('task-weight-input'), '0');
    await t.user.click(get('save-task-btn'));
    await settle();
    expect(get('task-weight-input').validity.rangeUnderflow).toBe(true);
    expect(t.backend.writes()).toEqual([]);
  });
});

it.each([['45', 45], ['0', 0]])('담당자가 진척률 칸을 비우면 보내지 않고, %s을(를) 넣으면 진척률만 저장한다', async (typed, sent) => {
  const t = await open('edit', { role: 'MEMBER' });
  await expectRefused(t, 'task-progress-input');
  await t.user.type(get('task-progress-input'), `${typed}{Enter}`);
  await waitFor(() => expect(query('task-modal')).toBeNull());
  expect(t.backend.writes()).toHaveLength(1);
  expect(t.body()).toEqual({ progress: sent });
});

it.each(FIELDS.slice(1))('그룹 작업도 %s 칸을 비우면 보내지 않고, 계산되는 진척률 때문에 막히지 않는다', async (_label, input, field, typed, sent) => {
  const t = await open('edit', { group: true });
  await expectRefused(t, input);
  await t.user.type(get(input), typed);
  await t.user.click(get('save-task-btn'));
  await waitFor(() => expect(query('task-modal')).toBeNull());
  expect(t.body()).toMatchObject({ [field]: sent });
  expect(t.body()).not.toHaveProperty('progress');
});
