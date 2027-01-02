import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { useSession } from '../../src/context/SessionContext';
import { MBOM_WARNING_CONCURRENCY } from '../../src/features/pdm/change/MbomWarnings';
import type { Approval, BomDetail, Eco, EcoImpactItem, EcoItem, MbomQuantityState } from '../../src/api/types';
import {
  apiErrorResponse,
  bomTreeOf,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';

function bomTarget(id: string, usage: EcoItem['usage'], overrides: Partial<EcoItem> = {}): EcoItem {
  return {
    entityType: 'BOM',
    entityId: id,
    usage,
    number: `P-${id}`,
    name: '조립품',
    from: null,
    to: { revisionId: `${id}-r2`, revisionLabel: 'B', iteration: 1, state: 'IN_REVIEW' },
    ...overrides,
  };
}
const mbom = (id: string) => bomTarget(id, 'MBOM');
const ebom = (id: string) => bomTarget(id, 'EBOM');
const part: EcoItem = { ...bomTarget('part', null), entityType: 'PART' };

const comparison = (state: MbomQuantityState) => ({ sourceLineKeys: ['e'], lineKeys: ['m'], state, sourceTotal: null, mbomTotal: null });

/** 원본 없음 2행, 수량 차이 1행(비교할 수 없는 묶음은 빼고), 연결되지 않은 원본 3행. */
const WARNED: Partial<BomDetail> = {
  unmappedLineKeys: ['m1', 'm2'],
  unmappedSourceLineKeys: ['e1', 'e2', 'e3'],
  quantityComparisons: [comparison('DIFFERENT'), comparison('NOT_COMPARABLE'), comparison('NOT_COMPARABLE'), comparison('EQUAL')],
};
const CLEAN: Partial<BomDetail> = {
  unmappedLineKeys: [],
  unmappedSourceLineKeys: [],
  quantityComparisons: [comparison('EQUAL'), comparison('NOT_COMPARABLE')],
};
const WARNED_TEXT = '원본 없음 2행 · 수량 차이 1행 · 연결되지 않은 원본 3행';

function detailOf(req: MockRequest, values: Partial<BomDetail>): BomDetail {
  const id = /\/boms\/([^/]+)/.exec(req.pathname)![1];
  return makeBomDetail({ id, usage: 'MBOM', revision: makeRevision({ revisionId: req.params.get('revisionId') ?? 'latest' }), ...values });
}
const detail = (req: MockRequest, values: Partial<BomDetail>) => jsonResponse({ scopeVersion: 5, item: detailOf(req, values) });
/** 같은 개정의 상세로 만든 트리. 화면은 둘이 어긋나면 BOM을 열지 않는다. */
const treeOf = (req: MockRequest, values: Partial<BomDetail>) => jsonResponse({ scopeVersion: 5, item: bomTreeOf(detailOf(req, values)) });

function approval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'app-1',
    projectId: 'scope-1',
    projectVersion: 7,
    subjectRef: { module: 'PDM', entityType: 'ECO', entityId: 'eco-1', revisionId: null },
    subjectTitle: '조립품 변경',
    requesterId: 'u-engineer',
    status: 'PENDING',
    currentSeq: 1,
    submittedAt: '2026-12-25T01:00:00Z',
    steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    ...overrides,
  };
}

type Reply = Response | Promise<Response>;

interface Options {
  items: EcoItem[];
  bom?: (req: MockRequest) => Reply;
  /** BOM 화면을 여는 테스트만 준다. */
  tree?: (req: MockRequest) => Reply;
  /** null이면 근거를 저장하기 전에 상신한 결재다. */
  evidence?: EcoItem[] | null | (() => Reply);
  eco?: Partial<Eco>;
  ecoReply?: () => Reply;
  approvals?: Approval[];
}

function serve({ items, bom = (req) => detail(req, WARNED), tree, evidence = items, eco = {}, ecoReply, approvals = [approval()] }: Options) {
  const requests: MockRequest[] = [];
  let current = approvals;
  const ecoOf = (id: string): Eco => ({
    id,
    number: 'ECO-1',
    title: '조립품 변경',
    reason: null,
    ownerId: 'u-pm',
    status: 'DRAFT',
    items,
    lastApprovalId: null,
    ecnId: null,
    ...eco,
  });
  const impact = (targets: EcoItem[]) =>
    targets.map((target): EcoImpactItem => ({ target, status: 'FIRST_RELEASE', usedIn: null, supersededBomRevisionIds: null, lineChanges: null }));
  installMockFetch((req) => {
    requests.push(req);
    const path = req.pathname.replace(/scope-\d/, 'scope-1');
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ id: 'scope-1' }), makeScope({ id: 'scope-2', code: 'PDM-002', name: '다른 범위' })] });
    }
    if (req.pathname === '/api/v1/approvals') return jsonResponse({ items: current });
    const [, approvalId, action] = /^\/api\/v1\/approvals\/([^/]+)(?:\/(\w+))?$/.exec(req.pathname) ?? [];
    if (approvalId) {
      if (action) {
        const status = action === 'approve' ? 'APPROVED' : 'REJECTED';
        current = current.map((item) => (item.id === approvalId ? { ...item, status, projectVersion: 8 } : item));
      }
      const found = current.find((item) => item.id === approvalId)!;
      return jsonResponse(action ? { projectId: 'scope-1', projectVersion: 8, result: found } : found);
    }
    if (/\/approvals\/[^/]+\/impact$/.test(path)) {
      if (typeof evidence === 'function') return evidence();
      const content = evidence && { ecoId: 'eco-1', partial: false, items: impact(evidence) };
      return jsonResponse({
        scopeVersion: 7,
        item: { approvalId: 'app-1', ecoId: 'eco-1', submittedAt: '2026-12-25T01:00:00Z', impact: content, rootPartNames: content && {} },
      });
    }
    if (path === `${BASE}/ecos`) return jsonResponse({ scopeVersion: 5, items: [ecoOf('eco-1'), ecoOf('eco-2')] });
    if (/\/ecos\/eco-\d\/impact$/.test(path)) return jsonResponse({ scopeVersion: 5, item: { ecoId: 'eco-1', partial: false, items: impact(items) } });
    if (/\/ecos\/eco-\d$/.test(path)) return ecoReply?.() ?? jsonResponse({ scopeVersion: 5, item: ecoOf(path.split('/').pop()!) });
    if (/\/boms\/[^/]+$/.test(path)) return bom(req);
    if (tree && /\/boms\/[^/]+\/tree$/.test(path)) return tree(req);
    if (path === `${BASE}/parts/part-root`) {
      return jsonResponse({ scopeVersion: 5, item: makePart({ id: 'part-root', number: 'P-ROOT', revision: makeRevision({ revisionId: 'rev-root-a1' }) }) });
    }
    return req.method === 'GET' ? jsonResponse({ scopeVersion: 5, items: [] }) : undefined;
  });
  const paths = (pattern: RegExp) => requests.filter((req) => pattern.test(req.pathname)).map((req) => req.path);
  return { requests, boms: () => paths(/\/boms\/[^/]+$/), ecos: () => paths(/\/ecos\/eco-\d$/) };
}

const Switcher = () => {
  const { switchUser } = useSession();
  return (
    <>
      <button onClick={() => switchUser('director')}>switch user</button>
      <Link to="/pdm/eco?scope=scope-2&eco=eco-1">other scope</Link>
    </>
  );
};
const open = (entry: string, login: string) =>
  renderWithProviders(
    <>
      <Switcher />
      <AppRoutes />
    </>,
    { entries: [entry], login },
  );
const openEco = (login = 'pm') => open('/pdm/eco?scope=scope-1&eco=eco-1', login);
const openInbox = () => open('/approvals?box=mine&id=app-1', 'qa');
const inbox = () => screen.findByTestId('approval-mbom-warnings');

/** 응답을 원하는 때에 보낸다. */
function deferred() {
  let resolve!: (res: Response) => void;
  const promise = new Promise<Response>((done) => (resolve = done));
  return { promise, resolve };
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe('ECO 화면의 MBOM 경고', () => {
  it.each([
    { name: '초안', status: 'DRAFT' as const },
    { name: '결재 중', status: 'IN_REVIEW' as const },
  ])('$name: 대상에 적힌 개정으로 조회해 개수와 그 개정의 링크를 보여 준다', async ({ status }) => {
    const server = serve({ items: [part, ebom('e1'), mbom('m1')], eco: { status } });
    openEco();

    const line = await screen.findByTestId('eco-mbom-warnings-m1');
    await waitFor(() => expect(line).toHaveTextContent(WARNED_TEXT));
    expect(within(line).getByRole('link', { name: 'MBOM B.1 열기 (P-m1)' })).toHaveAttribute(
      'href',
      '/pdm/bom?scope=scope-1&bom=m1&bomRev=m1-r2',
    );
    expect(server.boms()).toEqual([`${BASE}/boms/m1?revisionId=m1-r2`]);
    expect(screen.queryByTestId('eco-mbom-warnings-e1')).not.toBeInTheDocument();
  });

  it('경고 없음, 불러오는 중, 불러오지 못함, 볼 권한 없음이 다르게 보이고 상신을 막지 않는다', async () => {
    const held = deferred();
    let broken = true;
    serve({
      items: ['clean', 'slow', 'failed', 'denied', 'empty'].map(mbom),
      bom: (req) => {
        if (req.pathname.endsWith('/slow')) return held.promise;
        if (req.pathname.endsWith('/failed') && broken) return apiErrorResponse(500, 'INTERNAL_ERROR');
        if (req.pathname.endsWith('/denied')) return apiErrorResponse(403, 'FORBIDDEN');
        // 경고 필드가 빠진 응답은 0건이 아니다.
        return detail(req, req.pathname.endsWith('/empty') ? {} : CLEAN);
      },
    });
    openEco();

    const line = (id: string) => screen.getByTestId(`eco-mbom-warnings-${id}`);
    await screen.findByTestId('eco-mbom-warnings-clean');
    await waitFor(() => expect(line('clean')).toHaveTextContent('MBOM 경고 없음'));
    await waitFor(() => expect(line('denied')).toHaveTextContent('볼 권한 없음'));
    expect(line('slow')).toHaveTextContent('불러오는 중');
    for (const id of ['failed', 'empty']) {
      await waitFor(() => expect(line(id)).toHaveTextContent('MBOM 경고를 불러오지 못함'));
      expect(line(id)).toHaveTextContent('경고가 없다는 뜻이 아닙니다');
    }
    for (const id of ['slow', 'failed', 'denied', 'empty']) expect(line(id)).not.toHaveTextContent('경고 없음');
    expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled();

    broken = false;
    await userEvent.setup().click(within(line('failed')).getByRole('button', { name: '경고 다시 불러오기' }));
    await waitFor(() => expect(line('failed')).toHaveTextContent('MBOM 경고 없음'));
    held.resolve(jsonResponse({ scopeVersion: 5, item: makeBomDetail({ usage: 'MBOM', ...WARNED }) }));
    await waitFor(() => expect(line('slow')).toHaveTextContent(WARNED_TEXT));
  });

  it.each(['사용자', '범위'])('%s를 바꾼 뒤 늦게 온 응답은 보이지 않는다', async (kind) => {
    const held = deferred();
    serve({
      items: [mbom('m1')],
      bom: (req) => (req.demoUser === 'pm' && req.pathname.startsWith(BASE) ? held.promise : detail(req, CLEAN)),
    });
    openEco();

    await screen.findByTestId('eco-mbom-warnings-m1');
    const user = userEvent.setup();
    if (kind === '범위') await user.click(screen.getByRole('link', { name: 'other scope' }));
    else {
      // 사용자를 바꾸면 선택한 ECO가 풀리므로 다시 고른다.
      await user.click(screen.getByRole('button', { name: 'switch user' }));
      await user.click(await screen.findByTestId('pdm-eco-row-eco-1'));
    }
    await waitFor(() => expect(screen.getByTestId('eco-mbom-warnings-m1')).toHaveTextContent('MBOM 경고 없음'));
    held.resolve(jsonResponse({ scopeVersion: 5, item: makeBomDetail({ usage: 'MBOM', ...WARNED }) }));
    await settle();
    expect(screen.getByTestId('eco-mbom-warnings-m1')).toHaveTextContent('MBOM 경고 없음');
    expect(screen.queryByText(WARNED_TEXT)).not.toBeInTheDocument();
  });
});

describe('결재함의 MBOM 경고', () => {
  it('상신한 개정으로 조회해 한 줄로 보여 주고, 경고가 있어도 승인할 수 있다', async () => {
    const server = serve({ items: [part, mbom('m1')] });
    openInbox();

    const section = await inbox();
    await waitFor(() => expect(section).toHaveTextContent(WARNED_TEXT));
    expect(within(section).getByRole('link', { name: 'MBOM B.1 열기 (P-m1)' })).toHaveAttribute('href', '/pdm/bom?scope=scope-1&bom=m1&bomRev=m1-r2');
    expect(within(section).queryByRole('button')).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.getByTestId('approval-detail')).toHaveTextContent('승인됨'));
    expect(section).toHaveTextContent(WARNED_TEXT);
    // 승인한 뒤에도 다시 읽지 않고, 근거로 대상을 알 수 있으면 ECO를 읽지 않는다.
    expect(server.boms()).toEqual([`${BASE}/boms/m1?revisionId=m1-r2`]);
    expect(server.ecos()).toEqual([]);
  });

  it('여러 개면 합계만 보여 주고 키보드로 펼치며, 일부 실패를 경고 없음으로 세지 않는다', async () => {
    let broken = true;
    serve({
      items: ['m1', 'm2', 'm3', 'm4', 'm5'].map(mbom),
      bom: (req) => {
        if (req.pathname.endsWith('/m3') && broken) return apiErrorResponse(500, 'INTERNAL_ERROR');
        if (req.pathname.endsWith('/m4')) return apiErrorResponse(403, 'FORBIDDEN');
        return detail(req, req.pathname.endsWith('/m5') ? CLEAN : WARNED);
      },
    });
    openInbox();

    const section = await inbox();
    await waitFor(() => expect(section).toHaveTextContent('MBOM 5개 중 원본 없음 4행 · 수량 차이 2행 · 연결되지 않은 원본 6행'));
    expect(section).toHaveTextContent('MBOM 경고 2개');
    expect(section).toHaveTextContent('불러오지 못함 1개');
    expect(section).toHaveTextContent('볼 권한 없음 1개');
    expect(within(section).queryByRole('list')).not.toBeInTheDocument();

    const user = userEvent.setup();
    const toggle = within(section).getByRole('button', { name: 'MBOM별로 보기' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const rows = within(within(section).getByRole('list', { name: 'MBOM별 경고' })).getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent(WARNED_TEXT);
    expect(rows[2]).toHaveTextContent('경고가 없다는 뜻이 아닙니다');
    expect(rows[3]).toHaveTextContent('볼 권한 없음');
    expect(rows[4]).toHaveTextContent('MBOM 경고 없음');
    expect(within(rows[1]).getByRole('link')).toHaveAttribute('href', '/pdm/bom?scope=scope-1&bom=m2&bomRev=m2-r2');

    broken = false;
    await user.click(within(section).getByRole('button', { name: '경고 다시 불러오기' }));
    await waitFor(() => expect(section).toHaveTextContent('MBOM 경고 3개'));
    expect(section).not.toHaveTextContent('불러오지 못함');
  });

  it('여러 개가 모두 깨끗하면 경고 없음이고, 하나라도 못 읽었으면 그 수를 함께 적는다', async () => {
    let broken = true;
    serve({
      items: [mbom('m1'), mbom('m2')],
      bom: (req) => (broken && req.pathname.endsWith('/m2') ? apiErrorResponse(500, 'INTERNAL_ERROR') : detail(req, CLEAN)),
    });
    openInbox();

    const section = await inbox();
    await waitFor(() => expect(section).toHaveTextContent('MBOM 경고 없음 1개 불러오지 못함 1개 MBOM 2개'));
    broken = false;
    await userEvent.setup().click(within(section).getByRole('button', { name: '경고 다시 불러오기' }));
    await waitFor(() => expect(section).toHaveTextContent('MBOM 경고 없음 2개 MBOM 2개'));
    expect(section).not.toHaveTextContent('불러오지 못함');
  });

  it('모두 실패하면 경고 없음이라고 하지 않고 결재할 수 있다', async () => {
    serve({ items: [mbom('m1'), mbom('m2')], bom: () => apiErrorResponse(500, 'INTERNAL_ERROR') });
    openInbox();

    const section = await inbox();
    await waitFor(() => expect(section).toHaveTextContent('불러오지 못함 2개'));
    expect(section).not.toHaveTextContent('경고 없음');
    await userEvent.setup().click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.getByTestId('approval-detail')).toHaveTextContent('승인됨'));
  });

  it('조회는 정한 수까지만 한꺼번에 보내고, 다른 결재로 바꾸면 기다리던 조회를 보내지 않는다', async () => {
    const other = approval({ id: 'app-2', subjectTitle: '다른 결재', subjectRef: { module: 'PDM', entityType: 'ECR', entityId: 'x', revisionId: null } });
    const held: Array<ReturnType<typeof deferred>> = [];
    const server = serve({
      items: Array.from({ length: 10 }, (_, i) => mbom(`m${i}`)),
      approvals: [approval(), other],
      bom: () => {
        const next = deferred();
        held.push(next);
        return next.promise;
      },
    });
    openInbox();

    await waitFor(async () => expect(await inbox()).toHaveTextContent('MBOM 10개의 경고를 불러오는 중입니다'));
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
    await waitFor(() => expect(held).toHaveLength(MBOM_WARNING_CONCURRENCY));
    await settle();
    expect(held).toHaveLength(MBOM_WARNING_CONCURRENCY);
    held[0].resolve(jsonResponse({ scopeVersion: 5, item: makeBomDetail({ usage: 'MBOM', ...WARNED }) }));
    await waitFor(() => expect(held).toHaveLength(MBOM_WARNING_CONCURRENCY + 1));

    await userEvent.setup().click(screen.getByTestId('approval-item-app-2'));
    for (const { resolve } of held) resolve(jsonResponse({ scopeVersion: 5, item: makeBomDetail({ usage: 'MBOM', ...WARNED }) }));
    await settle();
    expect(server.boms()).toHaveLength(MBOM_WARNING_CONCURRENCY + 1);
    expect(screen.queryByTestId('approval-mbom-warnings')).not.toBeInTheDocument();
  });

  it.each(['결재', '사용자'])('%s를 바꾼 뒤 늦게 온 응답은 보이지 않는다', async (kind) => {
    const held = deferred();
    let calls = 0;
    serve({
      items: [mbom('m1')],
      approvals: [approval(), approval({ id: 'app-2', subjectTitle: '다른 결재' })],
      bom: (req) => {
        calls += 1;
        return calls === 1 ? held.promise : detail(req, CLEAN);
      },
    });
    openInbox();

    await waitFor(async () => expect(await inbox()).toHaveTextContent('불러오는 중'));
    await waitFor(() => expect(calls).toBe(1));
    const user = userEvent.setup();
    if (kind === '결재') await user.click(screen.getByTestId('approval-item-app-2'));
    else await user.click(screen.getByRole('button', { name: 'switch user' }));
    await waitFor(() => expect(screen.getByTestId('approval-mbom-warnings')).toHaveTextContent('MBOM 경고 없음'));
    held.resolve(jsonResponse({ scopeVersion: 5, item: makeBomDetail({ usage: 'MBOM', ...WARNED }) }));
    await settle();
    expect(screen.getByTestId('approval-mbom-warnings')).toHaveTextContent('MBOM 경고 없음');
    expect(screen.queryByText(WARNED_TEXT)).not.toBeInTheDocument();
  });

  it('반려하면 대상을 다시 고칠 수 있으므로 상신 당시 값처럼 보여 주지 않는다', async () => {
    serve({ items: [mbom('m1')] });
    openInbox();

    await waitFor(async () => expect(await inbox()).toHaveTextContent(WARNED_TEXT));
    const user = userEvent.setup();
    await user.type(screen.getByTestId('approval-comment-input'), '다시');
    await user.click(screen.getByTestId('reject-approval-btn'));
    await waitFor(async () => expect(await inbox()).toHaveTextContent('상신 당시의 경고를 확인할 수 없습니다'));
    expect(await inbox()).not.toHaveTextContent('원본 없음');
  });

  it.each([
    { name: '근거에 용도가 없으면', evidence: [bomTarget('m1', undefined)] },
    { name: '저장된 근거가 없으면', evidence: null },
    { name: '근거를 불러오지 못하면', evidence: () => apiErrorResponse(500, 'INTERNAL_ERROR') },
  ])('$name 추측하지 않고 ECO의 대상으로 확인한다', async ({ evidence }) => {
    const server = serve({ items: [mbom('m1')], evidence });
    openInbox();

    await waitFor(async () => expect(await inbox()).toHaveTextContent(WARNED_TEXT));
    expect(server.ecos()).toHaveLength(1);
    expect(server.boms()).toEqual([`${BASE}/boms/m1?revisionId=m1-r2`]);
    if (Array.isArray(evidence)) expect(screen.getByRole('listitem', { name: 'BOM P-m1 영향' })).toBeInTheDocument();
  });

  it.each([
    { status: 500, text: '경고가 없다는 뜻이 아닙니다' },
    { status: 403, text: '볼 권한 없음' },
  ])('대상을 끝내 확인하지 못하면($status) 그 사실이 보이고 결재할 수 있다', async ({ status, text }) => {
    const fail = () => apiErrorResponse(status, status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR');
    serve({ items: [mbom('m1')], evidence: fail, ecoReply: fail });
    openInbox();

    await waitFor(async () => expect(await inbox()).toHaveTextContent(text));
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
  });

  it('frozen ECO 결재에서 근거를 불러오는 중에는 MBOM 확인 중 안내를 표시하고 MBOM이 없으면 사라진다', async () => {
    const held = deferred();
    serve({ items: [part, ebom('e1')], evidence: () => held.promise });
    openInbox();

    expect(await inbox()).toHaveTextContent('MBOM이 있는지 확인하는 중입니다.');
    held.resolve(
      jsonResponse({
        scopeVersion: 7,
        item: {
          approvalId: 'app-1',
          ecoId: 'eco-1',
          submittedAt: '2026-12-25T01:00:00Z',
          impact: {
            ecoId: 'eco-1',
            partial: false,
            items: [part, ebom('e1')].map((target) => ({
              target,
              status: 'FIRST_RELEASE',
              usedIn: null,
              supersededBomRevisionIds: null,
              lineChanges: null,
            })),
          },
          rootPartNames: {},
        },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('approval-mbom-warnings')).not.toBeInTheDocument());
  });
});

describe('한 행을 둘로 나눈 MBOM', () => {
  const x = (lineKey: string, quantity: string) => makeLine({ lineKey, quantity });
  const y = (lineKey: string, quantity: string) => makeLine({ lineKey, quantity, childPartId: 'part-y', childPartRevisionId: 'rev-y' });
  // e1(9)을 m1(3)과 m2(4)로 나눠 모자라고, m3는 두 원본 행을 합쳐 넘치고, m4는 같다.
  const SPLIT: Partial<BomDetail> = {
    lines: [x('m1', '3'), x('m2', '4'), y('m3', '6'), x('m4', '1')],
    source: { ebomBomId: 'e', ebomRevisionId: 'e-r1', revisionLabel: 'A', iteration: 1 },
    lineMappings: [
      { lineKey: 'm1', sourceLineKey: 'e1' },
      { lineKey: 'm2', sourceLineKey: 'e1' },
      { lineKey: 'm3', sourceLineKey: 'e2' },
      { lineKey: 'm3', sourceLineKey: 'e3' },
      { lineKey: 'm4', sourceLineKey: 'e4' },
    ],
    unmappedLineKeys: [],
    unmappedSourceLineKeys: [],
    quantityComparisons: [
      { sourceLineKeys: ['e1'], lineKeys: ['m1', 'm2'], state: 'DIFFERENT', sourceTotal: '9', mbomTotal: '7' },
      { sourceLineKeys: ['e2', 'e3'], lineKeys: ['m3'], state: 'DIFFERENT', sourceTotal: '5', mbomTotal: '6' },
      { sourceLineKeys: ['e4'], lineKeys: ['m4'], state: 'EQUAL', sourceTotal: '1', mbomTotal: '1' },
    ],
  };
  const SOURCE = { usage: 'EBOM' as const, lines: [x('e1', '9'), y('e2', '2'), y('e3', '3'), x('e4', '1')] };

  it.each([
    { where: 'ECO 화면', openPage: () => openEco(), area: 'eco-mbom-warnings-m1' },
    { where: '결재함', openPage: openInbox, area: 'approval-mbom-warnings' },
    { where: 'MBOM 화면', openPage: () => open('/pdm/bom?scope=scope-1&bom=m1&bomRev=m1-r2', 'engineer'), area: 'pdm-mbom-map-summary' },
  ])('$where: 수량 차이를 같은 행 수로 센다', async ({ openPage, area }) => {
    serve({
      items: [mbom('m1')],
      bom: (req) => detail(req, req.pathname.endsWith('/boms/e') ? SOURCE : SPLIT),
      tree: (req) => treeOf(req, SPLIT),
    });
    openPage();

    await waitFor(() => expect(screen.getByTestId(area)).toHaveTextContent('원본 없음 0행 · 수량 차이 3행 · 연결되지 않은 원본 0행'));
  });
});

describe('MBOM이 없는 ECO', () => {
  const ITEMS = [part, ebom('e1')];

  it.each([
    { where: 'ECO 화면', openPage: openEco, status: 'DRAFT' as const },
    { where: 'ECO 화면(결재 중)', openPage: openEco, status: 'IN_REVIEW' as const },
    { where: '결재함', openPage: openInbox, status: 'IN_REVIEW' as const },
  ])('$where: 경고 영역도 BOM 상세 요청도 없다', async ({ where, openPage, status }) => {
    const server = serve({ items: ITEMS, eco: { status } });
    openPage();

    expect(await screen.findByRole('listitem', { name: 'EBOM P-e1 영향' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(/MBOM/)).not.toBeInTheDocument();
    expect(server.boms()).toEqual([]);
    // 결재함은 근거만 읽고 ECO를 더 읽지 않는다.
    expect(server.ecos()).toHaveLength(where === '결재함' ? 0 : 1);
    expect(server.requests.filter((req) => req.pathname.endsWith('/impact'))).toHaveLength(1);
  });
});

describe('용도 구분', () => {
  it('ECN 표와 영향에서 EBOM과 MBOM을 구분하고, 용도가 없으면 BOM으로 둔다', async () => {
    const items = [ebom('e1'), mbom('m1'), bomTarget('old', undefined)];
    const ecn = { id: 'ecn-1', number: 'ECN-1', ecoId: 'eco-1', ecoNumber: 'ECO-1', title: '변경', issuedBy: 'u-qa', issuedAt: '2026-12-25T02:00:00Z', items };
    const lines = [{ lineKey: 'k', kinds: ['ADDED' as const], before: null, after: makeLine({ childBomId: 'c', childBomRevisionId: 'c1', childBomUsage: 'MBOM' }) }];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
      if (req.pathname === `${BASE}/ecns/ecn-1`) return jsonResponse({ scopeVersion: 5, item: ecn });
      if (req.pathname === `${BASE}/ecos/eco-1`) return jsonResponse({ scopeVersion: 5, item: { items, lastApprovalId: 'app-1' } });
      if (req.pathname.endsWith('/approvals/app-1/impact')) {
        const impact = items.map((target) => ({ target, status: 'CALCULATED', usedIn: null, supersededBomRevisionIds: null, lineChanges: target.usage === 'MBOM' ? lines : [] }));
        return jsonResponse({ scopeVersion: 5, item: { approvalId: 'app-1', ecoId: 'eco-1', submittedAt: ecn.issuedAt, impact: { ecoId: 'eco-1', partial: false, items: impact }, rootPartNames: {} } });
      }
      return jsonResponse({ scopeVersion: 5, items: [] });
    });
    open('/pdm/ecn?scope=scope-1&ecn=ecn-1', 'qa');

    const rows = within(await screen.findByTestId('pdm-ecn-items')).getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getAllByRole('cell')[0].textContent)).toEqual(['EBOM', 'MBOM', 'BOM']);
    for (const name of ['EBOM P-e1 영향', 'MBOM P-m1 영향', 'BOM P-old 영향']) {
      expect(await screen.findByRole('listitem', { name })).toBeInTheDocument();
    }
    await userEvent.setup().click(screen.getByRole('button', { name: /MBOM P-m1/ }));
    expect(screen.getByRole('link', { name: /^하위 MBOM/ })).toBeInTheDocument();
  });
});
