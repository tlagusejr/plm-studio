import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Revision } from '../src/api/types';
import {
  getProjectWriteKeyCount,
  getProjectWriteSubscriberCount,
  publishProjectWrite,
} from '../src/features/pms/common/projectWriteSync';
import { jsonResponse } from './httpMocks';
import { FakeBackend, fillRevision, makeProjectState, renderApp, settle, type RenderedApp } from './lateWriteHarness';

/**
 * 저장하는 동안 같은 프로젝트의 다른 탭으로 옮겨도, 저장이 끝나면 프로젝트를 다시 읽어 다음 탭이 새 버전으로 저장한다.
 * 요청의 순서와 횟수도 함께 고정한다.
 */

type Tab = 'overview' | 'gates' | 'wbs' | 'deliverables' | 'tickets';

let user: UserEvent;
let backend: FakeBackend;

const click = (testId: string) => user.click(screen.getByTestId(testId));
/** 행의 삭제 버튼을 누르고 확인 창에서 확정한다. */
const removeTask = async (id: string) => {
  await click(`wbs-delete-${id}`);
  await click('confirm-delete-task-btn');
};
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
    return jsonResponse({ ...body, dependencies }, res.status);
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
    write: () => removeTask('pa-t1'),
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
      await fillRevision(user);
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
  wbs: { method: 'DELETE', path: '/projects/pa/tasks/pa-t2', write: () => removeTask('pa-t2') },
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

async function openTab(tab: Tab): Promise<RenderedApp> {
  const app = renderApp(`/projects/pa?tab=${tab}`);
  await screen.findByTestId('project-detail-page');
  await settle();
  return app;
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

describe('저장 중 타 메뉴 이탈 후 복귀 시 최신 버전 자동 동기화', () => {
  const CROSS_ROUTE_CASES: Array<{
    from: Tab;
    to: Tab;
    method: string;
    path: string;
    write: () => Promise<void>;
  }> = [
    {
      from: 'overview',
      to: 'overview',
      method: 'PATCH',
      path: '/projects/pa',
      write: () => click('save-project-meta-btn'),
    },
    {
      from: 'wbs',
      to: 'gates',
      method: 'DELETE',
      path: '/projects/pa/tasks/pa-t1',
      write: () => removeTask('pa-t1'),
    },
    {
      from: 'deliverables',
      to: 'tickets',
      method: 'PATCH',
      path: '/projects/pa/deliverables/pa-d1',
      write: async () => {
        await click('edit-deliverable-btn-pa-d1');
        await click('save-slot-btn');
      },
    },
    {
      from: 'tickets',
      to: 'wbs',
      method: 'PATCH',
      path: '/projects/pa/tickets/pa-k1',
      write: () => click('toggle-blocking-btn-pa-k1'),
    },
  ];

  it.each(CROSS_ROUTE_CASES)(
    '$from 저장 중 /pdm/parts 이탈 후 커밋 전 $to 복귀 시 자동 재조회해 이어지는 저장이 409 없이 성공한다',
    async ({ from, to, method, path, write }) => {
      const held = backend.hold(method, exact(path));
      const app = await openTab(from);
      expect(getProjectWriteSubscriberCount(0, 'pa')).toBe(1);

      await write();
      expect(held.arrived()).toBe(true);

      // 다른 메뉴(/pdm/parts)로 완전히 이동해 ProjectDetailPage를 언마운트한다.
      await app.go('/pdm/parts');
      await settle();
      expect(screen.queryByTestId('project-detail-page')).not.toBeInTheDocument();
      expect(getProjectWriteSubscriberCount()).toBe(0);
      expect(getProjectWriteKeyCount()).toBe(0);

      // 저장이 커밋되기 전에 프로젝트로 복귀(새 ProjectDetailPage 마운트)한다.
      await app.go(`/projects/pa?tab=${to}`);
      await screen.findByTestId('project-detail-page');
      await settle();
      expect(version()).toHaveTextContent('v5');
      expect(getProjectWriteSubscriberCount(0, 'pa')).toBe(1);

      const reads = recordReads();
      await held.succeed();
      await waitFor(() => expect(version()).toHaveTextContent('v6'));
      await settle();

      // 새 ProjectDetailPage가 정확히 한 번만 프로젝트 상세를 재조회한다(죽은 화면의 중복 재조회 없음).
      expect(reads().filter((p) => p === 'pa')).toEqual(['pa']);
      expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();

      // 이어지는 저장이 v6으로 409 없이 성공한다.
      const next = NEXT_WRITE[to];
      await next.write();
      await waitFor(() => expect(version()).toHaveTextContent('v7'));
      expect(backend.writes()).toEqual([
        { method, path, ifMatch: '"5"' },
        { method: next.method, path: next.path, ifMatch: '"6"' },
      ]);
      expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    },
  );

  it('복귀 직후 초기 프로젝트 조회가 진행 중인 사이에 지연 저장이 커밋되어도 최신 버전으로 갱신된다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/pdm/parts');
    await settle();
    expect(getProjectWriteSubscriberCount()).toBe(0);

    // 복귀 시 첫 GET /projects/pa를 붙잡아 초기 조회 진행 중 커밋 레이스를 만든다.
    const slowInitial = backend.hold('GET', exact('/projects/pa'));
    await app.go('/projects/pa?tab=overview');
    await waitFor(() => expect(slowInitial.arrived()).toBe(true));

    await held.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    await slowInitial.succeed();
    await settle();

    expect(version()).toHaveTextContent('v6');
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();

    await NEXT_WRITE.overview.write();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  });

  it('타 메뉴에 머무는 동안 저장이 먼저 완료된 뒤 복귀하면 중복 재조회 없이 최신 버전을 한 번만 읽는다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/pdm/parts');
    await settle();
    expect(getProjectWriteSubscriberCount()).toBe(0);

    const readsWhileAway = recordReads();
    await held.succeed();
    await settle();
    // 언마운트된 이전 프로젝트 화면은 타 메뉴에 있는 동안 프로젝트 상세를 다시 읽지 않는다.
    expect(readsWhileAway().filter((p) => p === 'pa')).toEqual([]);

    const readsOnReturn = recordReads();
    await app.go('/projects/pa?tab=overview');
    await screen.findByTestId('project-detail-page');
    await settle();

    expect(version()).toHaveTextContent('v6');
    expect(readsOnReturn().filter((p) => p === 'pa')).toEqual(['pa']);

    // 이미 v6을 불러온 화면에 같은 버전(v6)의 완료 이벤트가 뒤늦게 도착해도 중복 재조회하지 않는다.
    const readsAfterDuplicate = recordReads();
    publishProjectWrite({
      sessionEpoch: 0,
      projectId: 'pa',
      projectVersion: 6,
      sourceId: 999999,
    });
    await settle();
    expect(readsAfterDuplicate().filter((p) => p === 'pa')).toEqual([]);
  });

  it('이탈 후 다른 사용자로 전환(sessionEpoch 변경)하면 이전 사용자의 늦은 저장 완료가 새 세션 화면을 재조회하거나 오염시키지 않는다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    // /pdm/parts 이탈 -> 사용자 전환(qa, sessionEpoch=1) -> /projects/pa 복귀
    await app.go('/pdm/parts');
    await settle();
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await settle();

    await app.go('/projects/pa?tab=overview');
    await screen.findByTestId('project-detail-page');
    await settle();
    expect(version()).toHaveTextContent('v5');
    expect(getProjectWriteSubscriberCount(0, 'pa')).toBe(0);
    expect(getProjectWriteSubscriberCount(1, 'pa')).toBe(1);

    const nameInput = screen.getByTestId('overview-project-name');
    await user.clear(nameInput);
    await user.type(nameInput, '새 세션 입력값');

    const reads = recordReads();
    await held.succeed();
    await settle();

    expect(reads().filter((p) => p === 'pa')).toEqual([]);
    expect(version()).toHaveTextContent('v5');
    expect(nameInput).toHaveValue('새 세션 입력값');
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });

  it('복귀한 뒤 이전 이탈 전 저장이 실패해도 새 화면을 다시 읽거나 오류를 띄우지 않는다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/pdm/parts');
    await settle();
    await app.go('/projects/pa?tab=overview');
    await screen.findByTestId('project-detail-page');
    await settle();

    const reads = recordReads();
    await held.fail(500, 'INTERNAL_ERROR', '이탈 전 저장 실패');
    await settle();

    expect(reads()).toEqual([]);
    expect(version()).toHaveTextContent('v5');
    expect(screen.queryByText(/이탈 전 저장 실패/)).not.toBeInTheDocument();
  });

  it('M1: 저장 중 /pdm/parts 이탈 뒤 커밋되면 상단 프로젝트 목록이 새 이름으로 갱신되고 복귀 후에도 유지된다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    const nameInput = screen.getByTestId('overview-project-name');
    await user.clear(nameInput);
    await user.type(nameInput, 'RENAMED');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/pdm/parts');
    await settle();
    expect(screen.getByTestId('global-project-select')).toHaveTextContent('CODE-pa — A');

    const readsWhileAway = recordReads();
    await held.succeed();
    await waitFor(() =>
      expect(screen.getByTestId('global-project-select')).toHaveTextContent('CODE-pa — RENAMED'),
    );
    expect(readsWhileAway().filter((p) => p === 'pa')).toEqual([]);

    const readsOnReturn = recordReads();
    await app.go('/projects/pa?tab=overview');
    await screen.findByTestId('project-detail-page');
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: 'RENAMED' })).toBeInTheDocument();
    expect(screen.getByTestId('global-project-select')).toHaveTextContent('CODE-pa — RENAMED');
    expect(readsOnReturn().filter((p) => p === 'pa')).toEqual(['pa']);
  });

  it('M1: 저장 직후 상세 재조회 진행 중에 /pdm/parts로 이탈해도 상단 프로젝트 목록은 새 이름으로 갱신된다', async () => {
    const app = await openTab('overview');
    const nameInput = screen.getByTestId('overview-project-name');
    await user.clear(nameInput);
    await user.type(nameInput, 'RENAMED-RELOAD');

    // PATCH는 즉시 성공하되, 직후 loadAll의 GET /projects/pa를 붙잡은 상태에서 이탈한다.
    const slowDetailReload = backend.hold('GET', exact('/projects/pa'));
    await click('save-project-meta-btn');
    await waitFor(() => expect(slowDetailReload.arrived()).toBe(true));

    await app.go('/pdm/parts');
    await settle();
    await slowDetailReload.succeed();
    await settle();

    await waitFor(() =>
      expect(screen.getByTestId('global-project-select')).toHaveTextContent('CODE-pa — RENAMED-RELOAD'),
    );
  });

  it('M1: 저장 중 다른 프로젝트(B)로 전환 뒤 커밋돼도 B를 방해하지 않으면서 상단 프로젝트 목록을 새 이름으로 갱신한다', async () => {
    backend.projects.pb = makeProjectState('pb', 'B', 3);
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    const nameInput = screen.getByTestId('overview-project-name');
    await user.clear(nameInput);
    await user.type(nameInput, 'RENAMED-TO-B');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/projects/pb?tab=overview');
    await screen.findByRole('heading', { level: 1, name: 'B' });
    await settle();
    expect(version()).toHaveTextContent('v3');

    const readsOnB = recordReads();
    await held.succeed();
    await waitFor(() =>
      expect(screen.getByTestId('global-project-select')).toHaveTextContent('CODE-pa — RENAMED-TO-B'),
    );
    expect(readsOnB().filter((p) => p === 'pa' || p === '/projects/pb')).toEqual([]);
    expect(screen.getByRole('heading', { level: 1, name: 'B' })).toBeInTheDocument();
    expect(version()).toHaveTextContent('v3');
  });

  it('M2: GatePdmTargets(onReloadAll 직접 호출) 저장 지연 중 A -> B -> A 복귀 시 최신 버전으로 갱신돼 다음 저장이 409 없이 성공한다', async () => {
    backend.projects.pb = makeProjectState('pb', 'B', 3);
    let targets = [
      {
        id: 'tgt-1',
        ref: { module: 'PDM', entityType: 'PART', entityId: 'part-1', revisionId: 'rev-1' },
        scopeId: 'scope-1',
        number: 'PART-001',
        name: '모터 하우징',
        revisionLabel: 'A.1',
        usage: null,
        createdBy: 'u-pm',
        createdAt: '2026-12-22T01:00:00Z',
      },
    ];
    const prevFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.endsWith('/projects/pa/gates/pa-g/pdm-targets')) {
        const res = await prevFetch(input, init);
        const body = await res.json();
        return jsonResponse({ ...body, items: targets }, res.status);
      }
      if (method === 'DELETE' && url.endsWith('/projects/pa/gates/pa-g/pdm-targets/tgt-1')) {
        const res = await prevFetch(input, init);
        if (res.ok) {
          targets = [];
        }
        return res;
      }
      return prevFetch(input, init);
    });

    const held = backend.hold('DELETE', exact('/projects/pa/gates/pa-g/pdm-targets/tgt-1'));
    const app = await openTab('gates');
    const removeBtn = await screen.findByRole('button', { name: '품목 PART-001 제거' });
    await user.click(removeBtn);
    expect(held.arrived()).toBe(true);

    // 같은 ProjectDetailPage 인스턴스 안에서 A -> B -> A 왕복
    await app.go('/projects/pb?tab=gates');
    await screen.findByRole('heading', { level: 1, name: 'B' });
    await settle();
    expect(version()).toHaveTextContent('v3');

    await app.go('/projects/pa?tab=gates');
    await screen.findByRole('heading', { level: 1, name: 'A' });
    await settle();
    expect(version()).toHaveTextContent('v5');

    await held.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    await settle();
    expect(screen.queryByRole('button', { name: '품목 PART-001 제거' })).not.toBeInTheDocument();

    // 복귀한 A 화면에서 이어지는 게이트 상신이 v6으로 409 없이 성공한다.
    await NEXT_WRITE.gates.write();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes()).toEqual([
      { method: 'DELETE', path: '/projects/pa/gates/pa-g/pdm-targets/tgt-1', ifMatch: '"5"' },
      { method: 'POST', path: '/projects/pa/gates/pa-g/submit', ifMatch: '"6"' },
    ]);
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  });

  it('useProjectSave 저장 지연 중 A -> B -> A 복귀 시에도 중복 상세 재조회 없이 1회만 갱신된다', async () => {
    backend.projects.pb = makeProjectState('pb', 'B', 3);
    const held = backend.hold('PATCH', exact('/projects/pa'));
    const app = await openTab('overview');
    await click('save-project-meta-btn');
    expect(held.arrived()).toBe(true);

    await app.go('/projects/pb?tab=overview');
    await screen.findByRole('heading', { level: 1, name: 'B' });
    await settle();

    await app.go('/projects/pa?tab=overview');
    await screen.findByRole('heading', { level: 1, name: 'A' });
    await settle();
    expect(version()).toHaveTextContent('v5');

    const reads = recordReads();
    await held.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    await settle();

    expect(reads().filter((p) => p === 'pa')).toEqual(['pa']);
    await NEXT_WRITE.overview.write();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
  });
});
