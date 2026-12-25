import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BomDetail, BomLineView, BomSummary, MbomPut, MbomSourceView } from '../../src/api/types';
import { useSession } from '../../src/context/SessionContext';
import { compareDraftQuantities, setMapping, splitDraftLine, sumDecimals, toDraftValue } from '../../src/features/pdm/bom/bomDraft';
import { MbomSourceDiffPanel } from '../../src/features/pdm/bom/MbomSourceDiffPanel';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeBomTree,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const SOURCE: MbomSourceView = { ebomBomId: 'ebom-1', ebomRevisionId: 'e-a1', revisionLabel: 'A.1', iteration: 1 };

const x = (lineKey: string, quantity: string) =>
  makeLine({ lineKey, quantity, childPartId: 'px', childPartNumber: 'P-X', childPartRevisionId: 'px-a1' });
const y = (lineKey: string, quantity: string) =>
  makeLine({ lineKey, quantity, sortNo: 20, childPartId: 'py', childPartNumber: 'P-Y', childPartRevisionId: 'py-a1' });

const summaryOf = (detail: BomDetail): BomSummary => ({ ...detail, source: detail.source ?? null });

/** MBOM 하나와 원본 EBOM을 가진 서버. 저장은 PUT …/mbom만 받는다. */
function setup(options: { mbom?: Partial<BomDetail>; role?: 'MANAGER' | 'VIEWER'; extra?: (req: MockRequest) => Response | undefined } = {}) {
  const ebom = makeBomDetail({
    id: 'ebom-1',
    revision: makeRevision({ revisionId: 'e-a1', state: 'RELEASED' }),
    lines: [x('e1', '9'), y('e2', '2'), y('e3', '3')],
  });
  const server = {
    version: 10,
    mbom: makeBomDetail({
      id: 'mbom-1',
      usage: 'MBOM',
      revision: makeRevision({ revisionId: 'm-a1' }),
      lines: [x('m1', '9'), y('m2', '2'), y('m3', '3')],
      source: SOURCE,
      lineMappings: [
        { lineKey: 'm1', sourceLineKey: 'e1' },
        { lineKey: 'm2', sourceLineKey: 'e2' },
        { lineKey: 'm3', sourceLineKey: 'e3' },
      ],
      ...options.mbom,
    }),
  };
  const writes: MockRequest[] = [];
  const requests: MockRequest[] = [];
  let gate: Promise<void> | null = null;
  const hold = () => {
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = () => {
        gate = null;
        resolve();
      };
    });
    return () => release();
  };
  const apply = (body: MbomPut) => {
    const known = new Map<string, BomLineView>(server.mbom.lines.map((line) => [line.lineKey, line]));
    const keyOf = (id: string) => `srv-${id}`;
    const lines = body.lines.map((line) => ({
      ...(line.lineKey ? known.get(line.lineKey)! : x('', '1')),
      lineKey: line.lineKey ?? keyOf(line.clientLineId!),
      quantity: line.quantity,
    }));
    server.version += 1;
    server.mbom = {
      ...server.mbom,
      lines,
      lineMappings: body.mappings.map((mapping) => ({
        lineKey: mapping.targetLineKey ?? keyOf(mapping.clientLineId!),
        sourceLineKey: mapping.sourceLineKey,
      })),
    };
    const createdLines = body.lines.flatMap((line) =>
      line.clientLineId ? [{ clientLineId: line.clientLineId, lineKey: keyOf(line.clientLineId) }] : [],
    );
    return { bom: server.mbom, createdLines: createdLines.reverse() };
  };
  installMockFetch(async (req) => {
    requests.push(req);
    if (req.method !== 'GET') writes.push(req);
    const extra = options.extra?.(req);
    if (extra) return extra;
    const ok = (item: unknown) => jsonResponse({ scopeVersion: server.version, item });
    const items = (list: unknown[]) => jsonResponse({ scopeVersion: server.version, items: list });
    const mbom = `${BASE}/boms/mbom-1`;
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: options.role ?? 'MANAGER' })] });
    if (req.pathname === `${BASE}/boms`) {
      const usage = req.params.get('usage') ?? 'EBOM';
      return items([ebom, server.mbom].filter((bom) => usage === 'ALL' || bom.usage === usage).map(summaryOf));
    }
    if (req.pathname === `${mbom}/mbom` && req.method === 'PUT') {
      const ifMatch = req.headers.get('If-Match');
      await gate;
      if (ifMatch !== `"${server.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경');
      const result = apply(req.body as MbomPut);
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result });
    }
    if (req.pathname === mbom) return ok(server.mbom);
    if (req.pathname === `${BASE}/boms/ebom-1`) return ok(ebom);
    if (req.pathname === `${mbom}/tree`) return ok(makeBomTree({ bomId: 'mbom-1', nodes: [] }));
    if (req.pathname === `${mbom}/revisions`) return items([server.mbom.revision]);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) return items([ebom.revision]);
    if (req.pathname === `${mbom}/source-diff`) {
      return ok({ bomId: 'mbom-1', mbomRevisionId: 'm-a1', source: SOURCE, target: SOURCE, status: 'NO_NEW_REVISION', entries: [] });
    }
    if (req.pathname === `${BASE}/parts`) return items([]);
    if (/\/parts\/[^/]+\/revisions$/.test(req.pathname)) return items([makeRevision()]);
    if (req.pathname.startsWith(`${BASE}/parts/`)) return ok(makePart({ id: 'part-root' }));
    return undefined;
  });
  return { server, writes, requests, hold };
}

const URL_MBOM = '/pdm/bom?scope=scope-1&bom=mbom-1';
const rowTexts = () => screen.getAllByTestId(/^pdm-mbom-map-row-/).map((row) => row.textContent);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MBOM 행 대응 편집', () => {
  it('나누기와 합치기를 PUT …/mbom 하나로 보내고, 저장 중 더한 대응은 서버 키로 이어진다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });

    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.clear(screen.getByTestId('pdm-mbom-map-quantity'));
    await user.type(screen.getByTestId('pdm-mbom-map-quantity'), '3');
    await user.click(screen.getByTestId('pdm-mbom-map-split'));
    const added = screen.getByTestId('pdm-mbom-map-quantity');
    expect(added).toHaveFocus();
    await user.keyboard('6');
    expect(added).toHaveValue('6');
    expect(screen.getByTestId('pdm-mbom-map-summary')).toHaveTextContent('수량 차이 0행');

    const release = mbom.hold();
    await user.click(screen.getByTestId('bom-save-btn'));
    // 응답 전에 새 행을 더 고친다.
    await user.click(screen.getByTestId('pdm-mbom-map-source-e2'));
    expect(mbom.writes).toHaveLength(1);
    expect(mbom.writes[0].pathname).toBe(`${BASE}/boms/mbom-1/mbom`);
    expect(mbom.writes[0].headers.get('If-Match')).toBe('"10"');
    const body = mbom.writes[0].body as MbomPut;
    expect(body.lines.map((line) => [line.lineKey, line.clientLineId, line.quantity])).toEqual([
      ['m1', undefined, '3'],
      [null, 'tmp-1', '6'],
      ['m2', undefined, '2'],
      ['m3', undefined, '3'],
    ]);
    expect(body.mappings).toContainEqual({ clientLineId: 'tmp-1', sourceLineKey: 'e1' });
    expect(body.mappings).toContainEqual({ targetLineKey: 'm1', sourceLineKey: 'e1' });
    expect(body.mappings).toHaveLength(4);

    release();
    await screen.findByTestId('pdm-mbom-map-row-srv-tmp-1');
    expect(screen.getByTestId('pdm-mbom-map-source-e2')).toBeChecked();
    expect(screen.getByTestId('pdm-mbom-map-source-e2')).toHaveFocus();
    await waitFor(() => expect(screen.getByTestId('bom-save-btn')).toBeEnabled());
    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(mbom.writes).toHaveLength(2));
    const second = mbom.writes[1].body as MbomPut;
    expect(second.lines.every((line) => line.lineKey && !line.clientLineId)).toBe(true);
    expect(second.mappings).toContainEqual({ targetLineKey: 'srv-tmp-1', sourceLineKey: 'e2' });
    await waitFor(() => expect(screen.queryByTestId('bom-dirty-badge')).not.toBeInTheDocument());
  });

  it('409가 나면 새 행과 대응이 모두 남고, 유지하면 새 버전으로 저장된다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.click(screen.getByTestId('pdm-mbom-map-split'));
    await user.click(screen.getByTestId('pdm-mbom-map-toggle-m2'));
    await user.click(screen.getByTestId('pdm-mbom-map-source-e3'));
    const before = rowTexts();
    mbom.server.version = 11;

    await user.click(screen.getByTestId('bom-save-btn'));

    await user.click(await screen.findByTestId('bom-conflict-rebase-btn'));
    expect(rowTexts()).toEqual(before);
    expect(screen.getByTestId('pdm-mbom-map-source-e3')).toBeChecked();
    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(mbom.writes).toHaveLength(2));
    expect(mbom.writes[1].headers.get('If-Match')).toBe('"11"');
    expect(mbom.writes[1].body).toEqual(mbom.writes[0].body);
  });

  it('행을 지우면 대응도 지워 원본 미연결로 보이고, 경고가 있어도 저장할 수 있다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m3'));
    await user.click(screen.getByTestId('pdm-mbom-map-remove'));

    expect(screen.getByTestId('pdm-mbom-map-toggle-m2')).toHaveFocus();
    expect(screen.getByTestId('pdm-mbom-unmapped-sources')).toHaveTextContent('#3 P-Y');
    await user.click(screen.getByTestId('pdm-mbom-map-toggle-m1'));
    await user.click(screen.getByTestId('pdm-mbom-map-source-e1'));
    expect(screen.getByTestId('pdm-mbom-map-row-m1')).toHaveTextContent('원본 없음');
    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(mbom.writes).toHaveLength(1));
    expect((mbom.writes[0].body as MbomPut).mappings).toEqual([{ targetLineKey: 'm2', sourceLineKey: 'e2' }]);
  });

  it('서버가 거절한 대응은 그 행의 오류로 보여 준다', async () => {
    setup({
      extra: (req) =>
        req.method === 'PUT'
          ? apiErrorResponse(400, 'INVALID_INPUT', '입력 오류', [
              { code: 'REFERENCE_NOT_FOUND', field: 'mappings[1].sourceLineKey', message: '원본 개정에 없는 라인 키입니다.' },
            ])
          : undefined,
    });
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.type(screen.getByTestId('pdm-mbom-map-quantity'), '0');
    await user.click(screen.getByTestId('bom-save-btn'));

    const summary = await screen.findByTestId('bom-field-errors-summary');
    expect(summary).toHaveTextContent('P-Y');
    expect(summary).toHaveTextContent('원본 개정에 없는 라인 키입니다.');
  });

  it.each([
    ['조회자', { role: 'VIEWER' as const }],
    ['소유자가 아닌 사용자', { mbom: { ownerId: 'u-qa' } }],
    ['발행된 MBOM', { mbom: { revision: makeRevision({ revisionId: 'm-a1', state: 'RELEASED' }) } }],
  ])('%s에게는 주소로 바로 열어도 편집 요소가 없다', async (_, options) => {
    setup(options);
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });

    const map = await screen.findByTestId('pdm-mbom-line-map');
    await screen.findByTestId('pdm-mbom-map-row-m1');
    expect(screen.getByTestId('pdm-bom-usage-badge')).toHaveTextContent('MBOM');
    expect(within(map).queryAllByRole('button')).toHaveLength(0);
    expect(within(map).queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-add-line-btn')).not.toBeInTheDocument();
  });

  it('사용자를 바꾼 뒤 늦게 온 저장 응답은 새 화면에 나타나지 않는다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    const Switch = () => {
      const { switchUser } = useSession();
      return <button onClick={() => void switchUser('engineer')}>사용자 전환</button>;
    };
    renderWithProviders(
      <>
        <Switch />
        <PdmBomPage />
      </>,
      { entries: [URL_MBOM] },
    );
    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.click(screen.getByTestId('pdm-mbom-map-split'));
    const release = mbom.hold();
    await user.click(screen.getByTestId('bom-save-btn'));
    await user.click(screen.getByText('사용자 전환'));
    await screen.findByText('BOM을 선택하세요.');
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(mbom.server.version).toBe(11);
    expect(screen.getByText('BOM을 선택하세요.')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-line-map')).not.toBeInTheDocument();
  });

  it('편집 중 개정이 발행돼 읽기 전용이 되면 미저장 초안 대신 서버 상세를 표시한다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });

    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.clear(screen.getByTestId('pdm-mbom-map-quantity'));
    await user.type(screen.getByTestId('pdm-mbom-map-quantity'), '77');
    await user.click(screen.getByTestId('pdm-mbom-map-split'));
    expect(screen.getByTestId('pdm-mbom-map-row-tmp-1')).toBeInTheDocument();

    mbom.server.version = 12;
    mbom.server.mbom = {
      ...mbom.server.mbom,
      revision: makeRevision({ revisionId: 'm-a1', state: 'RELEASED' }),
    };
    await user.click(screen.getByTestId('pdm-bom-reload-btn'));

    await waitFor(() => expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument());
    expect(screen.queryByTestId('pdm-mbom-map-row-tmp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-mbom-map-row-m1')).toHaveTextContent('9 EA');
    expect(screen.getByTestId('pdm-mbom-map-row-m1')).not.toHaveTextContent('77');
  });

  it('BOM 변경 버리기 확정 뒤 비활성 버튼으로 인해 초점이 body로 빠지지 않고 선택 행 상세 편집 입력으로 이동한다', async () => {
    setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });

    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.clear(screen.getByTestId('pdm-mbom-map-quantity'));
    await user.type(screen.getByTestId('pdm-mbom-map-quantity'), '77');
    const discardBtn = screen.getByTestId('bom-discard-btn');
    await user.click(discardBtn);
    await user.click(await screen.findByTestId('pdm-bom-discard-confirm'));

    await waitFor(() => expect(screen.queryByTestId('pdm-bom-discard-modal')).not.toBeInTheDocument());
    await waitFor(() => expect(discardBtn).toBeDisabled());
    expect(document.activeElement).not.toBe(document.body);
    const detailPane = screen.getByTestId('bom-detail-pane');
    expect(detailPane.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toBe('INPUT');
  });
});

describe('MBOM 만들기와 선택 목록', () => {
  it('발행된 EBOM 개정만 원본으로 골라 전용 경로로 만들고 MBOM 목록을 보여 준다', async () => {
    const created = makeBomDetail({ id: 'mbom-2', usage: 'MBOM', source: { ...SOURCE, ebomBomId: 'ebom-2' }, lineMappings: [] });
    const ebom2 = makeBomDetail({ id: 'ebom-2', rootPartId: 'part-2', rootPartNumber: 'P-2' });
    const mbom = setup({
      extra: (req) => {
        if (req.pathname === `${BASE}/boms/mbom`) return jsonResponse({ scopeId: 'scope-1', scopeVersion: 11, result: created }, 201);
        if (req.pathname === `${BASE}/boms` && req.params.get('usage') === 'ALL') {
          return jsonResponse({ scopeVersion: 10, items: [makeBomDetail({ id: 'ebom-1' }), makeBomDetail({ id: 'mbom-1', usage: 'MBOM' }), ebom2] });
        }
        if (req.pathname === `${BASE}/boms/ebom-2/revisions`) {
          return jsonResponse({
            scopeVersion: 10,
            items: [
              makeRevision({ revisionId: 'e2-b1', revisionLabel: 'B.1', state: 'IN_WORK' }),
              makeRevision({ revisionId: 'e2-a1', state: 'RELEASED' }),
            ],
          });
        }
        return undefined;
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1'] });
    await waitFor(() => expect(screen.getByTestId('pdm-open-create-bom-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-open-create-bom-btn'));
    await user.selectOptions(screen.getByTestId('pdm-bom-create-usage'), 'MBOM');
    const source = screen.getByTestId('pdm-mbom-create-source');
    expect(await within(source).findByRole('option', { name: /MBOM 있음/ })).toBeDisabled();
    await user.selectOptions(source, 'ebom-2');
    const revision = screen.getByTestId('pdm-mbom-create-revision');
    await waitFor(() => expect(revision).toHaveValue('e2-a1'));
    expect(within(revision).getAllByRole('option')).toHaveLength(1);
    await user.click(screen.getByTestId('pdm-bom-create-submit'));

    await waitFor(() => expect(screen.getByTestId('pdm-bom-usage-filter')).toHaveValue('MBOM'));
    expect(mbom.writes.map((req) => [req.method, req.pathname, req.body, req.headers.get('If-Match')])).toEqual([
      ['POST', `${BASE}/boms/mbom`, { sourceBomId: 'ebom-2', sourceRevisionId: 'e2-a1' }, '"10"'],
    ]);
  });

  it('MBOM의 하위로는 MBOM과 발행된 EBOM 개정만 고를 수 있다', async () => {
    const child = makePart({ id: 'pc', number: 'P-C', revision: makeRevision({ revisionId: 'pc-a1' }) });
    const childEbom = makeBomDetail({ id: 'c-ebom', rootPartId: 'pc', rootPartRevisionId: 'pc-a1', revision: makeRevision({ revisionId: 'c-b1', revisionLabel: 'B.1' }) });
    setup({
      extra: (req) => {
        if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: 10, items: [child] });
        if (req.pathname === `${BASE}/parts/pc/revisions`) return jsonResponse({ scopeVersion: 10, items: [child.revision] });
        if (req.pathname === `${BASE}/boms` && req.params.get('partId') === 'pc') {
          expect(req.params.get('usage')).toBe('ALL');
          return jsonResponse({ scopeVersion: 10, items: [childEbom, { ...childEbom, id: 'c-mbom', usage: 'MBOM' }] });
        }
        if (req.pathname === `${BASE}/boms/c-ebom/revisions`) {
          return jsonResponse({ scopeVersion: 10, items: [childEbom.revision, makeRevision({ revisionId: 'c-a1', state: 'RELEASED' })] });
        }
        if (req.pathname === `${BASE}/boms/c-ebom`) {
          return jsonResponse({ scopeVersion: 10, item: { ...childEbom, revision: makeRevision({ revisionId: 'c-a1', state: 'RELEASED' }) } });
        }
        return undefined;
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await screen.findByTestId('pdm-mbom-map-row-m1');
    await user.click(screen.getByTestId('bom-add-line-btn'));
    await screen.findByRole('option', { name: /P-C/ });
    await user.selectOptions(screen.getByTestId('pdm-bom-picker-part'), 'pc');
    const boms = screen.getByTestId('pdm-bom-picker-child-bom');
    await within(boms).findByRole('option', { name: /^MBOM · / });
    await user.selectOptions(boms, 'c-ebom');
    const revisions = screen.getByTestId('pdm-bom-picker-child-bom-revision');
    await waitFor(() => expect(revisions).toHaveValue('c-a1'));
    expect(within(revisions).queryByRole('option', { name: /B\.1/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-bom-picker-submit')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-bom-picker-submit'));
    expect(screen.getByTestId('pdm-mbom-map-row-tmp-1')).toHaveTextContent('발행된 EBOM 개정 고정');
  });

  it.each([
    ['eco', PdmEcoPage],
    ['ecr', PdmEcrPage],
  ] as const)('%s 대상 선택에서 루트 품목이 같은 EBOM과 MBOM을 구분한다', async (kind, Page) => {
    const change = { id: 'c-1', number: 'C-1', title: '변경', reason: '사유', ownerId: 'u-pm', status: 'DRAFT', draftRevision: 1, items: [], lastApprovalId: null, ecnId: null, ecoId: null, ecoNumber: null, ecoStatus: null };
    setup({
      extra: (req) => {
        if (req.pathname === `${BASE}/${kind}s`) return jsonResponse({ scopeVersion: 10, items: [change] });
        if (req.pathname === `${BASE}/${kind}s/c-1`) return jsonResponse({ scopeVersion: 10, item: change });
        if (req.pathname === `${BASE}/boms/mbom-1/revisions`) {
          return jsonResponse({ scopeVersion: 10, items: [makeRevision({ revisionId: 'm-a1', state: 'RELEASED' })] });
        }
        return undefined;
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<Page />, { entries: [`/pdm/${kind}?scope=scope-1&${kind}=c-1`] });
    await user.selectOptions(await screen.findByTestId(`pdm-${kind}-item-type`), 'BOM');
    const target = screen.getByTestId(`pdm-${kind}-item-entity`);
    await within(target).findByRole('option', { name: /^EBOM · P-ROOT/ });
    await user.selectOptions(target, within(target).getByRole('option', { name: /^MBOM · P-ROOT/ }));
    await waitFor(() => expect(screen.getByTestId(`pdm-${kind}-item-add-btn`)).toBeEnabled());
    await user.click(screen.getByTestId(`pdm-${kind}-item-add-btn`));
    expect(screen.getByTestId(`pdm-${kind}-item-list`)).toHaveTextContent(/MBOM\s*P-ROOT/);
  });

  it('품목 역조회는 EBOM이 기본이고 용도를 바꾸면 다시 조회한다', async () => {
    const mbom = setup({
      extra: (req) => (req.pathname.endsWith('/where-used') ? jsonResponse({ scopeVersion: 10, items: [] }) : undefined),
    });
    const user = userEvent.setup();
    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1&part=part-root'] });
    await user.click(await screen.findByTestId('pdm-part-where-used-btn'));
    await screen.findByText('이 품목을 사용하는 BOM이 없습니다.');
    await user.selectOptions(screen.getByTestId('pdm-part-where-used-usage'), 'MBOM');
    await screen.findByText('이 품목을 사용하는 MBOM이 없습니다.');
    expect(mbom.requests.filter((req) => req.pathname.endsWith('/where-used')).map((req) => req.params.get('usage'))).toEqual(['EBOM', 'MBOM']);
  });
});

describe('원본 비교 패널의 방향과 최신 대응', () => {
  it('원본보다 이전 개정은 새 변경처럼 말하지 않는다', async () => {
    installMockFetch((req) => {
      if (req.pathname.endsWith('/ebom-1/revisions')) {
        return jsonResponse({
          scopeVersion: 9,
          items: [
            makeRevision({ revisionId: 'e-b1', revisionLabel: 'B.1', sequenceNo: 2, state: 'RELEASED' }),
            makeRevision({ revisionId: 'e-a1', sequenceNo: 1, state: 'RELEASED' }),
          ],
        });
      }
      const source = { ...SOURCE, ebomRevisionId: 'e-b1', revisionLabel: 'B.1' };
      const old = req.params.get('targetEbomRevisionId') === 'e-a1';
      const entries = [
        { sourceLineKey: 'e8', kinds: ['ADDED'], before: null, after: x('e8', '1'), lineKeys: [] },
        { sourceLineKey: 'e9', kinds: ['REMOVED'], before: y('e9', '1'), after: null, lineKeys: ['m1'] },
      ];
      return jsonResponse({
        scopeVersion: 9,
        item: { bomId: 'mbom-1', mbomRevisionId: 'm-a1', source, target: old ? SOURCE : source, status: old ? 'CHANGES' : 'NO_NEW_REVISION', entries: old ? entries : [] },
      });
    });
    renderWithProviders(<MbomSourceDiffPanel scopeId="scope-1" bomId="mbom-1" mbomRevisionId="m-a1" scopeVersion={9} lines={[x('m1', '9')]} />);
    await userEvent.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), screen.getByRole('option', { name: 'A.1 (원본보다 이전)' }));

    expect(await screen.findByTestId('pdm-mbom-source-diff-older')).toHaveTextContent('원본보다 이전 개정');
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-e8')).toHaveTextContent('이전 개정에만 있던 행입니다.');
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-e9')).toHaveTextContent('이 원본 행에 대응된 MBOM 행');
    expect(screen.queryByText(/새 원본 행입니다|사라진 원본 행/)).not.toBeInTheDocument();
  });

  it('MBOM을 저장하면 바뀐 대응으로 다시 비교한다', async () => {
    const mbom = setup();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await screen.findByText('새 개정 없음');
    const count = () => mbom.requests.filter((req) => req.pathname.endsWith('/source-diff')).length;
    expect(count()).toBe(1);
    await user.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    await user.click(screen.getByTestId('pdm-mbom-map-source-e2'));
    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(count()).toBe(2));
  });
});

describe('초안의 대응과 수량 비교', () => {
  const draft = toDraftValue(
    makeBomDetail({ usage: 'MBOM', lines: [x('m1', '0.1'), x('m2', '0.2'), y('m3', '5')], lineMappings: [{ lineKey: 'm1', sourceLineKey: 'e1' }] }),
  );
  const compare = (links: string[], sources: BomLineView[]) =>
    compareDraftQuantities(
      draft.lines,
      links.map((link) => ({ lineKey: link.split('>')[0], sourceLineKey: link.split('>')[1] })),
      sources,
    );

  it('이어진 행을 한 묶음으로 보고 각 행을 한 번만 더한다', () => {
    const result = compare(['m1>e1', 'm2>e1', 'm2>e2', 'm3>e3'], [x('e1', '0.1'), x('e2', '0.200000'), y('e3', '4')]);
    expect(result.get('m1')).toEqual({ state: 'EQUAL', sourceTotal: '0.3', mbomTotal: '0.3' });
    expect(result.get('m2')).toBe(result.get('m1'));
    expect(result.get('m3')).toEqual({ state: 'DIFFERENT', sourceTotal: '4', mbomTotal: '5' });
  });

  it('품목이나 단위가 다르면 비교하지 않는다', () => {
    const none = { state: 'NOT_COMPARABLE', sourceTotal: null, mbomTotal: null };
    expect(compare(['m1>e1'], [y('e1', '0.1')]).get('m1')).toEqual(none);
    expect(compare(['m1>e1'], [{ ...x('e1', '0.1'), unit: 'KG' }]).get('m1')).toEqual(none);
  });

  it('대응을 풀었다가 다시 이으면 원래 초안과 같다', () => {
    const undone = setMapping(setMapping(draft, 'm1', 'e1', false), 'm1', 'e1', true);
    expect(JSON.stringify(undone)).toBe(JSON.stringify(draft));
    expect(sumDecimals(['1', 'x'])).toBeNull();
  });

  it('splitDraftLine은 원래 행과 겹치지 않는 다음 빈 순번을 부여한다', () => {
    const base = toDraftValue(
      makeBomDetail({
        usage: 'MBOM',
        lines: [
          { ...x('m1', '9'), sortNo: 10 },
          { ...y('m2', '2'), sortNo: 11 },
          { ...y('m3', '3'), sortNo: 20 },
        ],
        lineMappings: [{ lineKey: 'm1', sourceLineKey: 'e1' }],
      }),
    );
    const once = splitDraftLine(base, 'm1', 'tmp-1');
    expect(once.lines.map((l) => [l.lineKey, l.sortNo])).toEqual([
      ['m1', '10'],
      ['tmp-1', '12'],
      ['m2', '11'],
      ['m3', '20'],
    ]);
    const twice = splitDraftLine(once, 'm1', 'tmp-2');
    expect(twice.lines.find((l) => l.lineKey === 'tmp-2')?.sortNo).toBe('13');
  });
});
