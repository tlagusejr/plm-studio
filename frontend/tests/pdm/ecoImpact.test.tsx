import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import type { Approval, Ecn, Eco, EcoImpact, EcoImpactEvidence, EcoImpactItem, EcoItem, WhereUsedStep } from '../../src/api/types';
import { useSession } from '../../src/context/SessionContext';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeLine,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const SCOPE = makeScope({ id: 'scope-1' });

function target(overrides: Partial<EcoItem> = {}): EcoItem {
  return {
    entityType: 'PART',
    entityId: 'part-1',
    number: 'P-1001',
    name: '플레이트',
    from: { revisionId: 'rev-a', revisionLabel: 'A', iteration: 1, state: 'RELEASED' },
    to: { revisionId: 'rev-b', revisionLabel: 'B', iteration: 1, state: 'IN_WORK' },
    ...overrides,
  };
}

function impactItem(overrides: Partial<EcoImpactItem> = {}): EcoImpactItem {
  return { target: target(), status: 'CALCULATED', usedIn: [], supersededBomRevisionIds: [], lineChanges: null, ...overrides };
}

function step(overrides: Partial<WhereUsedStep> = {}): WhereUsedStep {
  return {
    bomId: 'bom-b',
    bomRevisionId: 'bomrev-b2',
    usage: 'EBOM',
    revisionLabel: 'A',
    iteration: 2,
    state: 'RELEASED',
    rootPartId: 'part-b',
    rootPartNumber: 'P-B',
    rootPartRevisionId: 'rev-part-b',
    lineKey: 'k1',
    quantity: '2',
    ...overrides,
  };
}

function eco(overrides: Partial<Eco> = {}): Eco {
  return {
    id: 'eco-1',
    number: 'ECO-1',
    title: '플레이트 변경',
    reason: null,
    ownerId: 'u-pm',
    status: 'DRAFT',
    items: [target()],
    lastApprovalId: null,
    ecnId: null,
    ...overrides,
  };
}

const impactResponse = (items: EcoImpactItem[], partial = false) =>
  jsonResponse({ scopeVersion: 5, item: { ecoId: 'eco-1', partial, items } satisfies EcoImpact });

interface Server {
  version: number;
  impactCalls: number;
}

function serve(impact: (req: MockRequest) => Response | Promise<Response>, extra?: (req: MockRequest, server: Server) => Response | undefined) {
  const server: Server = { version: 5, impactCalls: 0 };
  installMockFetch((req) => {
    const handled = extra?.(req, server);
    if (handled) return handled;
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
    if (req.pathname === `${BASE}/ecos`) return jsonResponse({ scopeVersion: server.version, items: [eco()] });
    if (req.pathname === `${BASE}/ecos/eco-1` && req.method === 'GET') return jsonResponse({ scopeVersion: server.version, item: eco() });
    if (req.pathname === `${BASE}/ecos/eco-1/impact`) {
      server.impactCalls += 1;
      return impact(req);
    }
    if (req.pathname.startsWith(`${BASE}/`)) return jsonResponse({ scopeVersion: server.version, items: [] });
    return undefined;
  });
  return server;
}

function renderPage(extra?: React.ReactNode) {
  renderWithProviders(
    <>
      {extra}
      <PdmEcoPage />
    </>,
    { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'pm' },
  );
}

const panel = () => screen.findByRole('region', { name: '변경 영향' });

describe('ECO 변경 영향', () => {
  it('shows loading and then a distinct text for no impact, first release, not applicable and partial', async () => {
    let release!: (res: Response) => void;
    serve(() => new Promise<Response>((resolve) => (release = resolve)));
    renderPage();

    const region = await panel();
    expect(within(region).getByText('변경 영향을 계산하는 중입니다...')).toBeInTheDocument();
    expect(within(region).queryByText('영향 없음')).not.toBeInTheDocument();
    await waitFor(() => expect(release).toBeDefined());
    release(
      impactResponse(
        [
          impactItem(),
          impactItem({ target: target({ entityId: 'p2', number: 'P-2', from: null }), status: 'FIRST_RELEASE', usedIn: null, supersededBomRevisionIds: null }),
          impactItem({ target: target({ entityType: 'DOCUMENT', entityId: 'd1', number: 'D-1' }), status: 'NOT_APPLICABLE', usedIn: null, supersededBomRevisionIds: null }),
          impactItem({ target: target({ entityId: 'p3', number: 'P-3' }), status: 'PARTIAL' }),
        ],
        true,
      ),
    );

    const card = (name: string) => within(region).findByRole('listitem', { name });
    const none = await card('품목 P-1001 영향');
    expect(none).toHaveTextContent('영향 없음');
    expect(none).toHaveTextContent('상위 조립품이 없습니다');
    expect(await card('품목 P-2 영향')).toHaveTextContent('첫 발행');
    expect(await card('문서 D-1 영향')).toHaveTextContent('계산 대상 아님');
    const partial = await card('품목 P-3 영향');
    expect(partial).toHaveTextContent('일부만 계산됨');
    expect(partial).not.toHaveTextContent('영향 없음');
    expect(region).toHaveTextContent('여기에 없는 상위 조립품도 영향을 받을 수 있습니다');
  });

  it('shows an error that is not mistaken for no impact and retries with the keyboard', async () => {
    let fail = true;
    serve(() => (fail ? apiErrorResponse(500, 'INTERNAL', '계산 실패') : impactResponse([impactItem()])));
    renderPage();

    const region = await panel();
    expect(await within(region).findByText(/영향이 없다는 뜻이 아닙니다/)).toBeInTheDocument();
    expect(region).toHaveTextContent('계산 실패');
    expect(within(region).queryByText('영향 없음')).not.toBeInTheDocument();

    fail = false;
    const retry = within(region).getByRole('button', { name: '영향 다시 계산' });
    retry.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(await within(region).findByText('영향 없음')).toBeInTheDocument();
  });

  it('marks superseded steps, puts the latest revision first and links to the exact revisions', async () => {
    const latest = step();
    const older = step({ bomRevisionId: 'bomrev-b1', iteration: 1 });
    const top = step({ bomId: 'bom-d', bomRevisionId: 'bomrev-d1', rootPartId: 'part-d', rootPartNumber: 'P-D', iteration: 1 });
    serve(() =>
      impactResponse([
        impactItem({ usedIn: [{ steps: [older, top] }, { steps: [latest] }], supersededBomRevisionIds: ['bomrev-b1'] }),
      ]),
    );
    renderPage();

    const list = await within(await panel()).findByRole('list', { name: '상위 경로' });
    const paths = within(list).getAllByText(/^경로 \d+$/).map((label) => label.parentElement!);
    expect(paths[0]).not.toHaveTextContent('이전 개정을 통해 사용 중');
    expect(within(paths[0]).getByRole('link', { name: 'BOM A.2 (P-B)' })).toHaveAttribute(
      'href',
      '/pdm/bom?scope=scope-1&bom=bom-b&bomRev=bomrev-b2',
    );
    expect(within(paths[1]).getAllByText('이전 개정을 통해 사용 중')).toHaveLength(1);
    expect(within(paths[1]).getByRole('link', { name: 'BOM A.1 (P-B)' })).toHaveAttribute(
      'href',
      '/pdm/bom?scope=scope-1&bom=bom-b&bomRev=bomrev-b1',
    );
    expect(within(paths[1]).getByRole('link', { name: '품목 P-D' })).toHaveAttribute(
      'href',
      '/pdm/parts?scope=scope-1&part=part-d&revision=rev-part-b',
    );
    expect(screen.getByRole('link', { name: '변경 전 A.1' })).toHaveAttribute(
      'href',
      '/pdm/parts?scope=scope-1&part=part-1&revision=rev-a',
    );
  });

  it('shows BOM line differences with links to the child revisions', async () => {
    serve(() =>
      impactResponse([
        impactItem({
          target: target({ entityType: 'BOM', entityId: 'bom-1', number: 'P-ROOT' }),
          usedIn: null,
          supersededBomRevisionIds: null,
          lineChanges: [
            { lineKey: 'k1', kinds: ['QUANTITY_CHANGED'], before: makeLine(), after: makeLine({ quantity: '3' }) },
          ],
        }),
      ]),
    );
    renderPage();

    const list = await within(await panel()).findByRole('list', { name: 'BOM 행 차이' });
    expect(list).toHaveTextContent('수량 변경');
    expect(list).toHaveTextContent('수량 3 EA');
    expect(within(list).getAllByRole('link', { name: /P-2001 볼트/ })[0]).toHaveAttribute(
      'href',
      '/pdm/parts?scope=scope-1&part=part-child&revision=rev-child-a1',
    );
  });

  it('renders hundreds of paths in steps and moves focus to the newly shown path', async () => {
    const paths = Array.from({ length: 300 }, (_, i) => ({ steps: [step({ bomId: `bom-${i}`, rootPartNumber: `P-${i}` })] }));
    serve(() => impactResponse([impactItem({ usedIn: paths })]));
    renderPage();

    const region = await panel();
    await within(region).findByText('상위 경로 300건');
    expect(within(region).getAllByText(/^경로 \d+$/)).toHaveLength(20);
    await userEvent.setup().click(within(region).getByRole('button', { name: '더 보기 (20 / 300)' }));
    expect(within(region).getAllByText(/^경로 \d+$/)).toHaveLength(70);
    expect(document.activeElement).toHaveTextContent('경로 21');
  });

  it('warns about unsaved changes and recalculates after saving', async () => {
    let saved = false;
    const server = serve(
      () => impactResponse([impactItem({ status: saved ? 'PARTIAL' : 'CALCULATED' })]),
      (req, state) => {
        if (req.pathname !== `${BASE}/ecos/eco-1` || req.method !== 'PUT') return undefined;
        saved = true;
        state.version += 1;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: eco({ title: req.body.title }) });
      },
    );
    renderPage();

    const region = await panel();
    await within(region).findByText('영향 없음');
    const user = userEvent.setup();
    await user.type(await screen.findByTestId('pdm-eco-edit-title'), ' 2');
    expect(region).toHaveTextContent('마지막으로 저장한 내용 기준');
    expect(server.impactCalls).toBe(1);

    await user.click(screen.getByTestId('pdm-eco-save-btn'));
    expect(await within(region).findByText('일부만 계산됨')).toBeInTheDocument();
    expect(server.impactCalls).toBe(2);
  });

  it('recalculates after a save conflict reloads the ECO', async () => {
    const server = serve(
      () => impactResponse([impactItem()]),
      (req, state) => {
        if (req.method !== 'PUT') return undefined;
        state.version += 1;
        return apiErrorResponse(409, 'STALE_VERSION');
      },
    );
    renderPage();

    await within(await panel()).findByText('영향 없음');
    const user = userEvent.setup();
    await user.type(await screen.findByTestId('pdm-eco-edit-title'), ' 2');
    await user.click(screen.getByTestId('pdm-eco-save-btn'));
    await waitFor(() => expect(server.impactCalls).toBe(2));
  });

  it('drops a late response after the user changes', async () => {
    let releaseFirst!: (res: Response) => void;
    serve((req) =>
      req.demoUser === 'pm'
        ? new Promise<Response>((resolve) => (releaseFirst = resolve))
        : impactResponse([impactItem({ target: target({ number: 'NEW-USER' }) })]),
    );
    const Switcher = () => {
      const { switchUser } = useSession();
      return <button onClick={() => switchUser('engineer')}>switch</button>;
    };
    renderPage(<Switcher />);

    await waitFor(() => expect(releaseFirst).toBeDefined());
    await userEvent.setup().click(screen.getByRole('button', { name: 'switch' }));
    releaseFirst(impactResponse([impactItem({ target: target({ number: 'OLD-USER' }) })]));
    // 사용자를 바꾸면 선택한 ECO가 풀린다. 다시 골라 새 사용자의 결과만 나오는지 본다.
    await userEvent.setup().click(await screen.findByTestId('pdm-eco-row-eco-1'));
    expect(await within(await panel()).findByRole('listitem', { name: '품목 NEW-USER 영향' })).toBeInTheDocument();
    expect(screen.queryByText('OLD-USER')).not.toBeInTheDocument();
  });

  it('drops a late response after the scope changes', async () => {
    let releaseFirst!: (res: Response) => void;
    const other = makeScope({ id: 'scope-2', code: 'PDM-002', name: '다른 범위' });
    serve(
      () => new Promise<Response>((resolve) => (releaseFirst = resolve)),
      (req) => {
        if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE, other] });
        const base = '/api/v1/pdm/scopes/scope-2';
        if (req.pathname === `${base}/ecos/eco-1`) return jsonResponse({ scopeVersion: 5, item: eco() });
        if (req.pathname === `${base}/ecos/eco-1/impact`) {
          return impactResponse([impactItem({ target: target({ number: 'NEW-SCOPE' }) })]);
        }
        if (req.pathname.startsWith(`${base}/`)) return jsonResponse({ scopeVersion: 5, items: [] });
        return undefined;
      },
    );
    renderPage(<Link to="/pdm/eco?scope=scope-2&eco=eco-1">other scope</Link>);

    await waitFor(() => expect(releaseFirst).toBeDefined());
    await userEvent.setup().click(screen.getByRole('link', { name: 'other scope' }));
    releaseFirst(impactResponse([impactItem({ target: target({ number: 'OLD-SCOPE' }) })]));
    expect(await within(await panel()).findByRole('listitem', { name: '품목 NEW-SCOPE 영향' })).toBeInTheDocument();
    expect(screen.queryByText('OLD-SCOPE')).not.toBeInTheDocument();
  });
});

describe('상신 당시 영향 근거', () => {
  const EVIDENCE = `${BASE}/ecos/eco-1/approvals/app-1/impact`;

  function approval(overrides: Partial<Approval> = {}): Approval {
    return {
      id: 'app-1',
      projectId: 'scope-1',
      projectVersion: 7,
      subjectRef: { module: 'PDM', entityType: 'ECO', entityId: 'eco-1', revisionId: null },
      subjectTitle: '플레이트 변경',
      requesterId: 'u-engineer',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-25T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
      ...overrides,
    };
  }

  const ECN: Ecn = {
    id: 'ecn-1',
    number: 'ECN-ECO-1',
    ecoId: 'eco-1',
    ecoNumber: 'ECO-1',
    title: '플레이트 변경',
    issuedBy: 'u-qa',
    issuedAt: '2026-12-25T02:00:00Z',
    items: [target()],
  };

  function evidenceResponse(items: EcoImpactItem[] | null, partial = false): Response {
    const item: EcoImpactEvidence = {
      approvalId: 'app-1',
      ecoId: 'eco-1',
      submittedAt: '2026-12-25T01:00:00Z',
      impact: items && { ecoId: 'eco-1', partial, items },
      rootPartNames: items && { 'rev-part-b': '상위 조립품' },
    };
    return jsonResponse({ scopeVersion: 7, item });
  }

  /** 결재함과 ECN이 함께 쓰는 서버. 지금 계산한 영향은 부르지 않아야 하므로 부르면 다른 값을 준다. */
  function serveEvidence(evidence: () => Response | Promise<Response>, current: Approval = approval()) {
    const paths: string[] = [];
    let state = current;
    installMockFetch((req) => {
      paths.push(`${req.method} ${req.pathname}`);
      if (req.pathname === EVIDENCE) return evidence();
      if (req.pathname === '/api/v1/approvals') return jsonResponse({ items: state.status === 'PENDING' ? [state] : [] });
      if (req.pathname === '/api/v1/approvals/app-1') return jsonResponse(state);
      if (req.pathname === '/api/v1/approvals/app-1/approve') {
        state = { ...state, status: 'APPROVED', projectVersion: 8 };
        return jsonResponse({ projectId: 'scope-1', projectVersion: 8, result: state });
      }
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${BASE}/ecns`) return jsonResponse({ scopeVersion: 8, items: [ECN] });
      if (req.pathname === `${BASE}/ecns/ecn-1`) return jsonResponse({ scopeVersion: 8, item: ECN });
      if (req.pathname === `${BASE}/ecos/eco-1`) {
        return jsonResponse({ scopeVersion: 8, item: eco({ status: 'RELEASED', lastApprovalId: 'app-1', ecnId: 'ecn-1' }) });
      }
      if (req.pathname === `${BASE}/ecos/eco-1/impact`) return impactResponse([impactItem({ target: target({ number: 'LIVE' }) })]);
      return req.method === 'GET' ? jsonResponse({ scopeVersion: 8, items: [] }) : undefined;
    });
    return paths;
  }

  const openInbox = () => renderWithProviders(<AppRoutes />, { entries: ['/approvals?box=mine&id=app-1'], login: 'qa' });
  const openEcn = () => renderWithProviders(<AppRoutes />, { entries: ['/pdm/ecn?scope=scope-1&ecn=ecn-1'], login: 'qa' });
  const evidenceRegion = () => screen.findByRole('region', { name: '상신 당시 영향' });

  it.each([
    { where: '결재함', open: openInbox },
    { where: 'ECN', open: openEcn },
  ])('$where에 저장된 값만 보여 주고 다시 계산하지 않는다', async ({ open }) => {
    const paths = serveEvidence(() => evidenceResponse([impactItem({ usedIn: [{ steps: [step()] }], supersededBomRevisionIds: ['bomrev-b2'] })]));
    open();

    const region = await evidenceRegion();
    const card = await within(region).findByRole('listitem', { name: '품목 P-1001 영향' });
    expect(card).toHaveTextContent('영향 있음');
    expect(card).toHaveTextContent('품목 P-B');
    expect(card).toHaveTextContent('상위 조립품');
    expect(card).toHaveTextContent('이전 개정을 통해 사용 중');
    expect(region).toHaveTextContent('상신 시각');
    expect(within(region).queryByRole('button', { name: '영향 다시 계산' })).not.toBeInTheDocument();
    expect(paths).toContain(`GET ${EVIDENCE}`);
    expect(paths).not.toContain(`GET ${BASE}/ecos/eco-1/impact`);
  });

  it('일부만 계산된 근거는 승인 버튼 옆에서도 알리고 결재한 뒤에도 근거가 남는다', async () => {
    const paths = serveEvidence(() => evidenceResponse([impactItem({ status: 'PARTIAL' })], true));
    openInbox();

    const notice = await screen.findByTestId('approval-impact-partial');
    expect(notice).toHaveTextContent('일부만 계산됨');
    const approve = screen.getByTestId('approve-approval-btn');
    expect(notice.nextElementSibling).toContainElement(approve);
    expect(approve).toHaveAccessibleDescription(/일부만 계산됨/);
    expect(screen.getByTestId('reject-approval-btn')).toHaveAccessibleDescription(/일부만 계산됨/);

    await userEvent.setup().click(approve);
    await waitFor(() => expect(screen.queryByTestId('approve-approval-btn')).not.toBeInTheDocument());
    expect(within(await evidenceRegion()).getByRole('listitem', { name: '품목 P-1001 영향' })).toBeInTheDocument();
    expect(paths.filter((path) => path === `GET ${EVIDENCE}`)).toHaveLength(1);
  });

  it('근거가 없는 결재는 영향 없음이 아니라 근거 없음으로 보이고 결재할 수 있다', async () => {
    serveEvidence(() => evidenceResponse(null));
    openInbox();

    const region = await evidenceRegion();
    expect(await within(region).findByText(/^근거 없음/)).toBeInTheDocument();
    expect(region).not.toHaveTextContent('영향 없음');
    expect(screen.queryByTestId('approval-impact-partial')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.getByTestId('approval-detail')).toHaveTextContent('승인됨'));
  });

  it('근거를 기다리거나 불러오지 못해도 결재할 수 있고 실패를 알린다', async () => {
    let release!: (res: Response) => void;
    serveEvidence(() => new Promise<Response>((resolve) => (release = resolve)));
    openInbox();

    expect(within(await evidenceRegion()).getByText('상신 당시 영향을 불러오는 중입니다...')).toBeInTheDocument();
    expect(screen.getByTestId('approve-approval-btn')).toBeEnabled();
    await waitFor(() => expect(release).toBeDefined());
    release(apiErrorResponse(500, 'INTERNAL', '조회 실패'));

    expect(await screen.findByTestId('approval-impact-failed')).toHaveTextContent('결재는 그대로 할 수 있습니다');
    expect(await evidenceRegion()).toHaveTextContent('영향이 없다는 뜻이 아닙니다');
    await userEvent.setup().click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.getByTestId('approval-detail')).toHaveTextContent('승인됨'));
  });

  it.each([
    { where: '결재함', open: openInbox },
    { where: 'ECN', open: openEcn },
  ])('$where에서 불러오지 못한 근거를 다시 불러올 수 있다', async ({ open }) => {
    let fail = true;
    serveEvidence(() => (fail ? apiErrorResponse(500, 'INTERNAL', '조회 실패') : evidenceResponse([impactItem()])));
    open();

    const region = await evidenceRegion();
    const retry = await within(region).findByRole('button', { name: '근거 다시 불러오기' });
    fail = false;
    await userEvent.setup().click(retry);

    expect(await within(region).findByRole('listitem', { name: '품목 P-1001 영향' })).toBeInTheDocument();
    expect(region).not.toHaveTextContent('조회 실패');
    expect(within(region).queryByRole('button', { name: '근거 다시 불러오기' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-impact-failed')).not.toBeInTheDocument();
  });

  it('다른 결재를 고른 뒤 늦게 온 이전 결재의 근거는 보이지 않는다', async () => {
    let release!: (res: Response) => void;
    const other = approval({ id: 'app-2', subjectTitle: '다른 변경', subjectRef: { module: 'PDM', entityType: 'ECO', entityId: 'eco-2', revisionId: null } });
    installMockFetch((req) => {
      if (req.pathname === EVIDENCE) return new Promise<Response>((resolve) => (release = resolve));
      if (req.pathname === `${BASE}/ecos/eco-2/approvals/app-2/impact`) return evidenceResponse([impactItem({ target: target({ number: 'NEW' }) })]);
      if (req.pathname === '/api/v1/approvals') return jsonResponse({ items: [approval(), other] });
      if (req.pathname === '/api/v1/approvals/app-1') return jsonResponse(approval());
      if (req.pathname === '/api/v1/approvals/app-2') return jsonResponse(other);
      return req.method === 'GET' ? jsonResponse({ items: [] }) : undefined;
    });
    openInbox();

    await waitFor(() => expect(release).toBeDefined());
    await userEvent.setup().click(screen.getByTestId('approval-item-app-2'));
    expect(await screen.findByRole('listitem', { name: '품목 NEW 영향' })).toBeInTheDocument();
    release(evidenceResponse([impactItem({ target: target({ number: 'OLD' }), status: 'PARTIAL' })], true));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.queryByRole('listitem', { name: '품목 OLD 영향' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-impact-partial')).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: '품목 NEW 영향' })).toBeInTheDocument();
  });

  it.each([
    { module: 'PMS', entityType: 'GATE' },
    { module: 'PMS', entityType: 'DELIVERABLE' },
    { module: 'PDM', entityType: 'ECR' },
  ] as const)('$module $entityType 결재에는 근거 영역이 없고 요청도 하지 않는다', async ({ module, entityType }) => {
    const paths = serveEvidence(
      () => evidenceResponse(null),
      approval({ subjectRef: { module, entityType, entityId: 'x-1', revisionId: null } }),
    );
    openInbox();

    expect(await screen.findByTestId('approve-approval-btn')).toBeEnabled();
    expect(screen.queryByTestId('eco-impact-evidence')).not.toBeInTheDocument();
    expect(paths.filter((path) => path.endsWith('/impact'))).toEqual([]);
  });
});
