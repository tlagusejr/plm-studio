import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, Gate, GatePdmBaseline, GatePdmTarget, Project, User, Violation } from '../src/api/types';
import { isNavigableViolation, violationToUrl } from '../src/api/violations';
import { apiErrorResponse, demoSessionResponse, jsonResponse, stubFetch } from './httpMocks';
import { renderApp, settle } from './lateWriteHarness';

const USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
];

const PART: GatePdmTarget = {
  id: 't-part',
  ref: { module: 'PDM', entityType: 'PART', entityId: 'part-1', revisionId: 'part-1-r1' },
  scopeId: 's-1',
  number: 'ACT-100',
  name: '구동 모듈',
  revisionLabel: 'A',
  usage: null,
  createdBy: 'u-pm',
  createdAt: '2027-01-10T05:00:00Z',
};
const MBOM: GatePdmTarget = {
  ...PART,
  id: 't-bom',
  ref: { module: 'PDM', entityType: 'BOM', entityId: 'bom-1', revisionId: 'bom-1-r1' },
  number: 'ACT-200',
  name: '제조 모듈',
  usage: 'MBOM',
};
const PDM_VIOLATION: Violation = {
  code: 'EVIDENCE_CHANGED',
  field: 'pdmTargets',
  entityId: 'part-1',
  message: '지정한 뒤 PDM에 새 발행본이 나왔습니다. 대상을 다시 지정하세요.',
};
const RESTRICTED_VIOLATION: Violation = {
  code: 'HOOK_VIOLATION',
  message: '접근이 제한된 PDM 대상의 조건이 맞지 않습니다.',
};

const revision = (id: string, sequenceNo: number, state: string) => ({
  revisionId: id,
  revisionLabel: 'A',
  iteration: sequenceNo,
  sequenceNo,
  state,
  createdBy: 'u-pm',
  createdAt: '2027-01-01T00:00:00Z',
  note: null,
});

const json = jsonResponse;
const failure = (status: number, code: string, message: string, violations: Violation[] = []) =>
  apiErrorResponse(status, code, message, violations, 't-1');

interface State {
  version: number;
  role: Project['myRole'];
  status: Project['status'];
  gate: Partial<Gate>;
  items: GatePdmTarget[];
  hasRestrictedItems: boolean;
}

let state: State;
let baseline: GatePdmBaseline;
let calls: Array<{ method: string; path: string; ifMatch: string | null; body: unknown; user: string | null }>;
/** 먼저 맞는 규칙이 기본 응답을 대신한다. 한 번 쓰면 사라진다. */
let overrides: Array<{ method: string; path: RegExp; respond: () => Response | Promise<Response> }>;

const writes = () => calls.filter((c) => c.method !== 'GET').map(({ method, path, ifMatch, body }) => ({ method, path, ifMatch, body }));
const listReads = () => calls.filter((c) => c.method === 'GET' && c.path === '/projects/pa/gates/pa-g/pdm-targets').length;

function respond(method: string, path: string): Response {
  if (path === '/pdm/scopes') {
    return json({
      items: [
        { id: 's-1', code: 'ACT', name: '구동', ownerId: 'u-pm', myRole: 'VIEWER', scopeVersion: 1 },
        { id: 's-2', code: 'ETC', name: '남의 범위', ownerId: 'u-qa', myRole: null, scopeVersion: 1 },
      ],
    });
  }
  if (path.startsWith('/pdm/scopes/s-1/')) {
    const items = (body: unknown[]) => json({ scopeVersion: 1, items: body });
    if (path.includes('/parts/part-9/revisions')) return items([revision('part-9-r1', 1, 'IN_WORK')]);
    if (path.includes('/revisions')) {
      return items([revision('r3', 3, 'IN_WORK'), revision('r2', 2, 'RELEASED'), revision('r1', 1, 'RELEASED')]);
    }
    if (path.includes('/parts')) {
      return items([
        { id: 'part-1', number: 'ACT-100', name: '구동 모듈' },
        { id: 'part-9', number: 'ACT-900', name: '미발행 품목' },
      ]);
    }
    // 서버처럼 용도를 생략하면 EBOM만 준다.
    const usage = new URLSearchParams(path.split('?')[1]).get('usage') ?? 'EBOM';
    return items(
      [
        { id: 'bom-1', rootPartNumber: 'ACT-200', rootPartName: '제조 모듈', usage: 'MBOM' },
        { id: 'bom-2', rootPartNumber: 'ACT-200', rootPartName: '제조 모듈', usage: 'EBOM' },
      ].filter((bom) => usage === 'ALL' || bom.usage === usage),
    );
  }
  const project = (id: string): Project => ({
    id,
    code: id,
    name: id === 'pa' ? 'A' : 'B',
    ownerId: 'u-pm',
    status: state.status,
    currentStage: 'PLAN',
    progress: 0,
    startDate: '2027-01-01',
    endDate: '2027-06-30',
    myRole: state.role,
    projectVersion: state.version,
  });
  if (path === '/projects') return json({ items: [project('pa'), project('pb')] });
  const [, , id, section, gateId, sub, targetId] = path.split('/');
  if (!section) return json(project(id));
  if (section === 'gates' && !gateId) {
    const gate: Gate = {
      id: `${id}-g`,
      seq: 1,
      stage: 'PLAN',
      status: 'OPEN',
      dueDate: '2027-02-01',
      activeRequestId: null,
      passedAt: null,
      baselineId: null,
      violations: [],
      ...(id === 'pa' ? state.gate : {}),
    };
    return json({ projectVersion: state.version, items: [gate, { ...gate, id: `${id}-g2`, seq: 2, stage: 'DESIGN', status: 'LOCKED' }] });
  }
  if (sub === 'baseline') return json(baseline);
  if (sub === 'pdm-targets' && method === 'GET') {
    return json({
      projectVersion: state.version,
      items: id === 'pa' ? state.items : [],
      hasRestrictedItems: id === 'pa' && state.hasRestrictedItems,
    });
  }
  if (sub === 'pdm-targets') {
    state.version += 1;
    if (method === 'DELETE') state.items = state.items.filter((t) => t.id !== targetId);
    else state.items = [...state.items, MBOM];
    return json({ projectId: id, projectVersion: state.version, result: MBOM }, method === 'POST' ? 201 : 200);
  }
  return json({ projectVersion: state.version, items: [] });
}

/** 다음 요청 하나를 붙잡아 두었다가 원할 때 응답한다. */
function hold(method: string, path: RegExp): (response: Response) => Promise<void> {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  overrides.push({ method, path, respond: () => pending });
  return async (response) => {
    release(response);
    await settle();
  };
}

const TARGETS = /\/gates\/pa-g\/pdm-targets/;
const user = userEvent.setup();

async function openGates() {
  const app = renderApp('/projects/pa?tab=gates');
  await screen.findByTestId('gate-card-PLAN');
  await settle();
  return app;
}
const planCard = () => within(screen.getByTestId('gate-card-PLAN'));
const targetList = () => within(planCard().getByRole('list', { name: '기획 (PLAN) PDM 대상 목록' }));
const addButton = () => planCard().queryByRole('button', { name: 'PDM 대상 추가' });

async function openPicker() {
  await user.click(addButton()!);
  const modal = within(await screen.findByTestId('add-gate-pdm-target-modal'));
  await waitFor(() => expect(modal.getByRole('combobox', { name: '품목' })).toBeEnabled());
  return modal;
}
async function pickBom(modal: Awaited<ReturnType<typeof openPicker>>, id = 'bom-1') {
  await user.click(modal.getByRole('radio', { name: 'BOM' }));
  const select = await modal.findByRole('combobox', { name: 'BOM' });
  await waitFor(() => expect(select).toBeEnabled());
  await user.selectOptions(select, id);
  await modal.findByText(/지정할 개정/);
}

beforeEach(() => {
  state = { version: 8, role: 'PM', status: 'ACTIVE', gate: {}, items: [PART, MBOM], hasRestrictedItems: false };
  calls = [];
  overrides = [];
  stubFetch(
    (req) => {
      calls.push({
        method: req.method,
        path: req.apiPath,
        ifMatch: req.ifMatch,
        user: req.demoUser,
        body: req.body,
      });
      const index = overrides.findIndex((o) => o.method === req.method && o.path.test(req.apiPath));
      if (index >= 0) return overrides.splice(index, 1)[0].respond();
      return demoSessionResponse(req, USERS) ?? respond(req.method, req.apiPath);
    },
    { users: false },
  );
});

describe('게이트의 PDM 대상 목록', () => {
  it('품번, 이름, 개정과 BOM 용도를 보여 주고 지정한 개정의 PDM 화면으로 연결한다', async () => {
    await openGates();

    const [part, bom] = targetList().getAllByRole('listitem');
    expect(part).toHaveTextContent('품목');
    expect(part).toHaveTextContent('지정 개정 A');
    expect(within(part).getByRole('link', { name: 'ACT-100 구동 모듈' })).toHaveAttribute(
      'href',
      '/pdm/parts?scope=s-1&part=part-1&revision=part-1-r1',
    );
    expect(bom).toHaveTextContent('BOM · MBOM');
    expect(within(bom).getByRole('link')).toHaveAttribute('href', '/pdm/bom?scope=s-1&bom=bom-1&bomRev=bom-1-r1');
  });

  it('볼 수 없는 대상은 개수 없이 접근 제한된 항목이 있다고만 알린다', async () => {
    state = { ...state, role: 'VIEWER', items: [], hasRestrictedItems: true, gate: { violations: [RESTRICTED_VIOLATION] } };
    await openGates();

    const section = screen.getByTestId('gate-pdm-targets-PLAN');
    expect(section).toHaveTextContent(/^PDM 대상접근 제한된 항목 있음$/);
    const violation = within(screen.getByTestId('gate-violations-PLAN'));
    expect(violation.getByText(RESTRICTED_VIOLATION.message)).toBeInTheDocument();
    expect(violation.queryByRole('button')).not.toBeInTheDocument();
  });

  it.each([
    ['PM이 아니면', { role: 'MEMBER' as const }],
    ['결재 중이면', { gate: { status: 'IN_REVIEW' as const, activeRequestId: 'app-1' } }],
    ['취소된 프로젝트면', { status: 'CANCELLED' as const }],
  ])('%s 목록만 보이고 추가와 제거 버튼이 없다', async (_, change) => {
    state = { ...state, ...change };
    await openGates();

    expect(targetList().getAllByRole('listitem')).toHaveLength(2);
    expect(targetList().queryByRole('button')).not.toBeInTheDocument();
    expect(addButton()).not.toBeInTheDocument();
  });

  it('지정한 대상이 없으면 PM에게 추가 버튼만 더 보이고, 잠긴 게이트의 대상은 읽지 않는다', async () => {
    state.items = [];
    await openGates();

    expect(screen.getByTestId('gate-pdm-targets-PLAN')).toHaveTextContent(/^PDM 대상 추가$/);
    expect(screen.queryByTestId('gate-pdm-targets-DESIGN')).not.toBeInTheDocument();
    expect(calls.some((c) => c.path.includes('/pa-g2/'))).toBe(false);
  });

  it('지정한 대상이 없으면 PM이 아닌 사람의 화면은 그대로다', async () => {
    state = { ...state, items: [], role: 'APPROVER' };
    await openGates();

    expect(listReads()).toBe(1);
    expect(screen.queryByTestId('gate-pdm-targets-PLAN')).not.toBeInTheDocument();
  });

  it('불러오지 못하면 이유를 알리고 다시 시도할 수 있다', async () => {
    overrides.push({ method: 'GET', path: TARGETS, respond: () => failure(500, 'INTERNAL_ERROR', '서버 오류') });
    await openGates();
    expect(planCard().getByRole('alert')).toHaveTextContent('서버 오류');
    expect(addButton()).not.toBeInTheDocument();

    await user.click(planCard().getByRole('button', { name: '다시 시도' }));

    expect(await planCard().findByText('ACT-100 구동 모듈')).toBeInTheDocument();
    expect(planCard().queryByRole('alert')).not.toBeInTheDocument();
  });

  it('나중에 불러오지 못하면 지정한 대상을 두고 최신이 아닐 수 있다고 알린다', async () => {
    await openGates();
    overrides.push({ method: 'GET', path: TARGETS, respond: () => failure(503, 'INTERNAL_ERROR', '서버 오류') });
    await user.click(targetList().getByRole('button', { name: '품목 ACT-100 제거' }));
    expect(await planCard().findByText(/최신이 아닐 수 있습니다/)).toBeInTheDocument();
    expect(targetList().getAllByRole('listitem')).toHaveLength(2);
    const retry = planCard().getByRole('button', { name: '다시 시도' });
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(targetList().getAllByRole('listitem')).toHaveLength(1));
    expect(planCard().queryByText(/최신이 아닐 수 있습니다/)).not.toBeInTheDocument();
    expect(screen.getByTestId('gate-pdm-targets-PLAN')).toHaveFocus();
  });

  it('나중에 읽기를 거절당하면 앞서 지정한 대상을 감추고 이유만 알린다', async () => {
    await openGates();
    overrides.push({ method: 'GET', path: TARGETS, respond: () => failure(403, 'FORBIDDEN', '권한이 없습니다.') });
    await user.click(targetList().getByRole('button', { name: '품목 ACT-100 제거' }));
    expect(await planCard().findByText('권한이 없습니다.')).toBeInTheDocument();
    expect(planCard().queryByRole('list', { name: '기획 (PLAN) PDM 대상 목록' })).not.toBeInTheDocument();
    expect(planCard().queryByText(/최신이 아닐 수 있습니다/)).not.toBeInTheDocument();
    await waitFor(() => expect(addButton()).toHaveFocus());
  });

  it('목록의 버전이 더 새것이면 화면에 알린다', async () => {
    overrides.push({
      method: 'GET',
      path: TARGETS,
      respond: () => json({ projectVersion: 9, items: [PART], hasRestrictedItems: false }),
    });
    await openGates();

    expect(screen.getByTestId('remote-update-banner')).toHaveTextContent('v9');
  });
});

describe('PDM 대상 추가와 제거', () => {
  it('멤버인 범위에서 고른 BOM의 최신 발행 개정을 지정하고 새 목록을 보여 준다', async () => {
    state.items = [PART];
    await openGates();
    const modal = await openPicker();
    expect(modal.queryByRole('option', { name: /남의 범위/ })).not.toBeInTheDocument();
    expect(modal.getByRole('option', { name: /ACT-100/ })).toBeDisabled();
    await pickBom(modal);
    expect(modal.getByRole('option', { name: 'ACT-200 제조 모듈 · MBOM' })).toBeInTheDocument();
    expect(modal.getByText('지정할 개정: A.2 (최신 발행본)')).toBeInTheDocument();

    await user.click(modal.getByRole('button', { name: '대상 지정' }));

    await waitFor(() => expect(targetList().getAllByRole('listitem')).toHaveLength(2));
    expect(writes()).toEqual([
      {
        method: 'POST',
        path: '/projects/pa/gates/pa-g/pdm-targets',
        ifMatch: '"8"',
        body: { entityType: 'BOM', entityId: 'bom-1', revisionId: 'r2' },
      },
    ]);
    expect(screen.queryByTestId('add-gate-pdm-target-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v9');
    await waitFor(() => expect(addButton()).toHaveFocus());
  });

  it('같은 품목의 EBOM과 MBOM을 용도로 구분해 보여 주고 고른 것을 지정한다', async () => {
    state.items = [];
    await openGates();
    const modal = await openPicker();
    await user.click(modal.getByRole('radio', { name: 'BOM' }));

    const mbom = await modal.findByRole('option', { name: 'ACT-200 제조 모듈 · MBOM' });
    const ebom = modal.getByRole('option', { name: 'ACT-200 제조 모듈 · EBOM' });
    expect([mbom, ebom].map((option) => (option as HTMLOptionElement).value)).toEqual(['bom-1', 'bom-2']);
    await pickBom(modal, 'bom-1');
    await user.click(modal.getByRole('button', { name: '대상 지정' }));

    expect(await planCard().findByText('BOM · MBOM')).toBeInTheDocument();
    expect(writes().map((w) => w.body)).toEqual([{ entityType: 'BOM', entityId: 'bom-1', revisionId: 'r2' }]);
  });

  it('발행된 개정이 없으면 지정할 수 없다', async () => {
    await openGates();
    const modal = await openPicker();

    await user.selectOptions(modal.getByRole('combobox', { name: '품목' }), 'part-9');

    expect(await modal.findByText('발행된 개정이 없어 지정할 수 없습니다.')).toBeInTheDocument();
    expect(modal.getByRole('button', { name: '대상 지정' })).toBeDisabled();
  });

  it.each([
    ['범위', /^\/pdm\/scopes$/, 'PDM 범위', '멤버인 PDM 범위 없음'],
    ['품목', /^\/pdm\/scopes\/s-1\/parts$|\/parts\?/, '품목', '품목 없음'],
  ])('%s 목록을 읽지 못하면 없다고 하지 않고 창 안에서 다시 읽는다', async (_, path, label, empty) => {
    await openGates();
    overrides.push({ method: 'GET', path, respond: () => failure(503, 'INTERNAL_ERROR', '서버 오류') });
    await user.click(addButton()!);
    const modal = within(await screen.findByTestId('add-gate-pdm-target-modal'));
    const retry = await modal.findByRole('button', { name: '다시 시도' });
    expect(modal.getByRole('combobox', { name: label })).toHaveTextContent('불러오지 못함');
    expect(modal.queryByText(empty)).not.toBeInTheDocument();
    await user.click(retry);
    await waitFor(() => expect(modal.getByRole('combobox', { name: '품목' })).toBeEnabled());
    expect(modal.getByRole('option', { name: /ACT-900/ })).toBeInTheDocument();
    expect(screen.getByTestId('add-gate-pdm-target-modal')).toContainElement(document.activeElement as HTMLElement);
  });

  it('개정을 읽지 못하면 발행된 개정이 없다고 하지 않고 다시 읽는다', async () => {
    await openGates();
    const modal = await openPicker();
    overrides.push({ method: 'GET', path: /part-9\/revisions/, respond: () => failure(503, 'INTERNAL_ERROR', '서버 오류') });
    await user.selectOptions(modal.getByRole('combobox', { name: '품목' }), 'part-9');
    const retry = await modal.findByRole('button', { name: '다시 시도' });
    expect(modal.getByText('개정을 불러오지 못했습니다.')).toBeInTheDocument();
    expect(modal.queryByText('발행된 개정이 없어 지정할 수 없습니다.')).not.toBeInTheDocument();
    await user.click(retry);
    expect(await modal.findByText('발행된 개정이 없어 지정할 수 없습니다.')).toBeInTheDocument();
  });

  it('거절된 뒤 개정 읽기도 거절당하면 앞서 본 개정을 감추고 고른 값은 둔다', async () => {
    state.items = [];
    await openGates();
    const modal = await openPicker();
    await pickBom(modal);
    overrides.push(
      { method: 'POST', path: TARGETS, respond: () => failure(403, 'FORBIDDEN', '지정할 권한이 없습니다.') },
      { method: 'GET', path: /bom-1\/revisions/, respond: () => failure(403, 'FORBIDDEN', '읽을 권한이 없습니다.') },
    );
    await user.click(modal.getByRole('button', { name: '대상 지정' }));
    expect(await modal.findByText('읽을 권한이 없습니다.')).toBeInTheDocument();
    expect(modal.queryByText(/지정할 개정/)).not.toBeInTheDocument();
    expect(modal.queryByText('발행된 개정이 없어 지정할 수 없습니다.')).not.toBeInTheDocument();
    expect(modal.queryByText(/최신이 아닐 수 있습니다/)).not.toBeInTheDocument();
    expect(modal.getByRole('combobox', { name: 'BOM' })).toHaveValue('bom-1');
  });

  it('409가 아닌 거절은 폼에 이유를 보여 주고 고른 값을 지킨다', async () => {
    state.items = [];
    overrides.push({ method: 'POST', path: TARGETS, respond: () => failure(400, 'INVALID_INPUT', '가장 최근에 발행된 개정만 지정할 수 있습니다.') });
    await openGates();
    const modal = await openPicker();
    await pickBom(modal);

    await user.click(modal.getByRole('button', { name: '대상 지정' }));

    expect(await modal.findByRole('alert')).toHaveTextContent('가장 최근에 발행된 개정만');
    expect(modal.getByRole('combobox', { name: 'BOM' })).toHaveValue('bom-1');
    expect(writes()).toHaveLength(1);
  });

  it('추가가 409면 다시 보내지 않고 이유와 최신 목록을 보여 준다', async () => {
    state.items = [];
    overrides.push({
      method: 'POST',
      path: TARGETS,
      respond: () => {
        // 그사이 다른 사람이 품목을 지정했다.
        state = { ...state, version: 9, items: [PART] };
        return failure(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      },
    });
    await openGates();
    const modal = await openPicker();
    await pickBom(modal);

    await user.click(modal.getByRole('button', { name: '대상 지정' }));

    await waitFor(() => expect(screen.queryByTestId('add-gate-pdm-target-modal')).not.toBeInTheDocument());
    expect(planCard().getByRole('alert')).toHaveTextContent(/다른 사용자가 먼저 변경했습니다\..*자동으로 다시 보내지 않았습니다/);
    expect(await planCard().findByText('ACT-100 구동 모듈')).toBeInTheDocument();
    await settle();
    expect(writes()).toHaveLength(1);

    // 사용자가 다시 누르면 새 버전으로 보낸다.
    await pickBom(await openPicker());
    await user.click(screen.getByTestId('confirm-add-gate-pdm-target-btn'));
    await waitFor(() => expect(targetList().getAllByRole('listitem')).toHaveLength(2));
    expect(writes().map((w) => w.ifMatch)).toEqual(['"8"', '"9"']);
  });

  it('제거하면 목록에서 빠지고, 409면 다시 보내지 않고 최신 목록을 보여 준다', async () => {
    await openGates();
    await user.click(planCard().getByRole('button', { name: '품목 ACT-100 제거' }));
    await waitFor(() => expect(targetList().getAllByRole('listitem')).toHaveLength(1));
    await waitFor(() => expect(addButton()).toHaveFocus());

    overrides.push({
      method: 'DELETE',
      path: TARGETS,
      respond: () => {
        state = { ...state, version: 10, gate: { status: 'IN_REVIEW', activeRequestId: 'app-1' } };
        return failure(409, 'INVALID_TRANSITION', '현재 열린 게이트의 대상만 바꿀 수 있습니다.');
      },
    });
    const reads = listReads();
    await user.click(planCard().getByRole('button', { name: 'BOM · MBOM ACT-200 제거' }));

    expect(await planCard().findByRole('alert')).toHaveTextContent('현재 열린 게이트의 대상만 바꿀 수 있습니다.');
    await waitFor(() => expect(addButton()).not.toBeInTheDocument());
    expect(targetList().getAllByRole('listitem')).toHaveLength(1);
    expect(listReads()).toBeGreaterThan(reads);
    expect(writes().map((w) => [w.method, w.path, w.ifMatch])).toEqual([
      ['DELETE', '/projects/pa/gates/pa-g/pdm-targets/t-part', '"8"'],
      ['DELETE', '/projects/pa/gates/pa-g/pdm-targets/t-bom', '"9"'],
    ]);
  });

  it('제거가 404로 실패해도 목록과 프로젝트 전체를 재조회해 이미 사라진 대상을 정리한다', async () => {
    await openGates();
    overrides.push({
      method: 'DELETE',
      path: TARGETS,
      respond: () => {
        state = { ...state, items: [MBOM] };
        return failure(404, 'NOT_FOUND', '이미 제거된 PDM 대상입니다.');
      },
    });
    const readsBefore = listReads();
    const projectReadsBefore = calls.filter((c) => c.method === 'GET' && c.path === '/projects/pa').length;

    await user.click(planCard().getByRole('button', { name: '품목 ACT-100 제거' }));

    expect(await planCard().findByRole('alert')).toHaveTextContent('이미 제거된 PDM 대상입니다.');
    await waitFor(() => expect(targetList().getAllByRole('listitem')).toHaveLength(1));
    expect(planCard().queryByText('ACT-100 구동 모듈')).not.toBeInTheDocument();
    expect(listReads()).toBeGreaterThan(readsBefore);
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/projects/pa').length).toBeGreaterThan(projectReadsBefore);
  });
});

describe('늦게 온 응답', () => {
  it('프로젝트를 바꾼 뒤 온 목록은 새 프로젝트에 나타나지 않는다', async () => {
    const release = hold('GET', TARGETS);
    const app = await openGates();

    await app.go('/projects/pb?tab=gates');
    await screen.findByRole('heading', { level: 1, name: 'B' });
    await release(json({ projectVersion: 99, items: [PART], hasRestrictedItems: true }));

    expect(screen.queryByText('ACT-100 구동 모듈')).not.toBeInTheDocument();
    expect(screen.queryByText('접근 제한된 항목 있음')).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });

  it('사용자를 바꾼 뒤 온 목록과 저장 결과는 새 사용자에게 나타나지 않는다', async () => {
    await openGates();
    const releaseWrite = hold('DELETE', TARGETS);
    await user.click(planCard().getByRole('button', { name: '품목 ACT-100 제거' }));
    state = { ...state, role: 'APPROVER', items: [], hasRestrictedItems: true };

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    expect(screen.queryByText('ACT-100 구동 모듈')).not.toBeInTheDocument();
    await screen.findByText('접근 제한된 항목 있음');
    await releaseWrite(failure(409, 'STALE_VERSION', '이전 사용자의 충돌'));

    expect(screen.queryByText('이전 사용자의 충돌')).not.toBeInTheDocument();
    expect(screen.getByTestId('gate-pdm-targets-PLAN')).toHaveTextContent(/^PDM 대상접근 제한된 항목 있음$/);
  });

  it('닫은 폼의 늦은 오류는 나타나지 않고, 저장이 끝나야 폼을 다시 연다', async () => {
    state.items = [];
    const release = hold('POST', TARGETS);
    await openGates();
    const first = await openPicker();
    await pickBom(first);
    await user.click(first.getByRole('button', { name: '대상 지정' }));
    await user.click(first.getByRole('button', { name: '취소' }));
    // 앞선 저장이 끝날 때까지 새로 열 수 없다.
    expect(addButton()).toBeDisabled();

    await release(failure(400, 'INVALID_INPUT', '이전 폼의 오류'));

    expect(addButton()).toBeEnabled();
    expect(screen.queryByText('이전 폼의 오류')).not.toBeInTheDocument();
  });

  it('저장하는 사이 다른 탭으로 옮겨도 프로젝트 버전은 새것이 된다', async () => {
    await openGates();
    const release = hold('DELETE', TARGETS);
    await user.click(planCard().getByRole('button', { name: '품목 ACT-100 제거' }));
    await user.click(screen.getByTestId('project-tab-tickets'));

    state.version = 9;
    await release(json({ projectId: 'pa', projectVersion: 9, result: { id: 't-part' } }));

    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v9');
  });
});

describe('PDM 위반과 기준선', () => {
  it('PDM 위반은 어디로도 연결하지 않고 목록에서 대상을 짚어 준다', async () => {
    const deliverable: Violation = { code: 'EVIDENCE_CHANGED', entityId: 'deliv-1', message: '산출물이 바뀌었습니다.' };
    expect(violationToUrl('pa', PDM_VIOLATION)).toBeNull();
    expect(isNavigableViolation(PDM_VIOLATION)).toBe(false);
    expect(violationToUrl('pa', deliverable)).toBe('/projects/pa?tab=deliverables&highlight=deliv-1');
    state.gate = { violations: [PDM_VIOLATION, deliverable] };
    await openGates();

    expect(screen.queryByTestId('violation-deeplink-EVIDENCE_CHANGED-part-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('violation-deeplink-EVIDENCE_CHANGED-deliv-1')).toBeInTheDocument();
    const [part, bom] = targetList().getAllByRole('listitem');
    expect(part).toHaveTextContent('확인 필요');
    expect(bom).not.toHaveTextContent('확인 필요');
  });

  it('조건을 재확인한 뒤 문제의 대상을 제거하면 예전 확인 결과가 남지 않는다', async () => {
    overrides.push({
      method: 'GET',
      path: /\/gates\/pa-g\/check$/,
      respond: () => json({ projectVersion: 8, eligible: false, violations: [PDM_VIOLATION] }),
    });
    await openGates();
    await user.click(screen.getByTestId('check-gate-btn-PLAN'));
    expect(await screen.findByTestId('gate-violations-PLAN')).toHaveTextContent(PDM_VIOLATION.message);

    await user.click(planCard().getByRole('button', { name: '품목 ACT-100 제거' }));

    await waitFor(() => expect(screen.queryByTestId('gate-violations-PLAN')).not.toBeInTheDocument());
  });

  it('같은 프로젝트 버전으로 게이트가 다시 읽혀도(새 PDM 발행본 등) 예전 통과 가능 결과가 남지 않는다', async () => {
    overrides.push({
      method: 'GET',
      path: /\/gates\/pa-g\/check$/,
      respond: () => json({ projectVersion: 8, eligible: true, violations: [] }),
    });
    await openGates();
    // 정상 조건 재확인 클릭 직후 결과가 유지된다.
    await user.click(screen.getByTestId('check-gate-btn-PLAN'));
    expect(planCard().getByText('통과 가능')).toBeInTheDocument();

    // PDM 새 발행본이 나와 게이트 위반이 생겼지만 프로젝트 버전은 8 그대로인 상태에서
    // 404 제거 등으로 프로젝트/게이트가 재조회되면 이전 checkResults가 비워진다.
    state = { ...state, gate: { violations: [PDM_VIOLATION] } };
    overrides.push({
      method: 'DELETE',
      path: TARGETS,
      respond: () => failure(404, 'NOT_FOUND', '이미 제거됨'),
    });
    await user.click(planCard().getByRole('button', { name: 'BOM · MBOM ACT-200 제거' }));

    expect(await screen.findByTestId('gate-violations-PLAN')).toHaveTextContent(PDM_VIOLATION.message);
    expect(planCard().queryByText('통과 가능')).not.toBeInTheDocument();
  });

  it('최종 승인이 막히면 이유를 연결 없이 보여 주고 결재는 대기로 남는다', async () => {
    const approval: Approval = {
      id: 'app-1',
      projectId: 'pa',
      projectVersion: 8,
      subjectRef: { module: 'PMS', entityType: 'GATE', entityId: 'pa-g', revisionId: null },
      subjectTitle: 'A · PLAN',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2027-01-12T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };
    overrides.push(
      { method: 'GET', path: /^\/approvals\?/, respond: () => json({ items: [approval] }) },
      { method: 'GET', path: /^\/approvals\/app-1$/, respond: () => json(approval) },
      {
        method: 'POST',
        path: /\/approve$/,
        respond: () => failure(409, 'GATE_BLOCKED', '게이트 통과 조건을 충족하지 못했습니다.', [PDM_VIOLATION, RESTRICTED_VIOLATION]),
      },
    );
    renderApp('/approvals?box=mine&id=app-1', 'qa');
    await user.click(await screen.findByTestId('approve-approval-btn'));

    const banner = within(await screen.findByTestId('api-error-banner'));
    expect(banner.getByText(PDM_VIOLATION.message)).toBeInTheDocument();
    expect(banner.getByText(RESTRICTED_VIOLATION.message)).toBeInTheDocument();
    expect(banner.queryByTestId(/banner-violation-link/)).not.toBeInTheDocument();
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
    expect(writes()).toHaveLength(1);
  });

  describe('통과한 게이트', () => {
    beforeEach(() => {
      state.gate = { status: 'PASSED', passedAt: '2027-01-20T05:00:00Z', baselineId: 'base-1' };
      baseline = {
        projectVersion: 8,
        baselineId: 'base-1',
        gateId: 'pa-g',
        createdBy: 'u-qa',
        createdAt: '2027-01-20T05:00:00Z',
        hasRestrictedItems: false,
        items: [
          { ref: MBOM.ref, name: MBOM.name, revisionLabel: 'A', usage: 'MBOM' },
          { ref: PART.ref, name: PART.name, revisionLabel: 'A', usage: null },
          {
            ref: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'deliv-1', revisionId: 'rev-1' },
            name: '요구사항서',
            revisionLabel: 'v1',
            usage: null,
          },
        ],
      };
    });
    const openBaseline = async () => {
      await openGates();
      await user.click(planCard().getByRole('button', { name: /고정된 항목 보기/ }));
      return planCard().findByRole('list', { name: '기획 (PLAN) 기준선 항목' });
    };

    it('기준선에 PDM 항목의 이름, 개정, 용도를 보여 주고 PDM 화면으로 연결한다', async () => {
      const [bom, part, deliverable] = within(await openBaseline()).getAllByRole('listitem');

      expect(await within(bom).findByRole('link', { name: 'ACT-200 제조 모듈' })).toHaveAttribute(
        'href',
        '/pdm/bom?scope=s-1&bom=bom-1&bomRev=bom-1-r1',
      );
      expect(bom).toHaveTextContent('BOM · MBOM');
      expect(bom).toHaveTextContent('고정 개정 A');
      expect(part).toHaveTextContent('품목');
      expect(deliverable).toHaveTextContent('산출물');
      expect(within(deliverable).queryByRole('link')).not.toBeInTheDocument();
      expect(planCard().queryByText('접근 제한된 항목 있음')).not.toBeInTheDocument();
      expect(screen.queryByTestId('gate-pdm-targets-PLAN')).not.toBeInTheDocument();
    });

    it('볼 수 없는 항목은 접근 제한 표시 하나만 보이고 지정 목록을 읽지 않는다', async () => {
      baseline = { ...baseline, hasRestrictedItems: true, items: baseline.items.slice(2) };

      expect(within(await openBaseline()).getAllByRole('listitem')).toHaveLength(1);

      expect(planCard().getByText('접근 제한된 항목 있음')).toBeInTheDocument();
      expect(listReads()).toBe(0);
    });

    it('지정 목록을 읽지 못하면 연결 없이 이름과 개정만 보여 준다', async () => {
      overrides.push({ method: 'GET', path: TARGETS, respond: () => failure(500, 'INTERNAL_ERROR', '서버 오류') });
      const list = within(await openBaseline());
      await settle();

      expect(list.getByText('제조 모듈')).toBeInTheDocument();
      expect(list.queryByRole('link')).not.toBeInTheDocument();
      expect(planCard().queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
