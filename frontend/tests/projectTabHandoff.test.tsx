import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Revision } from '../src/api/types';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/**
 * 저장하는 동안 같은 프로젝트의 다른 탭으로 옮겨도, 저장이 끝나면 프로젝트를 다시 읽어 다음 탭이 새 버전으로 저장한다.
 * 요청의 순서와 횟수도 함께 고정한다.
 */

type Tab = 'overview' | 'gates' | 'wbs' | 'deliverables' | 'tickets';

let user: UserEvent;
let backend: FakeBackend;

const click = (testId: string) => user.click(screen.getByTestId(testId));
const version = () => screen.getByTestId('project-header-version');

beforeEach(() => {
  user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  state.members.push({ userId: 'u-pm2', displayName: '정프로 PM', role: 'PM' });
  const draft: Revision = {
    id: 'pa-d2-r1',
    revNo: 1,
    status: 'DRAFT',
    note: null,
    fileName: 'd2.pdf',
    sizeBytes: 1,
    sha256: 'a'.repeat(64),
    mimeType: null,
    storageKey: null,
    createdBy: 'u-pm',
    createdAt: '2026-12-22T01:00:00Z',
  };
  state.deliverables[1].currentRevision = draft;
  state.revisions['pa-d2'] = [draft];
  // 가짜 서버가 기본으로 다루지 않는 쓰기도 버전을 올리게 한다.
  Object.assign(state, { owner: [], cancel: [], dependencies: [] });
  backend = new FakeBackend(state).install();

  // 의존선 삭제 버튼이 보이도록 WBS 응답에만 의존선을 하나 넣는다.
  const inner = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const res = await inner(input, init);
    if (!String(input).endsWith('/projects/pa/wbs')) return res;
    const body = await res.json();
    const dependencies = [{ id: 'dep-1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' }];
    return new Response(JSON.stringify({ ...body, dependencies }), {
      status: res.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
});

interface TabWrite {
  tab: Tab;
  name: string;
  method: string;
  path: string;
  write: () => Promise<void>;
  next: Tab;
}

const WRITES: TabWrite[] = [
  {
    tab: 'overview',
    name: '기본 정보 저장',
    method: 'PATCH',
    path: '/projects/pa',
    write: () => click('save-project-meta-btn'),
    next: 'gates',
  },
  {
    tab: 'overview',
    name: '멤버 역할 변경',
    method: 'PUT',
    path: '/projects/pa/members/u-qa',
    write: () => user.selectOptions(screen.getByTestId('member-role-select-u-qa'), 'VIEWER'),
    next: 'wbs',
  },
  {
    tab: 'overview',
    name: '멤버 해제',
    method: 'DELETE',
    path: '/projects/pa/members/u-qa',
    write: () => user.click(screen.getByRole('button', { name: '이품질 QA 해제' })),
    next: 'deliverables',
  },
  {
    tab: 'overview',
    name: '소유자 변경',
    method: 'PUT',
    path: '/projects/pa/owner',
    write: async () => {
      await click('member-make-owner-u-pm2');
      await click('project-owner-change-submit');
    },
    next: 'tickets',
  },
  {
    tab: 'overview',
    name: '프로젝트 취소',
    method: 'POST',
    path: '/projects/pa/cancel',
    write: async () => {
      await click('open-cancel-project-btn');
      await user.type(screen.getByTestId('cancel-reason-input'), '중단');
      await click('confirm-cancel-project-btn');
    },
    next: 'wbs',
  },
  {
    tab: 'gates',
    name: '게이트 상신',
    method: 'POST',
    path: '/projects/pa/gates/pa-g/submit',
    write: async () => {
      await click('open-submit-gate-btn-PLAN');
      await click('gate-approver-checkbox-u-qa');
      await click('confirm-submit-gate-btn');
    },
    next: 'overview',
  },
  {
    tab: 'wbs',
    name: '작업 추가',
    method: 'POST',
    path: '/projects/pa/tasks',
    write: async () => {
      await click('open-add-task-btn');
      await user.type(screen.getByTestId('task-title-input'), '새 작업');
      await click('save-task-btn');
    },
    next: 'tickets',
  },
  {
    tab: 'wbs',
    name: '작업 수정',
    method: 'PATCH',
    path: '/projects/pa/tasks/pa-t1',
    write: async () => {
      await click('wbs-edit-pa-t1');
      await click('save-task-btn');
    },
    next: 'gates',
  },
  {
    tab: 'wbs',
    name: '작업 삭제',
    method: 'DELETE',
    path: '/projects/pa/tasks/pa-t1',
    write: () => click('wbs-delete-pa-t1'),
    next: 'deliverables',
  },
  {
    tab: 'wbs',
    name: '의존선 추가',
    method: 'POST',
    path: '/projects/pa/dependencies',
    write: async () => {
      await click('open-add-dependency-btn');
      await user.selectOptions(screen.getByTestId('dep-pred-select'), 'pa-t1');
      await user.selectOptions(screen.getByTestId('dep-succ-select'), 'pa-t2');
      await click('save-dep-btn');
    },
    next: 'overview',
  },
  {
    tab: 'wbs',
    name: '의존선 삭제',
    method: 'DELETE',
    path: '/projects/pa/dependencies/dep-1',
    write: () => user.click(within(screen.getByTestId('dep-row-dep-1')).getByRole('button')),
    next: 'tickets',
  },
  {
    tab: 'deliverables',
    name: '산출물 등록',
    method: 'POST',
    path: '/projects/pa/deliverables',
    write: async () => {
      await click('open-create-deliverable-btn');
      await user.type(screen.getByTestId('slot-title-input'), '새 산출물');
      await click('save-slot-btn');
    },
    next: 'wbs',
  },
  {
    tab: 'deliverables',
    name: '산출물 수정',
    method: 'PATCH',
    path: '/projects/pa/deliverables/pa-d1',
    write: async () => {
      await click('edit-deliverable-btn-pa-d1');
      await click('save-slot-btn');
    },
    next: 'tickets',
  },
  {
    tab: 'deliverables',
    name: '개정 등록',
    method: 'POST',
    path: '/projects/pa/deliverables/pa-d1/revisions',
    write: async () => {
      await click('new-revision-btn-pa-d1');
      await click('save-revision-btn');
    },
    next: 'gates',
  },
  {
    tab: 'deliverables',
    name: '개정 상신',
    method: 'POST',
    path: '/projects/pa/deliverables/pa-d2/revisions/pa-d2-r1/submit',
    write: async () => {
      await click('submit-revision-btn-pa-d2');
      await click('rev-approver-checkbox-u-qa');
      await click('confirm-submit-revision-btn');
    },
    next: 'overview',
  },
  {
    tab: 'tickets',
    name: '티켓 등록',
    method: 'POST',
    path: '/projects/pa/tickets',
    write: async () => {
      await click('open-create-ticket-btn');
      await user.type(screen.getByTestId('ticket-title-input'), '새 티켓');
      await click('save-ticket-btn');
    },
    next: 'deliverables',
  },
  {
    tab: 'tickets',
    name: '티켓 수정',
    method: 'PATCH',
    path: '/projects/pa/tickets/pa-k1',
    write: async () => {
      await click('edit-ticket-btn-pa-k1');
      await click('save-ticket-btn');
    },
    next: 'overview',
  },
  {
    tab: 'tickets',
    name: '차단 전환',
    method: 'PATCH',
    path: '/projects/pa/tickets/pa-k1',
    write: () => click('toggle-blocking-btn-pa-k1'),
    next: 'wbs',
  },
];

/** 다음 탭에서 하는 저장. */
const NEXT_WRITE: Record<Tab, { method: string; path: string; write: () => Promise<void> }> = {
  overview: { method: 'PATCH', path: '/projects/pa', write: () => click('save-project-meta-btn') },
  gates: {
    method: 'POST',
    path: '/projects/pa/gates/pa-g/submit',
    write: async () => {
      await click('open-submit-gate-btn-PLAN');
      await click('gate-approver-checkbox-u-qa');
      await click('confirm-submit-gate-btn');
    },
  },
  wbs: { method: 'DELETE', path: '/projects/pa/tasks/pa-t2', write: () => click('wbs-delete-pa-t2') },
  deliverables: {
    method: 'PATCH',
    path: '/projects/pa/deliverables/pa-d1',
    write: async () => {
      await click('edit-deliverable-btn-pa-d1');
      await click('save-slot-btn');
    },
  },
  tickets: { method: 'PATCH', path: '/projects/pa/tickets/pa-k2', write: () => click('toggle-blocking-btn-pa-k2') },
};

const exact = (path: string) => new RegExp(`^${path}$`);

async function openTab(tab: Tab) {
  renderApp(`/projects/pa?tab=${tab}`);
  await screen.findByTestId('project-detail-page');
  await settle();
}

/** 지금부터 보낸 조회의 경로. 프로젝트 경로는 줄여 쓴다. */
function recordReads(): () => string[] {
  const from = backend.calls.length;
  return () =>
    backend.calls
      .slice(from)
      .filter((c) => c.method === 'GET')
      .map((c) => c.path.replace('/projects/pa', 'pa'));
}

const PROJECT = ['pa', 'pa/members', 'pa/gates'];
/** 탭이 저장한 뒤 프로젝트보다 먼저 다시 읽는 자기 목록. */
const OWN_LIST: Record<Tab, string[]> = {
  overview: [],
  gates: [],
  wbs: ['pa/wbs'],
  deliverables: ['pa/deliverables'],
  tickets: ['pa/tickets'],
};
/** 프로젝트 버전이 오르면 열린 탭이 다시 읽는 것. */
const ON_NEW_VERSION: Record<Tab, string[]> = {
  overview: ['pa/audit', 'pa/links'],
  gates: ['pa/gates/pa-g/pdm-targets'],
  wbs: ['pa/wbs'],
  deliverables: ['pa/deliverables'],
  tickets: ['pa/tickets'],
};
/** 프로젝트 화면은 다시 읽은 뒤 상단의 프로젝트 목록도 맞춘다. 산출물과 티켓은 맞추지 않는다. */
const PROJECT_LIST: Record<Tab, string[]> = {
  overview: ['/projects'],
  gates: ['/projects'],
  wbs: ['/projects'],
  deliverables: [],
  tickets: [],
};

const sorted = (paths: string[]) => [...paths].sort();

describe('저장하는 동안 다른 탭으로 옮긴 경우', () => {
  it.each(WRITES)('$tab $name 뒤 $next 탭이 새 버전으로 저장한다', async (t) => {
    const held = backend.hold(t.method, exact(t.path));
    await openTab(t.tab);
    await t.write();
    expect(held.arrived()).toBe(true);

    await click(`project-tab-${t.next}`);
    await settle();
    expect(version()).toHaveTextContent('v5');
    const reads = recordReads();
    await held.succeed();
    await settle();

    expect(version()).toHaveTextContent('v6');
    const sent = reads();
    const own = OWN_LIST[t.tab];
    expect(sent.slice(0, own.length + PROJECT.length)).toEqual([...own, ...PROJECT]);
    // 새 버전을 받은 다음 탭의 재조회와 프로젝트 목록은 거의 동시에 나가 서로의 순서는 보지 않는다.
    const nextTab = t.next === 'deliverables' ? [...ON_NEW_VERSION.deliverables, 'pa/deliverables/pa-d1/revisions'] : ON_NEW_VERSION[t.next];
    expect(sorted(sent.slice(own.length + PROJECT.length))).toEqual(sorted([...nextTab, ...PROJECT_LIST[t.tab]]));
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();

    const next = NEXT_WRITE[t.next];
    await next.write();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes()).toEqual([
      { method: t.method, path: t.path, ifMatch: '"5"' },
      { method: next.method, path: next.path, ifMatch: '"6"' },
    ]);
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  });

  const LISTS: Array<{ tab: Tab; next: Tab }> = [
    { tab: 'wbs', next: 'overview' },
    { tab: 'deliverables', next: 'wbs' },
    { tab: 'tickets', next: 'gates' },
  ];

  it.each(LISTS)('$tab: 저장한 뒤 목록을 다시 읽는 사이에 옮겨도 $next 탭이 새 버전으로 저장한다', async ({ tab, next }) => {
    await openTab(tab);
    const slowList = backend.hold('GET', exact(`/projects/pa/${tab}`));
    await NEXT_WRITE[tab].write();
    await waitFor(() => expect(slowList.arrived()).toBe(true));
    await click(`project-tab-${next}`);
    await settle();
    await slowList.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    await settle();

    await NEXT_WRITE[next].write();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });

  it.each(LISTS)('$tab: 저장이 실패하면 $next 탭에 오류를 띄우지 않고 다시 읽지도 않는다', async ({ tab, next }) => {
    const held = backend.hold(NEXT_WRITE[tab].method, exact(NEXT_WRITE[tab].path));
    await openTab(tab);
    await NEXT_WRITE[tab].write();
    await click(`project-tab-${next}`);
    await settle();
    const reads = recordReads();
    await held.fail(500, 'INTERNAL_ERROR', '늦은 저장 실패');
    await settle();
    expect(reads()).toEqual([]);
    expect(screen.queryByText(/늦은 저장 실패/)).not.toBeInTheDocument();
    expect(version()).toHaveTextContent('v5');
  });
});

describe('같은 탭에 머문 경우의 요청 순서와 횟수', () => {
  // 저장한 뒤 자기 목록, 프로젝트를 차례로 읽고, 오른 버전으로 한 번 더 읽는다.
  const AFTER_SAVE: Record<Tab, string[]> = {
    overview: [...PROJECT, 'pa/audit', 'pa/links'],
    gates: [...PROJECT, 'pa/gates/pa-g/pdm-targets'],
    wbs: ['pa/wbs', ...PROJECT, 'pa/wbs'],
    deliverables: ['pa/deliverables', ...PROJECT, 'pa/deliverables'],
    tickets: ['pa/tickets', ...PROJECT, 'pa/tickets'],
  };

  it.each(Object.keys(NEXT_WRITE) as Tab[])('%s', async (tab) => {
    await openTab(tab);
    const reads = recordReads();
    await NEXT_WRITE[tab].write();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    await settle();
    // 상단 프로젝트 목록과 저장한 버전으로 다시 읽는 개정 이력은 다른 조회와 거의 동시에 나가므로 횟수만 본다.
    const revisions = 'pa/deliverables/pa-d1/revisions';
    expect(reads().filter((p) => p !== '/projects' && p !== revisions)).toEqual(AFTER_SAVE[tab]);
    expect(reads().filter((p) => p === '/projects')).toEqual(PROJECT_LIST[tab]);
    expect(reads().filter((p) => p === revisions)).toEqual(tab === 'deliverables' ? [revisions] : []);
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });
});
