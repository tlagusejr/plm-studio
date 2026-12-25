import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppRoutes } from '../../src/App';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { ApprovalsPage } from '../../src/features/pms/approvals/ApprovalsPage';
import type { Approval, Eco, Ecr, PdmScope } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MEMBERS = [
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' as const },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' as const },
];
const released = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' });
const inWork = makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B', iteration: 1, sequenceNo: 2, state: 'IN_WORK' });
const PART = makePart({ id: 'part-1', number: 'P-1001', name: '플레이트', revision: inWork, latestRevisionId: 'rev-b1' });
const PINNED = {
  entityType: 'PART',
  entityId: 'part-1',
  number: 'P-1001',
  name: '플레이트',
  revision: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' as const },
};

function makeEcr(overrides: Partial<Ecr> = {}): Ecr {
  return {
    id: 'ecr-1',
    number: 'ECR-1001',
    title: '강도 보강 요청',
    reason: '시험에서 균열',
    ownerId: 'u-engineer',
    status: 'DRAFT',
    draftRevision: 1,
    items: [],
    lastApprovalId: null,
    ecoId: null,
    ecoNumber: null,
    ecoStatus: null,
    ...overrides,
  };
}

interface Write {
  method: string;
  path: string;
  ifMatch: string | null;
  body: any;
}

/** ECR 한 건을 가진 작은 서버. 테스트가 `state`를 바꿔 결재 결과나 다른 사용자의 변경을 흉내 낸다. */
function server(
  initial: Ecr | null,
  options: { role?: PdmScope['myRole']; intercept?: (req: MockRequest) => Response | Promise<Response> | undefined } = {},
) {
  const state = { ecr: initial, version: 5 };
  const writes: Write[] = [];
  const scope = makeScope({ id: 'scope-1', myRole: options.role ?? 'EDITOR' });
  const reply = (result: unknown, status = 200) => jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result }, status);
  const eco = (): Eco => ({
    id: 'eco-1',
    number: state.ecr!.ecoNumber!,
    title: state.ecr!.title,
    reason: state.ecr!.reason,
    ownerId: 'u-engineer',
    status: state.ecr!.ecoStatus!,
    items: [],
    lastApprovalId: null,
    ecnId: null,
    ecrId: 'ecr-1',
  });
  installMockFetch(async (req) => {
    if (req.method !== 'GET') {
      writes.push({ method: req.method, path: req.pathname.replace(BASE, ''), ifMatch: req.headers.get('If-Match'), body: req.body });
    }
    const intercepted = options.intercept?.(req);
    if (intercepted) return intercepted;
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [{ ...scope, scopeVersion: state.version }] });
    if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: state.version, items: MEMBERS });
    if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: state.version, items: [PART] });
    if (req.pathname === `${BASE}/parts/part-1/revisions`) return jsonResponse({ scopeVersion: state.version, items: [inWork, released] });
    if (req.pathname === `${BASE}/ecos` && req.method === 'GET') {
      return jsonResponse({ scopeVersion: state.version, items: state.ecr?.ecoId ? [eco()] : [] });
    }
    if (req.pathname === `${BASE}/ecos/eco-1`) return jsonResponse({ scopeVersion: state.version, item: eco() });
    if (req.pathname === `${BASE}/ecrs` && req.method === 'GET') {
      return jsonResponse({ scopeVersion: state.version, items: state.ecr ? [state.ecr] : [] });
    }
    if (req.pathname === `${BASE}/ecrs` && req.method === 'POST') {
      state.version += 1;
      state.ecr = makeEcr(req.body);
      return reply(state.ecr, 201);
    }
    if (req.pathname === `${BASE}/ecrs/ecr-1` && req.method === 'GET') {
      return jsonResponse({ scopeVersion: state.version, item: state.ecr });
    }
    if (req.pathname === `${BASE}/ecrs/ecr-1` && req.method === 'PUT') {
      state.version += 1;
      state.ecr = { ...state.ecr!, title: req.body.title, reason: req.body.reason, items: req.body.items.length ? [PINNED] : [] };
      return reply(state.ecr);
    }
    if (req.pathname === `${BASE}/ecrs/ecr-1/submit`) {
      state.version += 1;
      state.ecr = { ...state.ecr!, status: 'IN_REVIEW', lastApprovalId: 'appr-1' };
      return reply(state.ecr);
    }
    if (req.pathname === `${BASE}/ecrs/ecr-1/eco`) {
      state.version += 1;
      state.ecr = { ...state.ecr!, ecoId: 'eco-1', ecoNumber: req.body.number, ecoStatus: 'DRAFT' };
      return reply(eco(), 201);
    }
    return undefined;
  });
  return { state, writes };
}

const open = (login: string, entry = '/pdm/ecr?scope=scope-1&ecr=ecr-1') =>
  renderWithProviders(<PdmEcrPage />, { entries: [entry], login });

describe('ECR flows', () => {
  it('ECR-UI-01 작성·저장·상신은 If-Match를 보내고 발행 개정만 고르며 반려 뒤 초안 개정을 보여 준다', async () => {
    const { state, writes } = server(null);
    open('engineer', '/pdm/ecr?scope=scope-1');
    const user = userEvent.setup();

    await screen.findByText('등록된 ECR이 없습니다.');
    await user.click(screen.getByTestId('pdm-open-create-ecr-btn'));
    const modal = await screen.findByTestId('pdm-create-ecr-modal');
    await user.type(within(modal).getByTestId('pdm-ecr-number-input'), 'ECR-1001');
    await user.type(within(modal).getByTestId('pdm-ecr-title-input'), '강도 보강 요청');
    await user.click(within(modal).getByTestId('pdm-create-ecr-submit'));
    expect(within(modal).getByTestId('pdm-create-ecr-error')).toHaveTextContent('요청 사유');
    expect(writes).toEqual([]);
    await user.type(within(modal).getByTestId('pdm-ecr-reason-input'), '시험에서 균열');
    await user.click(within(modal).getByTestId('pdm-create-ecr-submit'));

    const form = await screen.findByTestId('pdm-ecr-edit-form');
    expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeDisabled();
    const picker = within(form).getByTestId('pdm-ecr-item-picker');
    await waitFor(() => expect(within(picker).getByRole('option', { name: /P-1001/ })).toBeInTheDocument());
    await user.selectOptions(within(picker).getByTestId('pdm-ecr-item-entity'), 'part-1');
    const revision = within(picker).getByTestId('pdm-ecr-item-revision') as HTMLSelectElement;
    await waitFor(() => expect(revision.value).toBe('rev-a1'));
    expect([...revision.options].map((option) => option.value)).toEqual(['rev-a1']);
    await user.click(within(picker).getByTestId('pdm-ecr-item-add-btn'));
    await user.click(screen.getByTestId('pdm-ecr-save-btn'));

    await waitFor(() => expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-ecr-submit-btn'));
    const submitModal = await screen.findByTestId('pdm-ecr-submit-modal');
    await user.click(await within(submitModal).findByTestId('pdm-ecr-approver-u-qa'));
    await user.click(within(submitModal).getByTestId('pdm-ecr-submit-confirm'));
    await waitFor(() => expect(screen.getByTestId('pdm-ecr-readonly-reason')).toHaveTextContent('결재 중인 ECR'));
    expect(screen.queryByTestId('pdm-ecr-edit-form')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-ecr-submit-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-ecr-create-eco-btn')).not.toBeInTheDocument();

    expect(writes.map((w) => [w.method, w.path, w.ifMatch])).toEqual([
      ['POST', '/ecrs', '"5"'],
      ['PUT', '/ecrs/ecr-1', '"6"'],
      ['POST', '/ecrs/ecr-1/submit', '"7"'],
    ]);
    expect(writes[1].body.items).toEqual([{ entityType: 'PART', entityId: 'part-1', revisionId: 'rev-a1' }]);
    expect(writes[2].body).toEqual({ approverIds: ['u-qa'] });

    state.version += 1;
    state.ecr = { ...state.ecr!, status: 'DRAFT', draftRevision: 2 };
    await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('pdm-ecr-draft-revision')).toHaveTextContent('초안 개정 2'));
    expect(screen.getByTestId('pdm-ecr-edit-form')).toBeInTheDocument();
  });

  it('ECR-UI-02 승인된 ECR에서 ECO를 만들고 두 화면이 서로 연결되며 ECO의 현재 상태를 보여 준다', async () => {
    const { state, writes } = server(makeEcr({ status: 'APPROVED', items: [PINNED] }));
    const view = open('engineer');
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('pdm-ecr-create-eco-btn'));
    const modal = await screen.findByTestId('pdm-ecr-eco-modal');
    await user.type(within(modal).getByTestId('pdm-ecr-eco-number-input'), 'ECO-2001');
    await user.click(within(modal).getByTestId('pdm-ecr-eco-submit'));

    const link = await screen.findByTestId('pdm-ecr-eco-link');
    expect(link).toHaveAttribute('href', '/pdm/eco?scope=scope-1&eco=eco-1');
    expect(screen.getByTestId('pdm-ecr-eco-status')).toHaveTextContent('초안');
    expect(screen.queryByTestId('pdm-ecr-create-eco-btn')).not.toBeInTheDocument();
    expect(writes).toEqual([{ method: 'POST', path: '/ecrs/ecr-1/eco', ifMatch: '"5"', body: { number: 'ECO-2001' } }]);

    state.ecr = { ...state.ecr!, ecoStatus: 'RELEASED' };
    await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('pdm-ecr-eco-status')).toHaveTextContent('발행 완료'));
    expect(screen.getByTestId('pdm-ecr-detail')).toHaveTextContent('승인됨');

    view.unmount();
    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    expect(await screen.findByTestId('pdm-eco-ecr-link')).toHaveAttribute('href', '/pdm/ecr?scope=scope-1&ecr=ecr-1');
  });

  it('ECR-UI-03 조회자와 비소유자는 상태를 바꿀 수 없다', async () => {
    server(makeEcr({ items: [PINNED] }), { role: 'VIEWER' });
    const view = open('viewer');
    expect(await screen.findByTestId('pdm-ecr-readonly-reason')).toHaveTextContent('읽기');
    expect(screen.getByTestId('pdm-open-create-ecr-btn')).toBeDisabled();
    expect(screen.queryByTestId('pdm-ecr-edit-form')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeDisabled();
    view.unmount();

    server(makeEcr({ items: [PINNED] }), { role: 'MANAGER' });
    const other = open('pm');
    expect(await screen.findByTestId('pdm-ecr-readonly-reason')).toHaveTextContent('소유');
    expect(screen.queryByTestId('pdm-ecr-edit-form')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeDisabled();
    other.unmount();

    server(makeEcr({ status: 'APPROVED', items: [PINNED] }), { role: 'VIEWER' });
    open('viewer');
    await screen.findByTestId('pdm-ecr-items-table');
    expect(screen.queryByTestId('pdm-ecr-create-eco-btn')).not.toBeInTheDocument();
  });

  it('ECR-UI-03 ECO 생성 충돌은 자동 재전송 없이 최신 버전을 받아 다시 눌러야 보낸다', async () => {
    let rejected = false;
    const { state, writes } = server(makeEcr({ status: 'APPROVED', items: [PINNED] }), {
      intercept: (req) => {
        if (!req.pathname.endsWith('/ecrs/ecr-1/eco') || rejected) return undefined;
        rejected = true;
        state.version = 9;
        return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      },
    });
    open('engineer');
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('pdm-ecr-create-eco-btn'));
    const modal = await screen.findByTestId('pdm-ecr-eco-modal');
    await user.type(within(modal).getByTestId('pdm-ecr-eco-number-input'), 'ECO-2001');
    await user.click(within(modal).getByTestId('pdm-ecr-eco-submit'));
    await waitFor(() => expect(modal).toHaveTextContent('다른 사용자가 먼저 변경했습니다.'));
    await waitFor(() => expect(within(modal).getByTestId('pdm-ecr-eco-submit')).toBeEnabled());
    expect(writes).toHaveLength(1);

    await user.click(within(modal).getByTestId('pdm-ecr-eco-submit'));
    await screen.findByTestId('pdm-ecr-eco-link');
    expect(writes.map((w) => w.ifMatch)).toEqual(['"5"', '"9"']);
  });

  it('ECR-UI-04 사용자 전환 뒤 늦게 도착한 저장 응답은 새 사용자 화면에 반영하지 않는다', async () => {
    let release: (response: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      release = resolve;
    });
    server(makeEcr({ items: [PINNED] }), { intercept: (req) => (req.method === 'PUT' ? late : undefined) });
    renderWithProviders(<AppRoutes />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-1'], login: 'engineer' });
    const user = userEvent.setup();

    const title = await screen.findByTestId('pdm-ecr-edit-title');
    await user.clear(title);
    await user.type(title, '비공개 초안');
    await user.click(screen.getByTestId('pdm-ecr-save-btn'));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await screen.findByText('ECR을 선택하세요.');

    await act(async () => {
      release(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: makeEcr({ title: '비공개 초안', items: [PINNED] }) }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(screen.queryByTestId('pdm-ecr-edit-form')).not.toBeInTheDocument();
    expect(screen.queryByText('비공개 초안')).not.toBeInTheDocument();
    expect(screen.getByText('ECR을 선택하세요.')).toBeInTheDocument();
  });

  it('ECR-UI-04b 사용자 전환 뒤 늦게 도착한 저장 응답은 버려서 새 사용자 화면을 다시 읽거나 갱신하지 않는다', async () => {
    let release!: (response: Response) => void;
    let putSent = false;
    const late = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let current = makeEcr({ items: [PINNED] });
    const reads: string[] = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ myRole: req.demoUser === 'qa' ? 'APPROVER' : 'EDITOR', scopeVersion: 5 })] });
      }
      const path = req.pathname.replace('/api/v1/pdm/scopes/scope-1', '');
      if (req.method === 'PUT' && path === '/ecrs/ecr-1') {
        putSent = true;
        return late;
      }
      if (req.method === 'GET' && (path === '/ecrs' || path === '/ecrs/ecr-1')) {
        reads.push(path);
      }
      if (path === '/ecrs') return jsonResponse({ scopeVersion: 5, items: [current] });
      if (path === '/ecrs/ecr-1') return jsonResponse({ scopeVersion: 5, item: current });
      if (req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });

    renderWithProviders(<AppRoutes />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-1'], login: 'engineer' });
    const user = userEvent.setup();

    const title = await screen.findByTestId('pdm-ecr-edit-title');
    await user.clear(title);
    await user.type(title, '비공개 초안');
    await user.click(screen.getByTestId('pdm-ecr-save-btn'));
    await waitFor(() => expect(putSent).toBe(true));

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await screen.findByText('ECR을 선택하세요.');
    await waitFor(() => expect(screen.getByTestId('pdm-ecr-row-ecr-1')).toHaveTextContent('강도 보강 요청'));

    reads.length = 0;
    current = makeEcr({ title: '비공개 초안', items: [PINNED] });
    await act(async () => {
      release(jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: current }));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(reads).toEqual([]);
    expect(screen.getByTestId('pdm-ecr-row-ecr-1')).toHaveTextContent('강도 보강 요청');
    expect(screen.queryByText('비공개 초안')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-ecr-edit-form')).not.toBeInTheDocument();
  });

  it('ECR-UI-05 공통 결재함이 ECR 화면으로 이동하고 반려 사유와 버전을 지켜 결정한다', async () => {
    const approval: Approval = {
      id: 'appr-1',
      projectId: 'scope-1',
      projectVersion: 7,
      subjectRef: { module: 'PDM', entityType: 'ECR', entityId: 'ecr-1', revisionId: null },
      subjectTitle: '강도 보강 요청',
      requesterId: 'u-engineer',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-23T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };
    const calls: Array<{ path: string; ifMatch: string | null; body: unknown }> = [];
    installMockFetch((req) => {
      if (req.method === 'POST') {
        calls.push({ path: req.pathname, ifMatch: req.headers.get('If-Match'), body: req.body });
        return jsonResponse({ projectId: 'scope-1', projectVersion: 8, result: { ...approval, status: 'REJECTED', projectVersion: 8 } });
      }
      if (req.pathname === '/api/v1/approvals') return jsonResponse({ items: [approval] });
      if (req.pathname === '/api/v1/approvals/appr-1') return jsonResponse(approval);
      return undefined;
    });

    const approver = renderWithProviders(<ApprovalsPage />, { entries: ['/approvals?box=mine&id=appr-1'], login: 'qa' });
    const user = userEvent.setup();
    expect(await screen.findByRole('link', { name: /대상 화면 이동/ })).toHaveAttribute('href', '/pdm/ecr?scope=scope-1&ecr=ecr-1');
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
    expect(screen.queryByTestId('withdraw-approval-btn')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('reject-approval-btn'));
    expect(screen.getByTestId('reject-validation-error')).toBeInTheDocument();
    expect(calls).toEqual([]);
    await user.type(screen.getByTestId('approval-comment-input'), '근거 보완');
    await user.click(screen.getByTestId('reject-approval-btn'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ path: '/api/v1/approvals/appr-1/reject', ifMatch: '"7"', body: { comment: '근거 보완' } });
    approver.unmount();

    renderWithProviders(<ApprovalsPage />, { entries: ['/approvals?box=sent&id=appr-1'], login: 'engineer' });
    await user.click(await screen.findByTestId('withdraw-approval-btn'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ path: '/api/v1/approvals/appr-1/withdraw', ifMatch: '"7"' });
    expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument();
  });
});
