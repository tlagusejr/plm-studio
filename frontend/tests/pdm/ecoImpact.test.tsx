import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link } from 'react-router-dom';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import type { BomLineView, Eco, EcoImpact, EcoImpactItem, EcoItem, WhereUsedStep } from '../../src/api/types';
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

  it('shows the child BOM revision on each side and only the link when old evidence has none', async () => {
    const pinned = (revisionId: string, revision: Partial<BomLineView> = {}) =>
      makeLine({ childBomId: 'bom-sub', childBomRevisionId: revisionId, ...revision });
    serve(() =>
      impactResponse([
        impactItem({
          target: target({ entityType: 'BOM', entityId: 'bom-1', number: 'P-ROOT' }),
          usedIn: null,
          supersededBomRevisionIds: null,
          lineChanges: [
            {
              lineKey: 'k1',
              kinds: ['REVISION_CHANGED'],
              before: pinned('sub-a1', { childBomRevisionLabel: 'A', childBomIteration: 1 }),
              after: pinned('sub-b1', { childBomRevisionLabel: 'B', childBomIteration: 1 }),
            },
            { lineKey: 'k2', kinds: ['REMOVED'], before: pinned('sub-old'), after: null },
            { lineKey: 'k3', kinds: ['ADDED'], before: null, after: makeLine() },
          ],
        }),
      ]),
    );
    renderPage();

    const list = await within(await panel()).findByRole('list', { name: 'BOM 행 차이' });
    const links = within(list).getAllByRole('link', { name: /하위 BOM/ });
    expect(links.map((link) => link.textContent)).toEqual([
      '하위 BOM A.1 열기 (P-2001)',
      '하위 BOM B.1 열기 (P-2001)',
      '하위 BOM 열기 (P-2001)',
    ]);
    expect(links.map((link) => new URL(link.getAttribute('href')!, 'http://x').searchParams.get('bomRev'))).toEqual(['sub-a1', 'sub-b1', 'sub-old']);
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
