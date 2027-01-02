import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import type { Member, User, Violation } from '../../src/api/types';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { stubFetch } from '../httpMocks';
import { FakeBackend, fillRevision, makeProjectState, renderApp, USERS } from '../lateWriteHarness';
import { apiErrorResponse, DEMO_USERS, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders } from '../pdm/testUtils';

const GONE: User = { id: 'u-gone', login: 'gone', displayName: '떠난 사람', systemRole: 'USER' };
const LEFT = '떠난 사람 (비활성)';

/** /demo/users만 가로채 #107의 응답을 준다. 돌려준 객체를 바꾸면 다음 조회부터 바뀐다. */
function serveDemoUsers(items: User[], inactiveItems?: User[]) {
  const demo = { items, inactiveItems, reads: 0 };
  const inner = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    if (!String(input).endsWith('/demo/users')) return inner(input, init);
    demo.reads += 1;
    return Promise.resolve(jsonResponse({ items: demo.items, inactiveItems: demo.inactiveItems }));
  });
  return demo;
}

const choices = (testId: string) => [...(screen.getByTestId(testId) as HTMLSelectElement).options].map((o) => o.text);
const chosen = (testId: string) => (screen.getByTestId(testId) as HTMLSelectElement).selectedOptions[0]?.text;

/** 비활성 멤버가 목록 맨 앞에 오는 프로젝트. 첫 멤버를 기본으로 고르는 화면이 비활성 사용자를 고르지 않는지 본다. */
function project(role: Member['role'], tab: string, inactive: User[] | undefined = [GONE]) {
  const state = makeProjectState('pa', 'A', 5);
  state.members = [{ userId: GONE.id, displayName: GONE.displayName, role }, ...state.members];
  const backend = new FakeBackend(state).install();
  const bodies: any[] = [];
  const inner = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    return inner(input, init);
  });
  const demo = serveDemoUsers(inactive ? USERS : [...USERS, GONE], inactive);
  renderApp(`/projects/pa?tab=${tab}`, 'pm');
  return { state, backend, demo, bodies, user: userEvent.setup() };
}

const ineligible = (code: string, field: string): Violation[] => [
  { code: code as Violation['code'], field, entityId: GONE.id, message: '활성 사용자가 아닙니다.' },
];

describe('PMS 선택지의 비활성 사용자', () => {
  it('CHOICE-01 개요: 새 멤버와 새 소유자로 고를 수 없고 멤버 표에는 이름이 남는다', async () => {
    const { state } = project('PM', 'overview');
    const row = await screen.findByTestId('member-row-u-gone');
    await waitFor(() => expect(row).toHaveTextContent(LEFT));
    expect(screen.queryByTestId('member-make-owner-u-gone')).not.toBeInTheDocument();
    expect(choices('member-add-user-select')).toEqual(['사용자 선택...']);
    expect(state.members).toHaveLength(3);
  });

  it('CHOICE-02 게이트 상신: 결재자에 나오지 않는다', async () => {
    const { user } = project('APPROVER', 'gates');
    await user.click(await screen.findByTestId('open-submit-gate-btn-PLAN'));
    await waitFor(() => expect(screen.queryByTestId('gate-approver-checkbox-u-gone')).not.toBeInTheDocument());
    expect(screen.getByTestId('gate-approver-checkbox-u-qa')).toBeInTheDocument();
  });

  it('CHOICE-03 게이트 상신: 고른 뒤 비활성이 되면 지우지 않고 다시 고르라고 알린다', async () => {
    const { user, demo, backend } = project('APPROVER', 'gates', []);
    demo.items = [...USERS, GONE];
    await user.click(await screen.findByTestId('open-submit-gate-btn-PLAN'));
    await user.click(screen.getByTestId('gate-approver-checkbox-u-gone'));
    demo.items = USERS;
    demo.inactiveItems = [GONE];
    const held = backend.hold('POST', /\/gates\/pa-g\/submit$/);
    await user.click(screen.getByTestId('confirm-submit-gate-btn'));
    await held.fail(400, 'INVALID_INPUT', '결재자를 확인하세요.', ineligible('APPROVER_NOT_ELIGIBLE', 'approverIds'));

    const modal = screen.getByTestId('submit-gate-modal');
    expect(await within(modal).findByText('떠난 사람 (gone)은(는) 비활성 사용자라 지정할 수 없습니다. 다른 사람을 다시 고르세요.')).toBeInTheDocument();
    expect(screen.getByTestId('gate-approver-checkbox-u-gone')).toBeChecked();
    expect(modal).toHaveTextContent(LEFT);
    expect(screen.getByTestId('confirm-submit-gate-btn')).toBeDisabled();

    await user.click(screen.getByTestId('gate-approver-checkbox-u-gone'));
    expect(screen.queryByTestId('gate-approver-checkbox-u-gone')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('gate-approver-checkbox-u-qa'));
    expect(screen.getByTestId('confirm-submit-gate-btn')).toBeEnabled();
    expect(within(modal).queryByText(/다시 고르세요/)).not.toBeInTheDocument();
  });

  it('CHOICE-04 산출물 상신: 결재자에 나오지 않는다', async () => {
    const { user } = project('APPROVER', 'deliverables');
    await user.click(await screen.findByTestId('new-revision-btn-pa-d1'));
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await user.click(await screen.findByTestId('submit-revision-btn-pa-d1'));
    expect(screen.getByTestId('rev-approver-checkbox-u-qa')).toBeInTheDocument();
    expect(screen.queryByTestId('rev-approver-checkbox-u-gone')).not.toBeInTheDocument();
  });

  /** 새로 만들 때 선택지와 기본값에 없고, 이미 지정된 값은 남으며, 제목만 고쳐 저장할 때 보내지 않는다. */
  async function checkAssignee(
    context: ReturnType<typeof project>,
    ids: { create: string; edit: string; select: string; title: string; save: string; field: string; close: string },
    expected: { fresh: string[]; kept: string; initial: string },
  ) {
    const { user, bodies } = context;
    await user.click(await screen.findByTestId(ids.create));
    await waitFor(() => expect(choices(ids.select)).toEqual(expected.fresh));
    expect(chosen(ids.select)).toBe(expected.initial);
    await user.click(within(screen.getByTestId(ids.close)).getByRole('button', { name: '모달 닫기' }));

    await user.click(screen.getByTestId(ids.edit));
    expect(chosen(ids.select)).toBe(expected.kept);
    // 다른 사람을 골라 봐도 지금 값으로 되돌아올 수 있다.
    await user.selectOptions(screen.getByTestId(ids.select), 'u-pm');
    await user.selectOptions(screen.getByTestId(ids.select), 'u-gone');
    await user.clear(screen.getByTestId(ids.title));
    await user.type(screen.getByTestId(ids.title), '새 제목');
    await user.click(screen.getByTestId(ids.save));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ title: '새 제목' });
    expect(bodies[0]).not.toHaveProperty(ids.field);

    await user.click(await screen.findByTestId(ids.edit));
    await user.selectOptions(screen.getByTestId(ids.select), 'u-pm');
    await user.click(screen.getByTestId(ids.save));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({ [ids.field]: 'u-pm' });
  }

  it('CHOICE-05 산출물 소유자', async () => {
    const context = project('MEMBER', 'deliverables');
    context.state.deliverables[0].ownerId = GONE.id;
    await checkAssignee(
      context,
      {
        create: 'open-create-deliverable-btn',
        edit: 'edit-deliverable-btn-pa-d1',
        select: 'slot-owner-select',
        title: 'slot-title-input',
        save: 'save-slot-btn',
        field: 'ownerId',
        close: 'deliverable-slot-modal',
      },
      { fresh: ['박프로 PM (PM)'], initial: '박프로 PM (PM)', kept: `${LEFT} (MEMBER)` },
    );
  });

  it('CHOICE-06 티켓 담당자', async () => {
    const context = project('MEMBER', 'tickets');
    context.state.tickets[0].ownerId = GONE.id;
    await checkAssignee(
      context,
      {
        create: 'open-create-ticket-btn',
        edit: 'edit-ticket-btn-pa-k1',
        select: 'ticket-owner-select',
        title: 'ticket-title-input',
        save: 'save-ticket-btn',
        field: 'ownerId',
        close: 'ticket-modal',
      },
      { fresh: ['박프로 PM'], initial: '박프로 PM', kept: LEFT },
    );
  });

  it('CHOICE-07 작업 담당자', async () => {
    const context = project('MEMBER', 'wbs');
    context.state.tasks[0].assigneeId = GONE.id;
    await checkAssignee(
      context,
      {
        create: 'open-add-task-btn',
        edit: 'wbs-edit-pa-t1',
        select: 'task-assignee-select',
        title: 'task-title-input',
        save: 'save-task-btn',
        field: 'assigneeId',
        close: 'task-modal',
      },
      { fresh: ['미배정', '박프로 PM (PM)', '이품질 QA (APPROVER)'], initial: '미배정', kept: `${LEFT} (MEMBER)` },
    );
  });

  it('CHOICE-11 비활성 담당자의 작업을 미배정으로 바꾸면 null을 보낸다', async () => {
    const { state, user, bodies } = project('MEMBER', 'wbs');
    state.tasks[0].assigneeId = GONE.id;
    await user.click(await screen.findByTestId('wbs-edit-pa-t1'));
    await waitFor(() => expect(chosen('task-assignee-select')).toBe(`${LEFT} (MEMBER)`));
    await user.selectOptions(screen.getByTestId('task-assignee-select'), '');
    await user.click(screen.getByTestId('save-task-btn'));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toHaveProperty('assigneeId', null);
  });

  it('CHOICE-08 새 티켓에 고른 담당자가 비활성이 되면 다시 고를 때까지 등록하지 않는다', async () => {
    const { user, demo, backend } = project('MEMBER', 'tickets', []);
    await user.click(await screen.findByTestId('open-create-ticket-btn'));
    await user.selectOptions(screen.getByTestId('ticket-owner-select'), 'u-gone');
    await user.type(screen.getByTestId('ticket-title-input'), '새 티켓');
    demo.inactiveItems = [GONE];
    const held = backend.hold('POST', /\/tickets$/);
    await user.click(screen.getByTestId('save-ticket-btn'));
    await held.fail(400, 'INVALID_INPUT', '담당자를 확인하세요.', ineligible('REFERENCE_NOT_FOUND', 'ownerId'));
    expect(await within(screen.getByTestId('ticket-modal')).findByText(/다른 사람을 다시 고르세요/)).toBeInTheDocument();
    expect(chosen('ticket-owner-select')).toBe(LEFT);
    expect(screen.getByTestId('save-ticket-btn')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('ticket-owner-select'), 'u-pm');
    expect(screen.getByTestId('save-ticket-btn')).toBeEnabled();
  });

  it('CHOICE-09 서버가 inactiveItems를 주지 않으면 아무도 빼지 않는다', async () => {
    const state = makeProjectState('pa', 'A', 5);
    state.members = [...state.members, { userId: GONE.id, displayName: GONE.displayName, role: 'APPROVER' }];
    new FakeBackend(state).install();
    const demo = serveDemoUsers(USERS);
    renderApp('/projects/pa?tab=gates', 'pm');
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('open-submit-gate-btn-PLAN'));
    expect(demo.reads).toBeGreaterThan(0);
    expect(screen.getByTestId('gate-approver-checkbox-u-gone')).toBeInTheDocument();
  });

  it('CHOICE-10 비활성 사용자는 전환 목록에 없고 기존 화면에는 이름과 login이 나온다', async () => {
    const context = project('MEMBER', 'deliverables');
    context.state.deliverables[0].ownerId = GONE.id;
    await waitFor(() => expect(screen.getByTestId('deliverable-row-pa-d1')).toHaveTextContent('떠난 사람 (gone)'));
    expect(choices('demo-user-select')).toEqual(['박프로 PM (pm)', '이품질 QA (qa)']);
  });

  it('CHOICE-12 개요: 멤버 추가가 비활성 사용자로 거절되면 사용자 목록을 다시 읽어 선택지에서 빼고 소유자 배지는 flex로 정렬한다', async () => {
    const state = makeProjectState('pa', 'A', 5);
    const backend = new FakeBackend(state).install();
    const demo = serveDemoUsers([...USERS, GONE], []);
    renderApp('/projects/pa?tab=overview', 'pm');
    const user = userEvent.setup();

    const ownerRow = await screen.findByTestId('member-row-u-pm');
    const ownerCellWrap = ownerRow.querySelector('td span');
    expect(ownerCellWrap?.className).toContain('inline-flex');
    expect(ownerCellWrap?.className).toContain('flex-wrap');
    expect(ownerCellWrap?.className).toContain('gap-1.5');

    await waitFor(() => expect(choices('member-add-user-select')).toContain('떠난 사람 (gone)'));
    await user.selectOptions(screen.getByTestId('member-add-user-select'), GONE.id);
    demo.items = USERS;
    demo.inactiveItems = [GONE];
    const held = backend.hold('PUT', /\/members\/u-gone$/);
    await user.click(screen.getByTestId('member-add-btn'));
    await held.fail(400, 'INVALID_INPUT', '활성 사용자가 아닙니다.', ineligible('REFERENCE_NOT_FOUND', 'userId'));

    await waitFor(() => expect(choices('member-add-user-select')).toEqual(['사용자 선택...']));
    expect(screen.getByTestId('member-add-btn')).toBeDisabled();
  });

  it('CHOICE-13 전환 상자: 현재 사용자가 활성 demoUsers에 없으면 (비활성) 폴백 옵션을 표시한다', async () => {
    const state = makeProjectState('pa', 'A', 5);
    const backend = new FakeBackend(state).install();
    const demo = serveDemoUsers([...USERS, GONE], []);
    renderApp('/projects/pa?tab=overview', 'gone');
    const user = userEvent.setup();

    await screen.findByTestId('overview-tab');
    expect(screen.getByTestId('demo-user-select')).toHaveValue('gone');

    // 다른 관리자가 gone을 비활성화한 뒤 목록이 갱신돼도 PM으로 오표시되지 않고 gone (비활성)으로 남는다.
    demo.items = USERS;
    demo.inactiveItems = [GONE];
    const held = backend.hold('PUT', /\/members\/u-qa$/);
    await user.selectOptions(screen.getByTestId('member-role-select-u-qa'), 'MEMBER');
    await held.fail(400, 'INVALID_INPUT', '비활성 사용자입니다.', ineligible('REFERENCE_NOT_FOUND', 'userId'));

    await waitFor(() => expect(chosen('demo-user-select')).toBe('gone (비활성)'));
    expect(screen.getByTestId('demo-user-select')).toHaveValue('gone');
  });

  it('CHOICE-14 새로고침 시 sessionStorage의 비활성 로그인을 pm으로 덮어쓰지 않고 (비활성)과 401을 유지하다 전환 시 회복한다', async () => {
    window.sessionStorage.setItem('plm_studio_demo_user', 'gone');
    const authHeaders: Array<{ path: string; user: string | null }> = [];

    stubFetch(
      (req) => {
        if (req.apiPath === '/demo/users') {
          return jsonResponse({ items: USERS, inactiveItems: [GONE] });
        }
        authHeaders.push({ path: req.apiPath, user: req.demoUser });
        if (req.demoUser === 'gone') {
          return apiErrorResponse(401, 'UNAUTHENTICATED', '비활성화된 사용자입니다.');
        }
        if (req.apiPath === '/me') return jsonResponse(USERS[0]);
        if (req.apiPath === '/projects') return jsonResponse({ items: [] });
        if (req.pathname === '/api/v1/dashboard') {
          return jsonResponse({
            activeCount: 1,
            overdueTaskCount: 0,
            blockingCount: 0,
            pendingMyCount: 0,
            projects: [],
          });
        }
        return jsonResponse({ items: [] });
      },
      { users: false },
    );

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <SessionProvider>
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const user = userEvent.setup();
    const switcher = await screen.findByTestId('demo-user-select');
    await waitFor(() => expect(switcher).toBeEnabled());

    // 1) pm으로 조용히 덮어쓰지 않고 gone (비활성)을 유지한다.
    expect(switcher).toHaveValue('gone');
    expect(chosen('demo-user-select')).toBe('gone (비활성)');
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('UNAUTHENTICATED');

    // 2) 모든 보호 요청의 X-Demo-User 헤더가 pm이 아닌 gone으로 유지된다.
    expect(authHeaders.length).toBeGreaterThan(0);
    expect(authHeaders.every((h) => h.user === 'gone')).toBe(true);

    // 3) 활성 사용자(pm)로 전환하면 정상 회복되고 (비활성) 폴백 옵션은 사라진다.
    await user.selectOptions(switcher, 'pm');
    expect(await screen.findByText(/내 대시보드 — 박프로 PM/)).toBeInTheDocument();
    expect(switcher).toHaveValue('pm');
    expect(choices('demo-user-select')).toEqual(['박프로 PM (pm)', '이품질 QA (qa)']);
    expect(window.sessionStorage.getItem('plm_studio_demo_user')).toBe('pm');
    expect(authHeaders.some((h) => h.path.startsWith('/dashboard?') && h.user === 'pm')).toBe(true);
  });
});

const BASE = '/api/v1/pdm/scopes/scope-1';
const item = { entityType: 'PART', entityId: 'part-1', number: 'P-1001', name: '플레이트' };
const revision = { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' };
const change = {
  title: '강도 보강',
  reason: '균열',
  ownerId: 'u-pm',
  status: 'DRAFT',
  lastApprovalId: null,
};
const ECO = { ...change, id: 'eco-1', number: 'ECO-1', ecnId: null, items: [{ ...item, from: null, to: revision }] };
const ECR = {
  ...change,
  id: 'ecr-1',
  number: 'ECR-1',
  draftRevision: 1,
  ecoId: null,
  ecoNumber: null,
  ecoStatus: null,
  items: [{ ...item, revision }],
};

function pdm(role: 'APPROVER' | 'MANAGER', page: React.ReactElement, entry: string, inactive = [GONE]) {
  const members = [
    { userId: GONE.id, displayName: GONE.displayName, role },
    { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
    { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
    { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
  ];
  const writes: unknown[] = [];
  installMockFetch((req) => {
    const path = req.pathname.replace(BASE, '');
    const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
    if (req.method !== 'GET') {
      writes.push(req.body);
      const [code, field] = path.endsWith('/submit') ? ['APPROVER_NOT_ELIGIBLE', 'approverIds'] : ['REFERENCE_NOT_FOUND', 'ownerId'];
      return apiErrorResponse(400, 'INVALID_INPUT', '활성 사용자가 아닙니다.', ineligible(code, field));
    }
    const part = makePart({ revision: makeRevision() });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'MANAGER' })] });
    if (path === '/members') return reply({ items: members });
    if (path === '/parts') return reply({ items: [part] });
    if (path === '/parts/part-1') return reply({ item: part });
    if (path === '/ecos') return reply({ items: [ECO] });
    if (path === '/ecos/eco-1') return reply({ item: ECO });
    if (path === '/ecrs') return reply({ items: [ECR] });
    if (path === '/ecrs/ecr-1') return reply({ item: ECR });
    if (path === '/parts/part-1/revisions') return reply({ items: [part.revision] });
    return undefined;
  });
  const demo = serveDemoUsers(DEMO_USERS, inactive);
  renderWithProviders(page, { entries: [entry], login: 'pm' });
  return { demo, writes, user: userEvent.setup() };
}

describe('PDM 선택지의 비활성 사용자', () => {
  /** 처음에는 활성이던 결재자를 고른 뒤 서버가 거절하면, 값을 남기고 다시 고르게 한다. */
  async function checkLateApprover(kind: 'eco' | 'ecr', { user, demo, writes }: ReturnType<typeof pdm>) {
    await waitFor(() => expect(screen.getByTestId(`pdm-${kind}-submit-btn`)).toBeEnabled());
    await user.click(screen.getByTestId(`pdm-${kind}-submit-btn`));
    const modal = await screen.findByTestId(`pdm-${kind}-submit-modal`);
    await user.click(await within(modal).findByTestId(`pdm-${kind}-approver-u-gone`));
    demo.inactiveItems = [GONE];
    await user.click(within(modal).getByTestId(`pdm-${kind}-submit-confirm`));
    expect(await within(modal).findByText(/다른 사람을 다시 고르세요/)).toBeInTheDocument();
    expect(within(modal).getByTestId(`pdm-${kind}-approver-u-gone`)).toBeChecked();
    expect(modal).toHaveTextContent(LEFT);
    expect(within(modal).getByTestId(`pdm-${kind}-submit-confirm`)).toBeDisabled();
    expect(writes).toHaveLength(1);
    await user.click(within(modal).getByTestId(`pdm-${kind}-approver-u-gone`));
    expect(within(modal).queryByTestId(`pdm-${kind}-approver-u-gone`)).not.toBeInTheDocument();
  }

  const pages = [
    ['eco', <PdmEcoPage key="eco" />, '/pdm/eco?scope=scope-1&eco=eco-1'],
    ['ecr', <PdmEcrPage key="ecr" />, '/pdm/ecr?scope=scope-1&ecr=ecr-1'],
  ] as const;

  it.each(pages)('CHOICE-20 %s 상신: 결재자에 나오지 않는다', async (kind, page, entry) => {
    const { user } = pdm('APPROVER', page, entry);
    await waitFor(() => expect(screen.getByTestId(`pdm-${kind}-submit-btn`)).toBeEnabled());
    await user.click(screen.getByTestId(`pdm-${kind}-submit-btn`));
    expect(await screen.findByTestId(`pdm-${kind}-approver-u-qa`)).toBeInTheDocument();
    expect(screen.queryByTestId(`pdm-${kind}-approver-u-gone`)).not.toBeInTheDocument();
  });

  it.each(pages)('CHOICE-21 %s 상신: 고른 뒤 비활성이 되면 다시 고르라고 알린다', async (kind, page, entry) => {
    await checkLateApprover(kind, pdm('APPROVER', page, entry, []));
  });

  it('CHOICE-22 소유자 변경: 고를 수 없고, 고른 뒤 비활성이 되면 다시 고르라고 알린다', async () => {
    const { user, demo, writes } = pdm('MANAGER', <PdmPartsPage />, '/pdm/parts?scope=scope-1&part=part-1');
    await user.click(await screen.findByTestId('pdm-owner-change-btn'));
    await waitFor(() => expect(choices('pdm-owner-change-select')).toEqual(['멤버 선택', '김설계 (편집자 (EDITOR))']));

    await user.selectOptions(screen.getByTestId('pdm-owner-change-select'), 'u-engineer');
    demo.inactiveItems = [GONE, DEMO_USERS[1]];
    await user.click(screen.getByTestId('pdm-owner-change-submit'));
    expect(await screen.findByText(/김설계 \(engineer\)은\(는\) 비활성 사용자라/)).toBeInTheDocument();
    expect(chosen('pdm-owner-change-select')).toBe('김설계 (비활성) (편집자 (EDITOR))');
    expect(screen.getByTestId('pdm-owner-change-submit')).toBeDisabled();
    expect(writes).toEqual([{ ownerId: 'u-engineer' }]);
  });
});
