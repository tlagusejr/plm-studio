import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Audit, Revision } from '../src/api/types';
import { jsonResponse } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 프로젝트 탭의 조회가 실패하거나, 늦거나, 더 새 버전을 알려 줄 때의 화면. */

let user: UserEvent;
let backend: FakeBackend;
let audits: Audit[];

const click = (testId: string) => user.click(screen.getByTestId(testId));
/** 행의 삭제 버튼을 누르고 확인 창에서 확정한다. */
const removeTask = async (id: string) => {
  await click(`wbs-delete-${id}`);
  await click('confirm-delete-task-btn');
};
const refresh = (tabTestId: string) => user.click(within(screen.getByTestId(tabTestId)).getByRole('button', { name: /새로고침/ }));
const reads = (path: string) => backend.calls.filter((c) => c.method === 'GET' && c.path === path).length;
const banner = () => screen.queryByTestId('remote-update-banner');
const dismissBanner = () => user.click(within(screen.getByTestId('remote-update-banner')).getByRole('button', { name: /닫기/ }));
/** 다른 사람이 저장해 서버의 버전만 올랐다. */
const bumpServer = (to: number) => {
  backend.projects.pa.project = { ...backend.projects.pa.project, projectVersion: to };
};

const revision = (deliverableId: string, revNo: number): Revision => ({
  id: `${deliverableId}-r${revNo}`,
  revNo,
  status: 'DRAFT',
  note: `${deliverableId} 메모${revNo}`,
  fileName: 'x.pdf',
  sizeBytes: 1,
  sha256: 'a'.repeat(64),
  mimeType: null,
  storageKey: null,
  createdBy: 'u-pm',
  createdAt: '2026-12-22T01:00:00Z',
});
const audit = (id: string, action: string): Audit =>
  ({
    id,
    occurredAt: '2026-12-22T01:00:00Z',
    actorId: 'u-pm',
    action,
    subjectRef: { module: 'PMS', entityType: 'PROJECT', entityId: 'pa', revisionId: null },
    beforeState: null,
    afterState: null,
    traceId: null,
  }) as unknown as Audit;

beforeEach(() => {
  user = userEvent.setup();
  const state = makeProjectState('pa', 'A', 5);
  state.revisions['pa-d1'] = [revision('pa-d1', 1)];
  state.revisions['pa-d2'] = [revision('pa-d2', 2)];
  backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();

  audits = [audit('a-1', 'FIRST_ACTION')];
  const inner = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const res = await inner(input, init);
    if (!String(input).endsWith('/projects/pa/audit') || !res.ok) return res;
    return jsonResponse({ ...(await res.json()), items: audits });
  });
});

async function open(path: string) {
  const app = renderApp(path);
  await screen.findByTestId('project-detail-page');
  await settle();
  return app;
}

/** 목록을 가진 세 탭이 함께 지키는 것. */
const LIST_TABS = [
  { tab: 'wbs', root: 'wbs-tab', path: '/projects/pa/wbs', row: 'wbs-tree-row-pa-t1', loading: /WBS 트리 및 간트 타임라인을 불러오는 중/ },
  { tab: 'deliverables', root: 'deliverables-tab', path: '/projects/pa/deliverables', row: 'deliverable-row-pa-d1', loading: /산출물 목록을 불러오는 중/ },
  { tab: 'tickets', root: 'tickets-panel', path: '/projects/pa/tickets', row: 'ticket-row-pa-k1', loading: /이슈\/리스크 목록을 불러오는 중/ },
];
/** 목록에서 바로 하는 저장. */
const saveFromList: Record<string, () => Promise<void>> = {
  wbs: () => removeTask('pa-t1'),
  deliverables: async () => {
    await click('edit-deliverable-btn-pa-d1');
    await click('save-slot-btn');
  },
  tickets: () => click('toggle-blocking-btn-pa-k1'),
};
const only = (path: string) => new RegExp(`^${path}$`);

describe.each(LIST_TABS)('$tab 목록 조회', ({ tab, root, path, row, loading }) => {
  it('열 때 한 번 읽고, 새로고침하는 동안 불러오는 중으로 바꾼다', async () => {
    await open(`/projects/pa?tab=${tab}`);
    expect(reads(path)).toBe(1);

    const slow = backend.hold('GET', only(path));
    await refresh(root);
    expect(screen.getByText(loading)).toBeInTheDocument();
    expect(screen.queryByTestId(row)).not.toBeInTheDocument();
    await slow.succeed();
    expect(screen.getByTestId(row)).toBeInTheDocument();
    expect(reads(path)).toBe(2);
  });

  it('새로고침이 실패하면 이미 받은 목록 위에 오류를 보이고, 닫거나 다시 읽으면 사라진다', async () => {
    await open(`/projects/pa?tab=${tab}`);
    const failOnce = async (message: string) => {
      const held = backend.hold('GET', only(path));
      await refresh(root);
      await held.fail(500, 'INTERNAL_ERROR', message);
    };
    await failOnce('첫 조회 실패');
    expect(screen.getByText(/첫 조회 실패/)).toBeInTheDocument();
    expect(screen.getByTestId(row)).toBeInTheDocument();

    await user.click(within(screen.getByTestId(root)).getByRole('button', { name: '오류 닫기' }));
    expect(screen.queryByText(/첫 조회 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId(row)).toBeInTheDocument();

    await failOnce('둘째 조회 실패');
    expect(screen.getByText(/둘째 조회 실패/)).toBeInTheDocument();
    const slow = backend.hold('GET', only(path));
    await refresh(root);
    expect(screen.queryByText(/둘째 조회 실패/)).not.toBeInTheDocument();
    await slow.succeed();
    expect(screen.getByTestId(row)).toBeInTheDocument();
  });

  it('더 새 버전은 안내만 하고, 안내를 닫아도 다시 읽으면 또 알린다', async () => {
    await open(`/projects/pa?tab=${tab}`);
    expect(banner()).not.toBeInTheDocument();
    bumpServer(6);
    await refresh(root);
    await settle();
    expect(banner()).toHaveTextContent('v6');
    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v5');

    await dismissBanner();
    expect(banner()).not.toBeInTheDocument();
    await refresh(root);
    await settle();
    expect(banner()).toHaveTextContent('v6');
    expect(reads('/projects/pa')).toBe(1);
  });

  it('앞선 조회의 늦은 응답은 버린다', async () => {
    await open(`/projects/pa?tab=${tab}`);
    const slow = backend.hold('GET', only(path));
    await refresh(root);
    await refresh(root);
    await settle();
    expect(screen.getByTestId(row)).toBeInTheDocument();
    await slow.fail(500, 'INTERNAL_ERROR', '늦은 실패');
    expect(screen.queryByText(/늦은 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId(row)).toBeInTheDocument();
  });

  it('밀려난 조회가 더 새 버전으로 늦게 성공해도 저장 버전은 화면의 목록을 따른다', async () => {
    await open(`/projects/pa?tab=${tab}`);
    const slow = backend.hold('GET', only(path));
    await refresh(root);
    await refresh(root);
    await settle();
    bumpServer(6);
    await slow.succeed();

    // 화면은 v5 목록이다. v6으로 보내면 남의 변경을 충돌 없이 덮어쓴다.
    await saveFromList[tab]();
    await settle();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"']);
    expect(screen.getAllByTestId('stale-version-banner').length).toBeGreaterThan(0);
    expect(banner()).not.toBeInTheDocument();
  });

  it.each(['프로젝트', '사용자'])('%s를 바꾼 뒤 늦게 온 응답은 새 화면에 나타나지 않는다', async (kind) => {
    const app = await open(`/projects/pa?tab=${tab}`);
    const slow = backend.hold('GET', only(path));
    await refresh(root);
    if (kind === '프로젝트') await app.go(`/projects/pb?tab=${tab}`);
    else await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await screen.findByTestId(root);
    await settle();
    const shown = screen.getByTestId(root).textContent;

    bumpServer(9);
    const { tasks, deliverables, tickets } = backend.projects.pa;
    for (const item of [...tasks, ...deliverables, ...tickets]) item.title = '이전 화면의 값';
    await slow.succeed();
    expect(screen.queryByText(/이전 화면의 값/)).not.toBeInTheDocument();
    expect(screen.getByTestId(root).textContent).toBe(shown);
    expect(banner()).not.toBeInTheDocument();
  });
});

describe('WBS', () => {
  it('다시 읽는 동안과 실패한 뒤에도 마지막 진척률을 보인다', async () => {
    await open('/projects/pa?tab=wbs');
    const progress = screen.getByTestId('wbs-project-progress').textContent;
    const slow = backend.hold('GET', only('/projects/pa/wbs'));
    await refresh('wbs-tab');
    expect(screen.getByTestId('wbs-project-progress')).toHaveTextContent(progress!);
    await slow.fail(500, 'INTERNAL_ERROR', '실패');
    expect(screen.getByTestId('wbs-project-progress')).toHaveTextContent(progress!);
  });

  it('저장 오류도 다시 읽기 시작하면 사라진다', async () => {
    await open('/projects/pa?tab=wbs');
    const held = backend.hold('DELETE', /\/tasks\/pa-t1$/);
    await removeTask('pa-t1');
    await held.fail(422, 'HOOK_VIOLATION', '삭제할 수 없는 작업');
    expect(screen.getByText(/삭제할 수 없는 작업/)).toBeInTheDocument();
    await refresh('wbs-tab');
    expect(screen.queryByText(/삭제할 수 없는 작업/)).not.toBeInTheDocument();
  });

  it('처음 조회가 실패하면 오류와 불러오지 못했다는 안내를 보이고, 작업이 없다고 하지 않는다', async () => {
    const held = backend.hold('GET', only('/projects/pa/wbs'));
    await open('/projects/pa?tab=wbs');
    await held.fail(500, 'INTERNAL_ERROR', '처음부터 실패');
    expect(screen.getByText(/처음부터 실패/)).toBeInTheDocument();
    expect(screen.getByTestId('wbs-load-failed')).toBeInTheDocument();
    expect(screen.queryByText('등록된 WBS 작업이 없습니다.')).not.toBeInTheDocument();
  });
});

describe('티켓 필터', () => {
  it('필터를 바꿀 때마다 한 번 읽고, 늦은 이전 필터의 응답은 버린다', async () => {
    await open('/projects/pa?tab=tickets');
    const slow = backend.hold('GET', /tickets\?.*kind=RISK/);
    await user.selectOptions(screen.getByTestId('ticket-filter-kind'), 'RISK');
    expect(slow.arrived()).toBe(true);
    await user.selectOptions(screen.getByTestId('ticket-filter-kind'), 'ISSUE');
    await settle();
    backend.projects.pa.tickets = [];
    await slow.succeed();
    expect(screen.getByTestId('ticket-row-pa-k1')).toBeInTheDocument();
    expect(backend.calls.filter((c) => c.path.startsWith('/projects/pa/tickets')).map((c) => c.path)).toEqual([
      '/projects/pa/tickets',
      '/projects/pa/tickets?kind=RISK',
      '/projects/pa/tickets?kind=ISSUE',
    ]);
  });

  it('새 필터의 조회가 실패하면 오류와 함께 마지막에 받은 목록이 남는다', async () => {
    await open('/projects/pa?tab=tickets');
    const held = backend.hold('GET', /tickets\?.*status=CLOSED/);
    await user.selectOptions(screen.getByTestId('ticket-filter-status'), 'CLOSED');
    await held.fail(500, 'INTERNAL_ERROR', '필터 조회 실패');
    expect(screen.getByText(/필터 조회 실패/)).toBeInTheDocument();
    expect(screen.getByTestId('ticket-row-pa-k1')).toBeInTheDocument();
  });

  it('목록이 알려 준 버전으로 저장한다', async () => {
    await open('/projects/pa?tab=tickets');
    bumpServer(6);
    await refresh('tickets-panel');
    await settle();
    await click('toggle-blocking-btn-pa-k1');
    expect(backend.writes()).toEqual([{ method: 'PATCH', path: '/projects/pa/tickets/pa-k1', ifMatch: '"6"' }]);
  });
});

describe('산출물 개정 이력', () => {
  const REV1 = '/projects/pa/deliverables/pa-d1/revisions';
  const REV2 = '/projects/pa/deliverables/pa-d2/revisions';
  const panel = () => screen.getByTestId('revision-history-panel');

  it('목록을 읽은 뒤 첫 산출물의 이력을 한 번만 읽는다', async () => {
    const list = backend.hold('GET', only('/projects/pa/deliverables'));
    await open('/projects/pa?tab=deliverables');
    expect(reads(REV1)).toBe(0);
    // 목록이 프로젝트보다 새 버전이어도 이력을 두 번 읽지 않는다.
    bumpServer(7);
    await list.succeed();
    expect(within(panel()).getByTestId('revision-item-v1')).toBeInTheDocument();
    expect(reads(REV1)).toBe(1);
    expect(reads(REV2)).toBe(0);
    expect(banner()).toHaveTextContent('v7');
  });

  it('주소로 고른 산출물의 이력만 읽고, 없는 산출물이면 첫 산출물을 고른다', async () => {
    const app = await open('/projects/pa?tab=deliverables&highlight=pa-d2');
    expect(within(panel()).getByTestId('revision-item-v2')).toBeInTheDocument();
    expect(reads(REV1)).toBe(0);
    expect(reads(REV2)).toBe(1);

    await app.go('/projects/pa?tab=wbs');
    await app.go('/projects/pa?tab=deliverables&highlight=none');
    await settle();
    expect(panel()).toHaveTextContent('A 산출물1 — 개정 이력');
    expect(reads(REV1)).toBe(1);
    expect(reads('/projects/pa/deliverables/none/revisions')).toBe(0);
  });

  it('다른 산출물을 고르면 이전 이력을 바로 지우고 늦은 응답은 버린다', async () => {
    const slow = backend.hold('GET', only(REV1));
    await open('/projects/pa?tab=deliverables');
    const slow2 = backend.hold('GET', only(REV2));
    await click('deliverable-row-pa-d2');
    expect(panel()).toHaveTextContent('개정 이력을 불러오는 중입니다');
    await slow.succeed();
    expect(panel()).toHaveTextContent('개정 이력을 불러오는 중입니다');
    expect(panel()).not.toHaveTextContent('pa-d1 메모1');
    await slow2.succeed();
    expect(panel()).toHaveTextContent('pa-d2 메모2');
  });

  it('이력을 읽지 못하면 이전 이력을 남기지 않고 오류를 보이며, 새로고침으로 함께 다시 읽는다', async () => {
    await open('/projects/pa?tab=deliverables');
    const held = backend.hold('GET', only(REV2));
    await click('deliverable-row-pa-d2');
    await held.fail(409, 'STALE_VERSION', '이력 조회 실패');
    expect(screen.getByText(/이력 조회 실패/)).toBeInTheDocument();
    expect(panel()).toHaveTextContent('개정 이력을 불러오지 못했습니다.');
    expect(panel()).not.toHaveTextContent('등록된 개정이 없습니다.');

    const before = { list: reads('/projects/pa/deliverables'), revisions: reads(REV2) };
    await click('stale-reload-btn');
    await settle();
    expect(screen.queryByText(/이력 조회 실패/)).not.toBeInTheDocument();
    expect(panel()).toHaveTextContent('pa-d2 메모2');
    expect(reads('/projects/pa/deliverables')).toBe(before.list + 1);
    expect(reads(REV2)).toBe(before.revisions + 1);
  });

  it('같은 산출물의 이력을 다시 읽다가 실패해도 이전 이력을 남기지 않는다', async () => {
    await open('/projects/pa?tab=deliverables');
    expect(panel()).toHaveTextContent('pa-d1 메모1');
    const slot = backend.hold('PATCH', /\/deliverables\/pa-d1$/);
    await click('edit-deliverable-btn-pa-d1');
    await click('save-slot-btn');
    await slot.fail(409, 'STALE_VERSION', '충돌');
    const held = backend.hold('GET', only(REV1));
    await user.click(screen.getAllByTestId('stale-reload-btn')[0]);
    await held.fail(500, 'INTERNAL_ERROR', '이력 재조회 실패');
    expect(panel()).not.toHaveTextContent('pa-d1 메모1');
    expect(panel()).toHaveTextContent('개정 이력을 불러오지 못했습니다.');
    expect(panel()).not.toHaveTextContent('등록된 개정이 없습니다.');
  });
});

describe('개요의 감사 기록과 PDM 연결', () => {
  const region = () => screen.getByRole('region', { name: '최근 감사 로그' });

  it('탭을 열 때 한 번씩 읽고, 읽지 못해도 오류를 띄우지 않고 이전 기록을 남긴다', async () => {
    await open('/projects/pa?tab=overview');
    expect(reads('/projects/pa/audit')).toBe(1);
    expect(reads('/projects/pa/links')).toBe(1);
    expect(region()).toHaveTextContent('FIRST_ACTION');

    const links = backend.hold('GET', /\/links$/);
    const held = backend.hold('GET', /\/audit$/);
    await click('save-project-meta-btn');
    await waitFor(() => expect(held.arrived()).toBe(true));
    expect(region()).toHaveTextContent('감사 기록을 불러오는 중입니다');
    await held.fail(500, 'INTERNAL_ERROR', '기록 조회 실패');
    await links.fail(500, 'INTERNAL_ERROR', '연결 조회 실패');
    expect(region()).toHaveTextContent('FIRST_ACTION');
    expect(screen.queryByText(/조회 실패|불러오지 못했습니다/)).not.toBeInTheDocument();
  });

  it('버전이 그대로여도 프로젝트를 다시 읽으면 기록도 다시 읽는다', async () => {
    await open('/projects/pa?tab=overview');
    const held = backend.hold('PATCH', only('/projects/pa'));
    await click('save-project-meta-btn');
    await held.fail(409, 'STALE_VERSION', '충돌');
    audits = [audit('a-2', 'SECOND_ACTION')];
    await click('stale-reload-btn');
    await settle();
    expect(reads('/projects/pa/audit')).toBe(2);
    expect(region()).toHaveTextContent('SECOND_ACTION');
  });

  it.each(['프로젝트', '사용자'])('%s를 바꾼 뒤 늦게 온 기록은 나타나지 않는다', async (kind) => {
    const slow = backend.hold('GET', only('/projects/pa/audit'));
    const app = await open('/projects/pa?tab=overview');
    if (kind === '프로젝트') await app.go('/projects/pb?tab=overview');
    else await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await screen.findByTestId('overview-tab');
    await settle();
    audits = [audit('a-9', 'LATE_ACTION')];
    bumpServer(9);
    await slow.succeed();
    expect(region()).not.toHaveTextContent('LATE_ACTION');
    expect(banner()).not.toBeInTheDocument();
  });
});

describe('통과한 게이트의 기준선 조회', () => {
  const PATH = '/projects/pa/gates/pa-g/baseline';
  const toggle = () => user.click(screen.getByRole('button', { name: /고정된 항목/ }));
  const passed = (tabProject: string) => {
    const state = backend.projects[tabProject];
    state.gates = state.gates.map((g) => ({ ...g, status: 'PASSED', passedAt: '2027-01-20T05:00:00Z', baselineId: 'base-1' }));
  };

  it('읽는 중에 접었다 펴면 다시 읽지 않고, 실패한 뒤에는 다시 펼 때 읽는다', async () => {
    passed('pa');
    await open('/projects/pa?tab=gates');
    const first = backend.hold('GET', only(PATH));
    await toggle();
    expect(screen.getByText('기준선을 불러오는 중입니다...')).toBeInTheDocument();
    await toggle();
    await toggle();
    expect(reads(PATH)).toBe(1);

    await first.fail(500, 'INTERNAL_ERROR', '기준선 실패');
    expect(screen.getByRole('alert')).toHaveTextContent('기준선을 불러오지 못했습니다. 기준선 실패');
    await toggle();
    expect(reads(PATH)).toBe(1);

    const second = backend.hold('GET', only(PATH));
    await toggle();
    expect(reads(PATH)).toBe(2);
    expect(screen.queryByText(/기준선 실패/)).not.toBeInTheDocument();
    await second.fail(500, 'INTERNAL_ERROR', '또 실패');
    expect(screen.getByRole('alert')).toHaveTextContent('또 실패');
  });

  it('프로젝트를 바꾼 뒤 늦게 온 기준선은 새 화면에 나타나지 않는다', async () => {
    passed('pa');
    passed('pb');
    const app = await open('/projects/pa?tab=gates');
    const slow = backend.hold('GET', only(PATH));
    await toggle();
    await app.go('/projects/pb?tab=gates');
    await screen.findByTestId('gates-tab');
    await settle();
    await slow.fail(500, 'INTERNAL_ERROR', 'A의 늦은 실패');
    expect(screen.queryByText(/A의 늦은 실패/)).not.toBeInTheDocument();
    expect(reads('/projects/pb/gates/pb-g/baseline')).toBe(0);
  });
});
