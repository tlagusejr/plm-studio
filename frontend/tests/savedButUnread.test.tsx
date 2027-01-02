import { beforeEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 저장은 됐는데 그 뒤의 목록 조회가 두 번 모두 실패해 저장 전 행이 화면에 남은 경우. */

let user: UserEvent;
let backend: FakeBackend;
const click = (testId: string) => user.click(screen.getByTestId(testId));
const notice = () => screen.queryByTestId('saved-unread-notice');
const retry = () => within(screen.getByTestId('saved-unread-notice')).getByRole('button', { name: '목록 다시 불러오기' });

const TABS = [
  {
    name: '산출물', path: '/projects/pa?tab=deliverables', list: /^\/projects\/pa\/deliverables$/, root: 'deliverables-tab',
    key: 'deliverables' as const, row: 'deliverable-row-pa-d1', edit: 'edit-deliverable-btn-pa-d1',
    create: 'open-create-deliverable-btn', title: 'slot-title-input', save: 'save-slot-btn', modal: 'deliverable-slot-modal',
    other: () => click('slot-required-checkbox'),
  },
  {
    name: '티켓', path: '/projects/pa?tab=tickets', list: /^\/projects\/pa\/tickets$/, root: 'tickets-panel',
    key: 'tickets' as const, row: 'ticket-row-pa-k1', edit: 'edit-ticket-btn-pa-k1',
    create: 'open-create-ticket-btn', title: 'ticket-title-input', save: 'save-ticket-btn', modal: 'ticket-modal',
    other: () => user.selectOptions(screen.getByTestId('ticket-severity-select'), 'HIGH'),
  },
  {
    name: '티켓 메뉴', path: '/tickets?projectId=pa', list: /^\/projects\/pa\/tickets$/, root: 'tickets-panel',
    key: 'tickets' as const, row: 'ticket-row-pa-k1', edit: 'edit-ticket-btn-pa-k1',
    create: 'open-create-ticket-btn', title: 'ticket-title-input', save: 'save-ticket-btn', modal: 'ticket-modal',
    other: () => user.selectOptions(screen.getByTestId('ticket-severity-select'), 'HIGH'),
  },
];

async function openTab(t: (typeof TABS)[number]) {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  renderApp(t.path);
  await screen.findByTestId(t.row);
  await settle();
}

it.each(TABS)('$name: 저장한 뒤 목록이 늦는 사이 새로 연 등록 폼도 저장된다', async (t) => {
  await openTab(t);
  await click(t.create);
  await user.type(screen.getByTestId(t.title), '첫째');
  const list = backend.hold('GET', t.list);
  await click(t.save);
  await settle();
  expect(list.arrived()).toBe(true);
  expect(screen.queryByTestId(t.modal)).not.toBeInTheDocument();

  await click(t.create);
  await list.succeed();
  await settle();
  await user.type(screen.getByTestId(t.title), '둘째');
  await click(t.save);
  await settle();
  expect(screen.queryByTestId(t.modal)).not.toBeInTheDocument();
  expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  expect(backend.projects.pa[t.key].map((item) => item.title)).toEqual(expect.arrayContaining(['첫째', '둘째']));
});

describe.each(TABS)('$name 저장 뒤 목록 조회 실패', (t) => {
  beforeEach(() => openTab(t));

  const setTitle = async (value: string) => {
    await user.clear(screen.getByTestId(t.title));
    await user.type(screen.getByTestId(t.title), value);
  };
  /** 저장하고, 저장 직후와 새 프로젝트 버전에 따른 목록 조회를 모두 실패시킨다. */
  const saveAndLoseLists = async () => {
    const reads = [backend.hold('GET', t.list), backend.hold('GET', t.list)];
    await click(t.save);
    await settle();
    for (const read of reads) await read.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    await settle();
    expect(screen.queryByTestId(t.modal)).not.toBeInTheDocument();
  };
  const rename = async () => {
    await click(t.edit);
    await setTitle('새 이름');
    await saveAndLoseLists();
  };
  const titles = () => backend.projects.pa[t.key].map((item) => item.title);

  it('이름을 바꾼 뒤 옛 행으로 연 폼은 거절되고, 바꾼 이름이 남는다', async () => {
    await rename();
    expect(screen.getByTestId(t.row)).toHaveTextContent(/A (산출물|티켓)1/);
    await click(t.edit);
    await t.other();
    await click(t.save);
    await settle();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
    expect(titles()[0]).toBe('새 이름');
    expect(within(screen.getByTestId(t.modal)).getByTestId('stale-version-banner')).toBeInTheDocument();
  });

  it('등록한 뒤 목록을 읽지 못해도 다른 항목을 이어서 등록할 수 있다', async () => {
    await click(t.create);
    await setTitle('첫째');
    await saveAndLoseLists();
    // 같은 항목을 다시 등록하지 않게 하는 것은 이 안내다.
    expect(notice()).toHaveTextContent('다시 등록하지 말고');
    await click(t.create);
    await setTitle('둘째');
    await click(t.save);
    await settle();
    expect(screen.queryByTestId(t.modal)).not.toBeInTheDocument();
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
    expect(titles()).toEqual(expect.arrayContaining(['첫째', '둘째']));
  });

  it('저장은 됐고 목록만 읽지 못했다고 알리며, 다시 읽으면 저장한 행이 보인다', async () => {
    await rename();
    expect(notice()).toHaveTextContent('저장했습니다');
    await user.click(screen.getByRole('button', { name: '오류 닫기' }));
    expect(notice()).toBeInTheDocument();

    const again = backend.hold('GET', t.list);
    await user.click(retry());
    await user.click(retry());
    await again.fail(503, 'INTERNAL_ERROR', '또 실패');
    expect(retry()).toHaveFocus();

    const writes = backend.writes().length;
    await user.click(retry());
    await settle();
    expect(notice()).not.toBeInTheDocument();
    expect(screen.getByTestId(t.row)).toHaveTextContent('새 이름');
    expect(within(screen.getByTestId(t.root)).getByRole('button', { name: '새로고침' })).toHaveFocus();
    expect(backend.writes()).toHaveLength(writes);
  });

  it('저장과 상관없는 조회 실패에는 저장했다고 말하지 않는다', async () => {
    const read = backend.hold('GET', t.list);
    await user.click(within(screen.getByTestId(t.root)).getByRole('button', { name: '새로고침' }));
    await read.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(screen.getByText(/목록 조회 실패/)).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
  });
});
