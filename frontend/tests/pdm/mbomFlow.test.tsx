import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BomDetail, BomLineView, BomSummary, MbomPut, MbomSourceDiff, MbomSourceView } from '../../src/api/types';
import { Link } from 'react-router-dom';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { UnsavedChangesProvider } from '../../src/context/UnsavedChangesContext';
import { useSession } from '../../src/context/SessionContext';
import { compareDraftQuantities, setMapping, splitDraftLine, sumDecimals, toDraftValue, toMbomPut } from '../../src/features/pdm/bom/bomDraft';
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
  bomTreeOf,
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
function setup(options: { mbom?: Partial<BomDetail>; role?: 'MANAGER' | 'VIEWER'; extra?: (req: MockRequest) => Response | Promise<Response> | undefined; before?: (req: MockRequest) => Promise<Response | undefined> } = {}) {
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
    const extra = (options.before && await options.before(req)) ?? options.extra?.(req);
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
    if (req.pathname === `${mbom}/tree`) return ok(bomTreeOf(server.mbom));
    if (req.pathname === `${BASE}/boms/ebom-1/tree`) return ok(bomTreeOf(ebom));
    if (req.pathname === `${mbom}/revisions`) return items([server.mbom.revision]);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) return items([ebom.revision]);
    if (req.pathname === `${mbom}/source-diff`) {
      return ok({
        bomId: server.mbom.id, mbomRevisionId: server.mbom.revision.revisionId,
        source: SOURCE, target: SOURCE, status: 'NO_NEW_REVISION', entries: [],
        sourceRootPartRevisionId: ebom.rootPartRevisionId, targetRootPartRevisionId: ebom.rootPartRevisionId,
      } satisfies MbomSourceDiff);
    }
    if (req.pathname === `${BASE}/parts`) return items([]);
    if (/\/parts\/[^/]+\/revisions$/.test(req.pathname)) return items([makeRevision()]);
    if (req.pathname.startsWith(`${BASE}/parts/`)) return ok(makePart({ id: 'part-root' }));
    return undefined;
  });
  return { server, writes, requests, hold };
}

function switchFixture(
  role: 'MANAGER' | 'VIEWER' = 'MANAGER',
  replacement = false,
  before?: (req: MockRequest) => Promise<Response | undefined>,
) {
  const target = { ...SOURCE, ebomRevisionId: 'e-b', revisionLabel: 'B' };
  const fixture = setup({
    role, before,
    mbom: { revision: makeRevision({ revisionId: 'm-a1', state: 'RELEASED' }) },
    extra: (req) => {
      if (req.pathname.endsWith('/source-diff')) return jsonResponse({ scopeVersion: fixture.server.version, item: {
        bomId: 'mbom-1', mbomRevisionId: 'm-a1', source: SOURCE, target,
        entries: replacement ? [{ sourceLineKey: 'e1', kinds: ['REVISION_CHANGED'], lineKeys: ['m1'],
          before: x('e1', '9'), after: y('e1', '4') },
          { sourceLineKey: 'e4', kinds: ['ADDED'], lineKeys: [], before: null, after: x('e4', '9') }] : [],
        status: replacement ? 'CHANGES' : 'NO_CHANGE',
        sourceRootPartRevisionId: 'root-A', targetRootPartRevisionId: 'root-B',
      } satisfies MbomSourceDiff });
      if (req.pathname.endsWith('/ebom-1/revisions')) return jsonResponse({ scopeVersion: fixture.server.version, items: [
        makeRevision({ revisionId: 'e-a1', sequenceNo: 1, state: 'RELEASED' }),
        makeRevision({ revisionId: 'e-b', sequenceNo: 2, state: 'RELEASED' }),
      ] });
      if (req.pathname.endsWith('/source-revisions')) {
        if (!replacement) return apiErrorResponse(409, 'STALE_VERSION', 'Conflict');
        const next = makeRevision({ revisionId: 'm-b', state: 'IN_WORK', revisionLabel: 'B' });
        fixture.server.version++;
        fixture.server.mbom = { ...fixture.server.mbom, revision: next, latestRevisionId: next.revisionId, source: target,
          lineMappings: fixture.server.mbom.lineMappings?.filter((link) => link.sourceLineKey !== 'e1') };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 11, result: fixture.server.mbom }, 201);
      }
    },
  });
  return fixture;
}

const URL_MBOM = '/pdm/bom?scope=scope-1&bom=mbom-1';
const rowTexts = () => screen.getAllByTestId(/^pdm-mbom-map-row-/).map((row) => row.textContent);

afterEach(() => {
  vi.restoreAllMocks();
});

it('reviews identical engineering rows by exact release and resets confirmation on refresh', async () => {
  const { writes } = switchFixture();
  const user = userEvent.setup();
  renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
  await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b');
  await user.click(await screen.findByTestId('mbom-switch-review'));
  expect(screen.getByTestId('mbom-switch-summary')).toHaveTextContent('root-B');
  await user.click(screen.getByTestId('pdm-mbom-source-diff-reload'));
  expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
  await user.click(await screen.findByTestId('mbom-switch-review'));
  await user.dblClick(screen.getByTestId('mbom-switch-confirm'));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].headers.get('If-Match')).toBe('"10"');
  expect(writes[0].body).toEqual({ mbomRevisionId: 'm-a1', sourceEbomRevisionId: 'e-a1',
    targetEbomRevisionId: 'e-b', acknowledgeLostLinks: false });
  expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
});

it('requires deliberate link exclusion, resets on target change and opens the new draft by keyboard', async () => {
  const { writes } = switchFixture('MANAGER', true);
  const user = userEvent.setup();
  localStorage.setItem('plm_studio_locale', 'en');
  try {
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    const select = await screen.findByTestId('pdm-mbom-source-diff-target');
    await user.selectOptions(select, 'e-b');
    const review = await screen.findByRole('button', { name: 'Review source change' });
    review.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Review the new manufacturing revision')).toHaveFocus();
    expect(screen.getByText('Exclude these links from the new revision')).toBeVisible();
    expect(screen.getByText(/A part reappears under a new key/)).toBeVisible();
    expect(screen.getByTestId('mbom-switch-confirm')).toBeDisabled();
    await user.click(screen.getByTestId('mbom-switch-ack'));
    await user.selectOptions(select, '');
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
    await user.selectOptions(select, 'e-b');
    await user.click(await screen.findByTestId('mbom-switch-review'));
    expect(screen.getByTestId('mbom-switch-ack')).not.toBeChecked();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('mbom-switch-review')).toHaveFocus();
    await user.keyboard('{Enter}{Tab}[Space]{Tab}{Tab}{Enter}');
    expect(await screen.findByText('New manufacturing draft created.')).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toMatchObject({ acknowledgeLostLinks: true, targetEbomRevisionId: 'e-b' });
    expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
  } finally {
    localStorage.removeItem('plm_studio_locale');
  }
});

it('drops a reviewed confirmation when the session changes', async () => {
  const { writes } = switchFixture();
  const user = userEvent.setup();
  const SwitchUser = () => {
    const { switchUser } = useSession();
    return <button onClick={() => void switchUser('engineer')}>Switch account</button>;
  };
  renderWithProviders(<><SwitchUser /><PdmBomPage /></>, { entries: [URL_MBOM] });
  await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b');
  await user.click(await screen.findByTestId('mbom-switch-review'));
  expect(screen.getByTestId('mbom-switch-confirm')).toBeVisible();
  await user.click(screen.getByText('Switch account'));
  await screen.findByText('BOM을 선택하세요.');
  expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
  expect(writes).toEqual([]);
});

it('keeps comparison read-only for a viewer', async () => {
  const { writes } = switchFixture('VIEWER');
  const user = userEvent.setup();
  renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
  await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b');
  await screen.findByTestId('pdm-mbom-source-diff-result');
  expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
  expect(writes).toEqual([]);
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
    const mbom = switchFixture();
    mbom.server.mbom.revision = makeRevision({ revisionId: 'm-a1' });
    const user = userEvent.setup();
    renderWithProviders(
      <I18nProvider><UnsavedChangesProvider>
        <Link to="/pdm/parts">Leave BOM</Link>
        <PdmBomPage />
      </UnsavedChangesProvider></I18nProvider>,
      { entries: [URL_MBOM] },
    );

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
    await user.click(screen.getByText('Leave BOM'));
    await user.click(await screen.findByTestId('unsaved-stay-btn'));
    const raw = screen.getByTestId<HTMLTextAreaElement>('bom-past-draft');
    expect(raw.value).toContain('77');
    expect(raw.value).toContain('tmp-1');
    expect(raw.value).toContain('e1');
    await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b');
    expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
    await user.click(screen.getByTestId('bom-past-discard'));
    await user.click(screen.getByTestId('pdm-bom-discard-confirm'));
    expect(screen.queryByTestId('bom-past-draft')).toBeNull();
    await user.click(await screen.findByTestId('mbom-switch-review'));
    expect(screen.getByTestId('mbom-switch-confirm')).toBeEnabled();
    expect(mbom.writes).toHaveLength(0);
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
      const rootId = makeBomDetail().rootPartRevisionId;
      const old = req.params.get('targetEbomRevisionId') === 'e-a1';
      const entries: MbomSourceDiff['entries'] = [
        { sourceLineKey: 'e8', kinds: ['ADDED'], before: null, after: x('e8', '1'), lineKeys: [] },
        { sourceLineKey: 'e9', kinds: ['REMOVED'], before: y('e9', '1'), after: null, lineKeys: ['m1'] },
      ];
      return jsonResponse({
        scopeVersion: 9,
        item: {
          bomId: 'mbom-1', mbomRevisionId: 'm-a1', source, target: old ? SOURCE : source,
          status: old ? 'CHANGES' : 'NO_NEW_REVISION', entries: old ? entries : [],
          sourceRootPartRevisionId: rootId, targetRootPartRevisionId: rootId,
        } satisfies MbomSourceDiff,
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

describe('MBOM review recovery', () => {
  async function openReview(route = URL_MBOM) {
    const user = userEvent.setup();
    renderWithProviders(<><button>Other action</button><PdmBomPage /></>, { entries: [route] });
    await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b');
    await user.click(await screen.findByTestId('mbom-switch-review'));
    return user;
  }

  it.each(['automatic', 'explicit'])('drops confirmation after same-key %s rejection and waits for fresh reads', async which => {
    let phase = 'ok';
    let resume = () => {};
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const { writes } = switchFixture('MANAGER', false, async req => {
      if (!req.pathname.endsWith('/source-diff') || req.params.has('targetEbomRevisionId') !== (which === 'explicit')) return;
      if (phase === 'reject') return apiErrorResponse(404, 'NOT_FOUND', 'Rejected pin');
      if (phase === 'retry') await gate;
    });
    const user = await openReview();
    expect(screen.getByTestId('mbom-switch-confirm')).toBeInTheDocument();
    const refresh = () => user.click(screen.getByTestId('pdm-mbom-source-diff-reload'));
    const blocked = () => {
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
      expect(writes).toEqual([]);
    };
    try {
      phase = 'reject';
      await refresh();
      if (which === 'explicit') await screen.findByText(/Rejected pin/);
      else await screen.findByTestId('pdm-mbom-source-diff-versions');
      blocked();
      phase = 'retry';
      await refresh();
      blocked();
    } finally {
      await act(async () => { resume(); await gate; });
    }
    expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
    expect(writes).toEqual([]);
  });

  it.each(['history', 'selected'])('clears the workspace on a revoked %s read despite a late success', async (which) => {
    let revoked = false;
    let resume = () => {};
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const { writes } = switchFixture('MANAGER', false, async (req) => {
      if (!revoked) return;
      const history = req.pathname.endsWith('/ebom-1/revisions');
      const selected = req.pathname.endsWith('/source-diff') && req.params.has('targetEbomRevisionId');
      if (which === 'history' ? history : selected) return apiErrorResponse(403, 'FORBIDDEN');
      if (history || selected) await gate;
    });
    const user = await openReview();
    revoked = true;
    await user.click(screen.getByTestId('pdm-mbom-source-diff-reload'));
    try {
      expect(await screen.findByTestId('bom-error-state')).toBeVisible();
      expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    } finally {
      await act(async () => { resume(); await gate; });
    }
    expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).toBeNull();
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
    expect(writes).toEqual([]);
  });

  it.each(['en', 'ko'])('recovers both queries after partial history failure in %s', async (locale) => {
    localStorage.setItem('plm_studio_locale', locale);
    try {
      let failed = false;
      const { requests } = switchFixture('MANAGER', false, async (req) => {
        if (failed && req.pathname.endsWith('/ebom-1/revisions')) return apiErrorResponse(500, 'INTERNAL_ERROR');
      });
      const user = await openReview();
      failed = true;
      await user.click(screen.getByTestId('pdm-mbom-source-diff-reload'));
      expect(await screen.findByText(locale === 'en' ? 'Could not refresh the EBOM revision history.' : 'EBOM 개정 이력을 다시 불러오지 못했습니다.')).toBeVisible();
      expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      failed = false;
      const count = requests.length;
      await user.click(screen.getByTestId('mbom-history-retry'));
      expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(requests.slice(count).filter((r) => r.pathname.endsWith('/source-diff'))).toHaveLength(2);
      expect(requests.slice(count).some((r) => r.pathname.endsWith('/ebom-1/revisions'))).toBe(true);
    } finally {
      localStorage.removeItem('plm_studio_locale');
    }
  });

  it.each(['status', 'other', 'denied'])('handles %s focus after the pinned switch and failed read', async (destination) => {
    let fail = () => {};
    let recover = () => {};
    const firstRead = new Promise<void>((resolve) => { fail = resolve; });
    const retryRead = new Promise<void>((resolve) => { recover = resolve; });
    let reads = 0;
    const { writes, requests } = switchFixture('MANAGER', true, async (req) => {
      if (req.method === 'GET' && req.pathname === `${BASE}/boms/mbom-1` && !req.params.has('revisionId')) {
        if (++reads === 1) {
          await firstRead;
          return destination === 'denied' ? apiErrorResponse(403, 'FORBIDDEN') : apiErrorResponse(503, 'SERVICE_UNAVAILABLE');
        }
        await retryRead;
      }
      return undefined;
    });
    const user = await openReview(`${URL_MBOM}&bomRev=m-a1`);
    expect(requests.some((req) => req.pathname === `${BASE}/boms/mbom-1` && req.params.get('revisionId') === 'm-a1')).toBe(true);
    const status = screen.getByTestId('mbom-switch-status');
    const other = screen.getByText('Other action');
    try {
      await user.keyboard('{Tab}[Space]{Tab}{Tab}{Enter}');
      await waitFor(() => expect(reads).toBe(1));
      expect(writes).toMatchObject([{ method: 'POST', pathname: `${BASE}/boms/mbom-1/source-revisions` }]);
      expect(status).toHaveFocus();
      expect(status).toHaveTextContent(/새 초안을 만들었습니다/);
      if (destination === 'other') await user.click(other);
      await act(async () => { fail(); await firstRead; });
      expect(await screen.findByTestId('bom-error-state')).toBeVisible();
      expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).toBeNull();
      if (destination === 'denied') {
        expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
        expect(status).not.toBeInTheDocument();
        return;
      }
      expect(destination === 'other' ? other : status).toHaveFocus();
      expect(status).toBeVisible();
      expect(status).toHaveTextContent(/새 초안을 만들었습니다/);
      const retry = screen.getByTestId('bom-error-reload-btn');
      if (destination === 'other') retry.focus();
      else await user.keyboard('{Shift>}{Tab}{/Shift}');
      expect(retry).toHaveFocus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(reads).toBe(2));
      expect(retry).not.toBeInTheDocument();
      expect(screen.getByTestId('bom-loading-state')).toBeVisible();
      expect(status).toHaveFocus();
      if (destination === 'other') await user.click(other);
      await act(async () => { recover(); await retryRead; });
      await screen.findByTestId('pdm-mbom-source-diff-panel');
      expect(status).toHaveTextContent(/새 초안을 만들었습니다/);
      expect(destination === 'other' ? other : status).toHaveFocus();
      expect(writes).toHaveLength(1);
      expect(reads).toBe(2);
    } finally {
      fail();
      recover();
    }
  });

  it.each(['status', 'other'])('keeps %s focus while leaving the pinned latest release', async (destination) => {
    let resume = () => {};
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let fetchingLatest = false;
    const { requests, writes } = switchFixture('MANAGER', true, async (req) => {
      if (req.method === 'GET' && req.pathname === `${BASE}/boms/mbom-1` && !req.params.has('revisionId')) {
        fetchingLatest = true;
        await gate;
      }
      return undefined;
    });
    const user = await openReview(`${URL_MBOM}&bomRev=m-a1`);
    expect(requests.some((req) => req.pathname === `${BASE}/boms/mbom-1` && req.params.get('revisionId') === 'm-a1')).toBe(true);
    const status = screen.getByTestId('mbom-switch-status');
    const other = screen.getByText('Other action');
    await user.keyboard('{Tab}[Space]{Tab}{Tab}{Enter}');
    try {
      await waitFor(() => expect(fetchingLatest).toBe(true));
      expect(writes).toHaveLength(1);
      expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).toBeNull();
      expect(status).toHaveFocus();
      expect(status).toHaveTextContent(/새 초안을 만들었습니다/);
      if (destination === 'other') await user.click(other);
    } finally {
      await act(async () => { resume(); await gate; });
    }
    await screen.findByTestId('pdm-mbom-source-diff-panel');
    expect(status).toHaveTextContent(/새 초안을 만들었습니다/);
    expect(destination === 'other' ? other : status).toHaveFocus();
  });

  it.each(['success', 'failure', 'moved'])('keeps keyboard focus stable through %s', async (result) => {
    let resume = () => {};
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    switchFixture('MANAGER', result !== 'failure', async (req) => {
      if (req.pathname.endsWith('/source-revisions')) await gate;
      return undefined;
    });
    const user = await openReview();
    if (result !== 'failure') await user.click(screen.getByTestId('mbom-switch-ack'));
    screen.getByTestId('mbom-switch-confirm').focus();
    await user.keyboard('{Enter}');
    try {
      expect(document.activeElement).not.toBe(document.body);
      expect(screen.getByTestId('mbom-switch-status')).toHaveFocus();
      if (result === 'moved') await user.click(screen.getByText('Other action'));
    } finally {
      await act(async () => { resume(); await gate; });
    }
    const status = screen.getByTestId('mbom-switch-status');
    await waitFor(() => expect(status).toHaveTextContent(result === 'failure' ? /범위가 변경/ : /새 초안을 만들었습니다/));
    expect(result === 'moved' ? screen.getByText('Other action') : status).toHaveFocus();
  });
});

it('never serializes unavailable mappings as a note-only empty replacement', () => {
  const draft = toDraftValue(makeBomDetail({ usage: 'MBOM', source: null, lineMappings: null }));
  draft.lines[0].note = 'retain this note';
  expect(() => toMbomPut(draft)).toThrow();
  expect(draft.lines[0].note).toBe('retain this note');
  expect(toMbomPut(toDraftValue(makeBomDetail({ usage: 'MBOM', source: SOURCE, lineMappings: [] }))).mappings).toEqual([]);
});

it.each(['ko', 'en'])('protects a dirty draft when mappings become unavailable in %s', async locale => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  try {
    const { server, writes } = setup();
    renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
    await userEvent.click(await screen.findByTestId('pdm-mbom-map-toggle-m1'));
    const field = screen.getByTestId('pdm-mbom-map-quantity');
    await userEvent.clear(field);
    await userEvent.type(field, '37');
    expect(screen.getByTestId('bom-save-btn')).toBeEnabled();
    server.mbom = { ...server.mbom, source: null, lineMappings: null };
    await userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
    const warning = await screen.findByTestId('mbom-source-unavailable');
    expect(warning).toHaveAttribute('role', 'alert');
    expect(warning).toHaveTextContent(locale === 'en' ? /cannot save/i : /저장할 수 없습니다/);
    expect(screen.queryByTestId('bom-save-btn')).toBeNull();
    expect((screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value).toContain('37');
    expect((screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value).toContain('e1');
    expect(writes).toEqual([]);
  } finally {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
  }
});

it.each([
  ['IN_WORK', 'iteration'],
  ['RELEASED', 'revision'],
] as const)('suppresses ordinary %s copy when the source is unavailable', async (state, action) => {
  const revision = makeRevision({ revisionId: 'm-a1', state });
  const { server, writes } = setup({ mbom: { revision, source: null, lineMappings: null } });
  renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
  await screen.findByTestId('bom-row-/m1');
  const button = 'pdm-bom-new-' + action + '-btn';
  expect(screen.queryByTestId(button)).toBeNull();
  expect(writes).toEqual([]);
  server.mbom = { ...server.mbom, source: SOURCE, lineMappings: [] };
  await userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
  await userEvent.click(await screen.findByTestId(button));
  expect(await screen.findByTestId('pdm-bom-revision-modal')).toBeVisible();
});

it('blocks note and add entry points on a clean unavailable MBOM', async () => {
  const { writes } = setup({ mbom: { source: null, lineMappings: null } });
  renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
  await userEvent.click(await screen.findByTestId('bom-row-/m1'));
  expect(screen.getByTestId('mbom-source-unavailable')).toHaveAttribute('role', 'alert');
  const note = screen.queryByLabelText('비고');
  if (note) await userEvent.type(note, 'Unsavable');
  expect(screen.queryByTestId('bom-past-draft')).toBeNull();
  expect(screen.queryByLabelText('비고')).toBeNull();
  expect(screen.queryByTestId('bom-add-line-btn')).toBeNull();
  expect(screen.queryByTestId('bom-replace-component-btn')).toBeNull();
  expect(screen.getByTestId('bom-open-part-btn')).toBeEnabled();
  expect(writes).toEqual([]);
});

it('keeps unsaved notes guarded through source loss, discard and recovery', async () => {
  const { server, writes, hold } = setup({ mbom: { lineMappings: [] } });
  const user = userEvent.setup();
  renderWithProviders(<I18nProvider><UnsavedChangesProvider><PdmBomPage /></UnsavedChangesProvider></I18nProvider>, { entries: [URL_MBOM] });
  await user.click(await screen.findByTestId('bom-row-/m1'));
  expect(screen.getByTestId('bom-add-line-btn')).toBeEnabled();
  await user.type(screen.getByLabelText('비고'), 'Keep my note');
  server.mbom = { ...server.mbom, source: null, lineMappings: null };
  await user.click(screen.getByTestId('pdm-bom-reload-btn'));
  await screen.findByTestId('mbom-source-unavailable');
  const copy = () => (screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value;
  expect(copy()).toContain('Keep my note');
  expect(screen.queryByLabelText('비고')).toBeNull();
  expect(screen.queryByTestId('bom-add-line-btn')).toBeNull();
  await user.click(screen.getByTestId('bom-open-part-btn'));
  await user.click(await screen.findByTestId('unsaved-stay-btn'));
  expect(copy()).toContain('Keep my note');
  await user.click(screen.getByTestId('bom-past-discard'));
  expect(copy()).toContain('Keep my note');
  await user.click(await screen.findByTestId('pdm-bom-discard-confirm'));
  await waitFor(() => expect(screen.queryByTestId('bom-past-draft')).toBeNull());
  expect(writes).toEqual([]);
  server.mbom = { ...server.mbom, source: SOURCE, lineMappings: [] };
  await user.click(screen.getByTestId('pdm-bom-reload-btn'));
  await user.type(await screen.findByLabelText('비고'), 'New note');
  const release = hold();
  try {
    await user.click(screen.getByTestId('bom-save-btn'));
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.getByTestId('pdm-bom-new-iteration-btn')).toBeDisabled();
    expect(writes).toHaveLength(1);
    expect((writes[0].body as MbomPut).mappings).toEqual([]);
    expect((writes[0].body as MbomPut).lines[0].note).toBe('New note');
  } finally {
    await act(async () => release());
  }
});

it('blocks adding a line even when the unavailable BOM has no rows', async () => {
  const { writes } = setup({ mbom: { source: null, lineMappings: null, lines: [] } });
  renderWithProviders(<PdmBomPage />, { entries: [URL_MBOM] });
  await screen.findByTestId('mbom-source-unavailable');
  const add = screen.queryByTestId('bom-add-line-btn');
  if (add) await userEvent.click(add);
  expect(screen.queryByTestId('pdm-bom-picker-modal')).toBeNull();
  expect(add).toBeNull();
  expect(writes).toEqual([]);
});

const renderGuardedMbom = () => renderWithProviders(
  <I18nProvider><UnsavedChangesProvider><PdmBomPage /></UnsavedChangesProvider></I18nProvider>,
  { entries: [URL_MBOM] },
);
const copyText = () => (screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value;
const reloadDetail = () => userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
const localNote = '  Keep   this note  ';
async function editLocalNote() {
  await userEvent.click(await screen.findByTestId('bom-row-/m1'));
  await userEvent.type(screen.getByLabelText('비고'), localNote);
}
async function stayAndDiscard() {
  await userEvent.click(screen.getByTestId('bom-open-part-btn'));
  await userEvent.click(await screen.findByTestId('unsaved-stay-btn'));
  expect(copyText()).toContain(localNote);
  await userEvent.click(screen.getByTestId('bom-past-discard'));
  expect(copyText()).toContain(localNote);
  await userEvent.click(await screen.findByTestId('pdm-bom-discard-confirm'));
  await waitFor(() => expect(screen.queryByTestId('bom-past-draft')).toBeNull());
}

it.each(['transfer', 'release'])('retains exact MBOM notes through readable %s', async change => {
  const { server, writes } = setup();
  renderGuardedMbom();
  await editLocalNote();
  if (change === 'transfer') {
    server.mbom = { ...server.mbom, source: null, lineMappings: null };
    await reloadDetail();
    await screen.findByTestId('mbom-source-unavailable');
    expect(copyText()).toContain(localNote);
    server.mbom.ownerId = 'u-engineer';
  } else {
    server.mbom.revision = makeRevision({ revisionId: 'm-a1', state: 'RELEASED' });
  }
  server.version++;
  server.mbom.lines = server.mbom.lines.map(line => ({ ...line, quantity: '63' }));
  await reloadDetail();
  await waitFor(() => expect(screen.getByTestId('bom-row-/m1')).toHaveTextContent('63'));
  expect(screen.queryByLabelText('비고')).toBeNull();
  expect(screen.queryByTestId('bom-save-btn')).toBeNull();
  expect(copyText()).toContain(localNote);
  await stayAndDiscard();
  expect(writes).toEqual([]);
});

it.each(['tree', 'part', 'released'])('keeps unavailable detail through failed %s and pending retry', async failure => {
  let broken = false;
  let retry: Promise<Response> | undefined;
  const path = failure === 'part' ? '/parts/part-root' : '/boms/mbom-1/tree';
  const { server, writes } = setup({
    mbom: { lineMappings: [], revision: makeRevision({ revisionId: 'm-a1', state: failure === 'released' ? 'RELEASED' : 'IN_WORK' }) },
    extra: req => {
      if (req.pathname.endsWith('/boms/mbom-1') && retry) return retry;
      if (broken && req.pathname.endsWith(path)) return apiErrorResponse(503, 'UNAVAILABLE', 'Ancillary failed');
    },
  });
  renderGuardedMbom();
  if (failure !== 'released') await editLocalNote();
  else await screen.findByTestId('pdm-bom-new-revision-btn');
  const valid = server.mbom;
  server.mbom = { ...valid, source: null, lineMappings: null };
  broken = true;
  await reloadDetail();
  await screen.findAllByText(/Ancillary failed/);
  const check = () => {
    expect(screen.queryByLabelText('비고')).toBeNull();
    for (const id of ['bom-add-line-btn', 'bom-save-btn', 'pdm-bom-new-iteration-btn', 'pdm-bom-new-revision-btn']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    if (failure !== 'released') expect(copyText()).toContain(localNote);
  };
  check();
  broken = false;
  let resolve!: (res: Response) => void;
  retry = new Promise<Response>(done => { resolve = done; });
  await reloadDetail();
  check();
  await act(async () => resolve(jsonResponse({ scopeVersion: 10, item: server.mbom })));
  if (failure !== 'released') {
    await screen.findByTestId('mbom-source-unavailable');
    await stayAndDiscard();
  }
  retry = undefined;
  server.mbom = valid;
  await reloadDetail();
  await screen.findByTestId(failure === 'released' ? 'pdm-bom-new-revision-btn' : 'bom-add-line-btn');
  expect(writes).toEqual([]);
});

it('never requests comparison without a readable pin and clears recovery on denial', async () => {
  let denied = false;
  const { server, requests } = setup({
    extra: req => denied && req.pathname.endsWith('/boms/mbom-1') ? apiErrorResponse(403, 'FORBIDDEN') : undefined,
  });
  renderGuardedMbom();
  await editLocalNote();
  server.mbom = { ...server.mbom, source: null, lineMappings: null };
  await reloadDetail();
  await screen.findByTestId('bom-past-draft');
  requests.length = 0;
  await reloadDetail();
  await waitFor(() => expect(requests.some(req => req.pathname.endsWith('/mbom-1/tree'))).toBe(true));
  expect(requests.some(req => req.pathname.endsWith('/source-diff'))).toBe(false);
  denied = true;
  await reloadDetail();
  await waitFor(() => expect(screen.queryByTestId('bom-past-draft')).toBeNull());
  expect(screen.queryByTestId('bom-row-/m1')).toBeNull();
});

const diffId = 'pdm-mbom-source-diff-';
const choices = ['a', 'b', 'c'].map((key, i) => makeRevision({
  revisionId: 'e-' + key + '1', revisionLabel: key.toUpperCase() + '.1', state: 'RELEASED', sequenceNo: i + 1,
}));
function comparison(req: MockRequest, key: string) {
  const explicit = req.params.has('targetEbomRevisionId');
  return jsonResponse({ scopeVersion: 10, item: {
    bomId: 'mbom-1', mbomRevisionId: 'm-a1', source: SOURCE, status: 'CHANGES',
    target: { ...SOURCE, ebomRevisionId: explicit ? 'e-b1' : 'e-c1', revisionLabel: explicit ? 'B.1' : 'C.1' },
    entries: [{ sourceLineKey: key, kinds: ['ADDED'], before: null, after: x(key, '1'), lineKeys: [] }],
  } });
}
const historyReply = (req: MockRequest) => req.pathname.endsWith('/ebom-1/revisions')
  ? jsonResponse({ scopeVersion: 10, items: choices }) : undefined;

it('offers explicit E2 after automatic E3 fails on first entry without retargeting', async () => {
  const { requests } = setup({ extra: req => {
    if (!req.pathname.endsWith('/source-diff')) return historyReply(req);
    return req.params.get('targetEbomRevisionId') === 'e-b1' ? comparison(req, 'valid')
      : apiErrorResponse(404, 'NOT_FOUND', 'Invalid latest root');
  } });
  renderGuardedMbom();
  await screen.findByText(/Invalid latest root/);
  const picker = await screen.findByTestId(diffId + 'target');
  expect(picker).toHaveValue('');
  expect(screen.queryByTestId(diffId + 'result')).toBeNull();
  const targets = () => requests.filter(req => req.pathname.endsWith('/source-diff')).map(req => req.params.get('targetEbomRevisionId'));
  expect(targets()).toEqual([null]);
  await userEvent.selectOptions(picker, 'e-b1');
  await screen.findByTestId(diffId + 'entry-valid');
  expect(targets()).toEqual([null, 'e-b1']);
});

it.each([
  [false, 404], [true, 404], [false, 403], [true, 403],
] as const)('clears rejected comparison explicit=%s status=%s until fresh success', async (explicit, status) => {
  let phase = 'initial';
  let finish!: (res: Response) => void;
  let late!: (res: Response) => void;
  let active!: MockRequest;
  const { writes } = setup({ extra: req => {
    if (!req.pathname.endsWith('/source-diff')) return historyReply(req);
    if (req.params.has('targetEbomRevisionId') !== explicit) return comparison(req, 'other');
    active = req;
    if (phase === 'initial') return comparison(req, 'old');
    if (phase === 'reject') return apiErrorResponse(status, status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', 'Comparison rejected');
    return new Promise<Response>(done => {
      if (phase === 'late') late = done;
      else finish = done;
    });
  } });
  renderGuardedMbom();
  if (explicit) await userEvent.selectOptions(await screen.findByTestId(diffId + 'target'), 'e-b1');
  await screen.findByTestId(diffId + 'entry-old');
  const again = () => userEvent.click(screen.getByTestId(diffId + 'reload'));
  const hidden = () => {
    expect(screen.queryByTestId(diffId + 'versions')).toBeNull();
    expect(screen.queryByTestId(diffId + 'entry-old')).toBeNull();
  };
  phase = 'reject';
  await again();
  if (status === 403) {
    await screen.findByTestId('bom-error-state');
    hidden();
    expect(screen.queryByTestId('bom-row-/m1')).toBeNull();
    phase = 'retry';
    await userEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
    if (explicit) await userEvent.selectOptions(await screen.findByTestId(diffId + 'target'), 'e-b1');
    await waitFor(() => expect(finish).toBeDefined());
    hidden();
    await act(async () => finish(comparison(active, 'fresh')));
    await screen.findByTestId(diffId + 'entry-fresh');
    expect(writes).toEqual([]);
    return;
  }
  await screen.findByText(/Comparison rejected/);
  hidden();
  phase = 'late';
  await again();
  hidden();
  phase = 'retry';
  await again();
  hidden();
  await act(async () => finish(comparison(active, 'fresh')));
  await screen.findByTestId(diffId + 'entry-fresh');
  await act(async () => late(apiErrorResponse(403, 'FORBIDDEN')));
  expect(screen.getByTestId(diffId + 'entry-fresh')).toBeVisible();
  expect(writes).toEqual([]);
});

it('ignores late unavailable detail after selecting a different BOM', async () => {
  let late!: (res: Response) => void;
  let delay = false;
  const fresh = makeBomDetail({ id: 'ebom-1', lines: [x('fresh', '8')] });
  const { server } = setup({ extra: req => {
    if (delay && req.pathname.endsWith('/boms/mbom-1')) return new Promise<Response>(done => { late = done; });
    if (req.pathname.endsWith('/ebom-1/tree')) return jsonResponse({ scopeVersion: 10, item: bomTreeOf(fresh) });
    if (req.pathname.endsWith('/boms/ebom-1')) return jsonResponse({ scopeVersion: 10, item: fresh });
  } });
  renderGuardedMbom();
  await screen.findByTestId('bom-row-/m1');
  delay = true;
  await reloadDetail();
  await userEvent.selectOptions(screen.getByTestId('pdm-bom-usage-filter'), 'EBOM');
  await userEvent.click(await screen.findByTestId('pdm-bom-row-ebom-1'));
  await userEvent.click(await screen.findByTestId('bom-row-/fresh'));
  await act(async () => late(jsonResponse({ scopeVersion: 10, item: { ...server.mbom, source: null, lineMappings: null } })));
  expect(screen.getByLabelText('비고')).toBeEnabled();
  expect(screen.queryByTestId('mbom-source-unavailable')).toBeNull();
});

it('propagates revision history denial even when the automatic target is missing', async () => {
  const { writes } = setup({ extra: req => {
    if (req.pathname.endsWith('/source-diff')) return apiErrorResponse(404, 'NOT_FOUND');
    if (req.pathname.endsWith('/ebom-1/revisions')) return apiErrorResponse(403, 'FORBIDDEN');
  } });
  renderGuardedMbom();
  await screen.findByTestId('bom-error-state');
  expect(screen.queryByTestId(diffId + 'panel')).toBeNull();
  expect(screen.queryByTestId('bom-row-/m1')).toBeNull();
  expect(writes).toEqual([]);
});

function pendingReply() {
  let finish!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  return { response, send: (value: Response) => act(async () => finish(value)) };
}

function historicalComparison() {
  const pin = { ...SOURCE, ebomRevisionId: 'e-b1', revisionLabel: 'B.1' };
  const complete = () => jsonResponse({ scopeVersion: 10, items: choices });
  const history: { read: () => Response | Promise<Response> } = { read: complete };
  const { requests } = setup({ mbom: { source: pin }, extra: req => {
    if (req.pathname.endsWith('/ebom-1/revisions')) return history.read();
    if (!req.pathname.endsWith('/source-diff')) return;
    const id = req.params.get('targetEbomRevisionId');
    if (!id) return apiErrorResponse(404, 'NOT_FOUND', 'Automatic unavailable');
    const old = id === 'e-a1';
    const key = old ? 'historical' : 'recent';
    return jsonResponse({ scopeVersion: 10, item: {
      bomId: 'mbom-1', mbomRevisionId: 'm-a1', source: pin, status: 'CHANGES',
      target: old ? SOURCE : { ...SOURCE, ebomRevisionId: id, revisionLabel: 'C.1' },
      entries: [{ sourceLineKey: key, kinds: ['ADDED'], before: null, after: x(key, '1'), lineKeys: [] }],
    } });
  } });
  return { history, complete, requests };
}
const again = () => userEvent.click(screen.getByTestId(diffId + 'reload'));
const choose = async (id: string) => userEvent.selectOptions(await screen.findByTestId(diffId + 'target'), id);
const checkHistorical = async () => {
  await screen.findByTestId(diffId + 'older');
  expect(screen.getByTestId(diffId + 'entry-historical')).toHaveTextContent(/이전 개정에만|earlier revision/i);
  expect(screen.queryByText(/새 원본 행입니다|new source line/i)).toBeNull();
};

it.each(['ko', 'en'])('keeps historical direction safe through failed and pending history in %s', async locale => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  try {
    const { history, complete, requests } = historicalComparison();
    const first = pendingReply();
    history.read = () => first.response;
    renderGuardedMbom();
    await screen.findByText(/Automatic unavailable/);
    expect(screen.queryByTestId(diffId + 'target')).toBeNull();
    await first.send(apiErrorResponse(503, 'UNAVAILABLE', 'History failed'));
    await screen.findByText(/History failed/);
    history.read = complete;
    await again();
    await choose('e-a1');
    await checkHistorical();
    history.read = () => apiErrorResponse(503, 'UNAVAILABLE', 'History failed');
    await again();
    await screen.findByText(/History failed/);
    expect(requests.filter(req => req.params.get('targetEbomRevisionId') === 'e-a1')).toHaveLength(2);
    expect(screen.queryByText(/새 원본 행입니다|new source line/i)).toBeNull();
    const retry = pendingReply();
    history.read = () => retry.response;
    const button = screen.getByTestId(diffId + 'reload');
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(button).toHaveFocus();
    expect(await screen.findByTestId(diffId + 'unordered')).toHaveTextContent(locale === 'en' ? /unconfirmed/ : /개정 순서/);
    expect(screen.queryByText(/새 원본 행입니다|new source line/i)).toBeNull();
    await retry.send(complete());
    await checkHistorical();
    expect(button).toHaveFocus();
    expect(screen.getByTestId(diffId + 'older')).toHaveTextContent(locale === 'en' ? /earlier revision/ : /이전 개정/);
  } finally {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
  }
});

it.each(['source', 'target', 'stale'])('withholds unsupported direction for %s history', async missing => {
  const { history, complete } = historicalComparison();
  renderGuardedMbom();
  await choose('e-a1');
  await checkHistorical();
  history.read = () => jsonResponse({
    scopeVersion: missing === 'stale' ? 9 : 10,
    items: missing === 'stale' ? choices.map(r => ({ ...r, sequenceNo: 4 - r.sequenceNo }))
      : choices.filter(r => r.revisionId !== (missing === 'source' ? 'e-b1' : 'e-a1')),
  });
  await again();
  expect(screen.queryByText(/새 원본 행입니다/)).toBeNull();
  expect(screen.queryByTestId(diffId + 'older')).toBeNull();
  history.read = complete;
  await again();
  await checkHistorical();
});

// History and the automatic comparison can settle in either order.
async function chooseInitialRevision(requests: MockRequest[], id: 'e-a1' | 'e-b1') {
  const picker = await waitFor(() => {
    const select = document.getElementById(diffId + 'target');
    if (!(select instanceof HTMLSelectElement)) throw new Error('Waiting for the mounted revision picker');
    const option = select.querySelector('option[value="' + id + '"]');
    expect(select).toBeEnabled();
    expect(option).toBeEnabled();
    const panel = select.closest('section');
    if (id === 'e-a1') {
      expect(panel).toHaveTextContent('Automatic unavailable');
    } else {
      expect(panel?.querySelector('[data-testid="pdm-mbom-source-diff-versions"]')).toHaveTextContent(/A\.1.*C\.1/);
    }
    return select;
  });
  expect(requests.some(req => req.method === 'GET' && req.pathname === BASE + '/boms/ebom-1/revisions')).toBe(true);
  expect(requests.some(req => req.method === 'GET' && req.pathname === BASE + '/boms/mbom-1/source-diff' &&
    req.params.toString() === 'mbomRevisionId=m-a1')).toBe(true);
  expect(picker.value).toBe('');
  expect(picker.querySelector(id === 'e-a1' ? 'option[value="e-b1"]' : 'option[value="e-a1"]')).toBeNull();
  await userEvent.selectOptions(picker, id);
}

it.each(['ko', 'en'])('keeps the explicit picker selection through partial history in %s', async locale => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  try {
    const { history, complete, requests } = historicalComparison();
    const explicit = () => requests.filter(req => req.pathname.endsWith('/source-diff') &&
      req.params.has('targetEbomRevisionId')).map(req => req.params.toString());
    const noWrites = () => expect(requests.filter(req => req.method !== 'GET')).toEqual([]);
    renderGuardedMbom();
    await chooseInitialRevision(requests, 'e-a1');
    await checkHistorical();
    noWrites();
    const picker = screen.getByTestId(diffId + 'target');
    const original = locale === 'en' ? 'A.1 (earlier than source)' : 'A.1 (원본보다 이전)';
    const unavailable = locale === 'en' ? 'e-a1 (unavailable in history)' : 'e-a1 (이력에서 확인 불가)';
    for (const items of [choices.slice(1), choices.slice(1, 2)]) {
      history.read = () => jsonResponse({ scopeVersion: 10, items });
      await again();
      await screen.findByTestId(diffId + 'unordered');
      expect(screen.getByTestId(diffId + 'entry-historical')).toBeVisible();
      expect(picker).toHaveValue('e-a1');
      expect(picker).toHaveDisplayValue(unavailable);
      expect(within(picker).getByRole('option', { name: unavailable, selected: true })).toBeDisabled();
      noWrites();
    }
    expect(explicit()).toEqual(Array(3).fill('mbomRevisionId=m-a1&targetEbomRevisionId=e-a1'));
    history.read = complete;
    await again();
    await checkHistorical();
    noWrites();
    expect(picker).toHaveValue('e-a1');
    expect(picker).toHaveDisplayValue(original);
    expect(picker.querySelectorAll('option[value="e-a1"]')).toHaveLength(1);
    expect(within(picker).getByRole('option', { name: original, selected: true })).toBeEnabled();
    history.read = () => jsonResponse({ scopeVersion: 10, items: choices.slice(1) });
    await again();
    await screen.findByTestId(diffId + 'unordered');
    noWrites();
    await choose('');
    expect(picker).toHaveValue('');
    expect(picker).toHaveDisplayValue(locale === 'en' ? 'Latest released revision' : '최신 발행본');
    expect(picker.querySelector('option[value="e-a1"]')).toBeNull();
    await screen.findByText(/Automatic unavailable/);
    expect(screen.queryByTestId(diffId + 'entry-historical')).toBeNull();
    expect(explicit()).toEqual(Array(5).fill('mbomRevisionId=m-a1&targetEbomRevisionId=e-a1'));
    noWrites();
  } finally {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
  }
});

it('ignores superseded history after choosing a newer target', async () => {
  const { history, complete } = historicalComparison();
  renderGuardedMbom();
  await choose('e-a1');
  await checkHistorical();
  const late = pendingReply();
  history.read = () => late.response;
  await again();
  await choose('e-c1');
  history.read = complete;
  await again();
  await screen.findByTestId(diffId + 'entry-recent');
  await late.send(jsonResponse({ scopeVersion: 9, items: choices.map(r => ({ ...r, sequenceNo: 4 - r.sequenceNo })) }));
  expect(screen.queryByTestId(diffId + 'older')).toBeNull();
  expect(screen.getByTestId(diffId + 'entry-recent')).toHaveTextContent('새 원본 행입니다');
});

async function mixedRefresh(first: 'tree' | 'root', denialFirst: boolean, dirty = true) {
  const late = pendingReply();
  let mixed = false;
  let waiting = false;
  const retry = pendingReply();
  const transient = () => apiErrorResponse(503, 'UNAVAILABLE', 'Partial refresh failed');
  const { server, writes, requests } = setup({ extra: req => {
    if (waiting && req.pathname.endsWith('/boms/mbom-1')) return retry.response;
    if (!mixed) return;
    const side = req.pathname.endsWith('/mbom-1/tree') ? 'tree' : req.pathname.endsWith('/parts/part-root') ? 'root' : null;
    if (!side) return;
    if (side !== first) return late.response;
    return denialFirst ? apiErrorResponse(403, 'FORBIDDEN') : transient();
  } });
  renderGuardedMbom();
  if (dirty) await editLocalNote();
  else await screen.findByTestId('bom-row-/m1');
  const valid = server.mbom;
  server.mbom = { ...valid, source: null, lineMappings: null };
  requests.length = 0;
  mixed = true;
  await reloadDetail();
  if (!denialFirst) {
    await screen.findAllByText(/Partial refresh failed/);
    expect(copyTextIfDirty()).toBe(dirty);
    expect(screen.queryByTestId('bom-add-line-btn')).toBeNull();
    expect(screen.queryByTestId('bom-save-btn')).toBeNull();
    expect(screen.queryByTestId('pdm-bom-new-iteration-btn')).toBeNull();
  }
  function copyTextIfDirty() {
    return (screen.queryByTestId('bom-past-draft') as HTMLTextAreaElement | null)?.value.includes(localNote) ?? false;
  }
  expect(requests.some(req => req.pathname.endsWith('/mbom-1/revisions'))).toBe(true);
  expect(requests.some(req => req.pathname.endsWith('/mbom-1/tree'))).toBe(true);
  expect(requests.some(req => req.pathname.endsWith('/parts/part-root'))).toBe(true);
  mixed = false;
  return { late, transient, server, valid, writes, holdRetry: () => {
    waiting = true;
    return () => {
      waiting = false;
      return retry.send(jsonResponse({ scopeVersion: 10, item: server.mbom }));
    };
  } };
}

it.each([
  ['tree', false, 403], ['root', false, 403], ['tree', false, 401], ['root', false, 401],
  ['tree', true, 403], ['root', true, 403],
] as const)('closes dirty page on mixed refresh first=%s denialFirst=%s status=%i', async (first, denialFirst, status) => {
  const { late, transient, server, valid, writes } = await mixedRefresh(first, denialFirst);
  if (!denialFirst) await late.send(apiErrorResponse(status, status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'));
  await screen.findByTestId('bom-error-state');
  if (denialFirst) await late.send(transient());
  for (const id of ['pdm-bom-list', 'pdm-bom-container', 'bom-row-/m1', 'bom-past-draft', 'bom-past-discard']) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
  server.mbom = valid;
  await userEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await screen.findByTestId('bom-row-/m1');
  expect(screen.queryByTestId('bom-past-draft')).toBeNull();
  expect(writes).toEqual([]);
});

it('retains authorized draft when a mixed refresh denial arrives after retry starts', async () => {
  const { late, server, valid, writes, holdRetry } = await mixedRefresh('tree', false);
  const resume = holdRetry();
  await reloadDetail();
  await late.send(apiErrorResponse(403, 'FORBIDDEN'));
  expect(copyText()).toContain(localNote);
  expect(screen.queryByTestId('bom-error-state')).toBeNull();
  await resume();
  await screen.findByTestId('mbom-source-unavailable');
  server.mbom = valid;
  await reloadDetail();
  expect(await screen.findByLabelText('비고')).toHaveValue(localNote);
  expect(writes).toEqual([]);
});

it('ignores a mixed refresh denial after leaving and reopening the same BOM', async () => {
  const { late, server, valid } = await mixedRefresh('root', false, false);
  await userEvent.selectOptions(screen.getByTestId('pdm-bom-usage-filter'), 'EBOM');
  await userEvent.click(await screen.findByTestId('pdm-bom-row-ebom-1'));
  await screen.findByTestId('bom-row-/e1');
  server.mbom = valid;
  await userEvent.selectOptions(screen.getByTestId('pdm-bom-usage-filter'), 'MBOM');
  await userEvent.click(await screen.findByTestId('pdm-bom-row-mbom-1'));
  await editLocalNote();
  await late.send(apiErrorResponse(403, 'FORBIDDEN'));
  expect(screen.getByLabelText('비고')).toHaveValue(localNote);
  expect(screen.queryByTestId('bom-error-state')).toBeNull();
});

describe('paired source review', () => {
  function paired(pinSecond = false, acceptSwitch = false) {
    const second = { ...SOURCE, ebomRevisionId: 'e-b1', revisionLabel: 'B' };
    const third = { ...SOURCE, ebomRevisionId: 'e-c1', revisionLabel: 'C' };
    const source = pinSecond ? second : SOURCE;
    const complete = () => jsonResponse({ scopeVersion: server.version, items: choices });
    const reads: { latest?: () => Response | Promise<Response>; history: () => Response | Promise<Response> } = { history: complete };
    const { writes, requests, server } = setup({
      mbom: { source, revision: makeRevision({ revisionId: 'm-a1', state: 'RELEASED' }) },
      extra: req => {
        if (acceptSwitch && req.method === 'POST' && req.pathname === BASE + '/boms/mbom-1/source-revisions') {
          const revision = makeRevision({ revisionId: 'm-b1', revisionLabel: 'B', state: 'IN_WORK' });
          server.version++;
          server.mbom = { ...server.mbom, revision, latestRevisionId: revision.revisionId, source: second };
          return jsonResponse({ scopeId: 'scope-1', scopeVersion: 11, result: server.mbom }, 201);
        }
        if (req.pathname.endsWith('/ebom-1/revisions')) return reads.history();
        if (!req.pathname.endsWith('/source-diff')) return;
        const id = req.params.get('targetEbomRevisionId');
        if (!id && reads.latest) return reads.latest();
        const target = id === 'e-a1' ? SOURCE : id === 'e-b1' ? second : third;
        return jsonResponse({ scopeVersion: server.version, item: {
          bomId: 'mbom-1', mbomRevisionId: server.mbom.revision.revisionId, source: server.mbom.source ?? source, target,
          status: 'NO_CHANGE', entries: [], sourceRootPartRevisionId: 'root-A', targetRootPartRevisionId: 'root-B',
        } satisfies MbomSourceDiff });
      },
    });
    renderGuardedMbom();
    const blocked = () => {
      expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(writes).toEqual([]);
    };
    return { reads, writes, requests, blocked, complete };
  }

  it.each(['en', 'ko'])('explains automatic E3 failure without losing explicit E2 in %s', async locale => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    try {
      const { reads, writes, requests, blocked } = paired();
      await choose('e-b1');
      await userEvent.click(await screen.findByTestId('mbom-switch-review'));
      expect(screen.getByTestId('mbom-switch-confirm')).toBeVisible();
      reads.latest = () => apiErrorResponse(404, 'NOT_FOUND', 'Missing latest');
      await again();
      expect(await screen.findByTestId(diffId + 'versions')).toHaveTextContent('B.1');
      expect(screen.getByTestId(diffId + 'target')).toHaveValue('e-b1');
      blocked();
      const panel = within(screen.getByTestId(diffId + 'panel'));
      const alert = await panel.findByRole('alert');
      expect(alert).toHaveTextContent(locale === 'en' ? /automatic comparison.*latest EBOM/i : /최신 EBOM.*자동 비교/);
      expect(panel.getAllByRole('alert')).toHaveLength(1);
      const retry = within(alert).getByRole('button', { name: locale === 'en' ? 'Compare again' : '다시 비교' });
      const start = requests.length;
      reads.latest = undefined;
      retry.focus();
      await userEvent.keyboard('{Enter}');
      expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
      expect(screen.getByTestId(diffId + 'target')).toHaveValue('e-b1');
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(screen.getByTestId(diffId + 'target')).toHaveFocus();
      expect(panel.queryByRole('alert')).toBeNull();
      expect(requests.slice(start).filter(r => r.pathname.endsWith('/source-diff')).map(r => r.params.get('targetEbomRevisionId'))).toEqual([null, 'e-b1']);
      expect(requests.slice(start).filter(r => r.pathname.endsWith('/ebom-1/revisions'))).toHaveLength(1);
      await userEvent.click(screen.getByTestId('mbom-switch-review'));
      expect(screen.getByTestId('mbom-switch-confirm')).toBeVisible();
      expect(writes).toEqual([]);
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it.each(['source', 'target', 'tie', 'stale', 'missing sequence'])('requires fresh later order after retry for %s', async problem => {
    const { reads, blocked, complete } = paired();
    await choose('e-b1');
    await userEvent.click(await screen.findByTestId('mbom-switch-review'));
    reads.latest = () => apiErrorResponse(404, 'NOT_FOUND');
    await again();
    const retry = await screen.findByTestId('mbom-automatic-retry');
    blocked();
    reads.latest = undefined;
    reads.history = () => jsonResponse({
      scopeVersion: problem === 'stale' ? 9 : 10,
      items: choices.filter((_, i) => !(problem === 'target' && i === 1 || problem === 'source' && i === 0))
        .map(row => row.revisionId !== 'e-b1' ? row : { ...row, sequenceNo:
          problem === 'tie' ? 1 : problem === 'missing sequence' ? undefined : row.sequenceNo }),
    });
    await userEvent.click(retry);
    await screen.findByTestId(diffId + 'versions');
    blocked();
    reads.history = complete;
    await again();
    expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
  });

  it.each(['ko', 'en'])('confirms recovered explicit E2 once in %s', async locale => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    try {
      const { reads, writes, requests, blocked, complete } = paired(false, true);
      await chooseInitialRevision(requests, 'e-b1');
      await userEvent.click(await screen.findByTestId('mbom-switch-review'));
      expect(screen.getByTestId('mbom-switch-confirm')).toBeVisible();
      const picker = screen.getByTestId(diffId + 'target');
      reads.history = () => jsonResponse({ scopeVersion: 10, items: [choices[0], choices[2]] });
      await again();
      expect(await within(picker).findByRole('option', { selected: true, name: /e-b1/ })).toBeDisabled();
      expect(picker).toHaveValue('e-b1');
      expect(await screen.findByTestId(diffId + 'versions')).toHaveTextContent('B.1');
      blocked();

      reads.history = complete;
      await again();
      const review = await screen.findByTestId('mbom-switch-review');
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(picker).toHaveValue('e-b1');
      expect(picker.querySelectorAll('option[value="e-b1"]')).toHaveLength(1);
      expect(within(picker).getByRole('option', { selected: true, name: 'B.1' })).toBeEnabled();
      expect(within(picker).getByRole('option', { name: 'C.1' })).toBeEnabled();
      expect(requests.filter(req => req.pathname.endsWith('/source-diff') && req.params.has('targetEbomRevisionId'))
        .map(req => req.params.toString())).toEqual(Array(3).fill('mbomRevisionId=m-a1&targetEbomRevisionId=e-b1'));
      await userEvent.click(review);
      const summary = screen.getByTestId('mbom-switch-summary');
      expect(summary).toHaveTextContent('MBOM m-a1');
      expect(summary).toHaveTextContent('EBOM A.1 (e-a1) → B.1 (e-b1)');
      expect(summary).toHaveTextContent('root-A → root-B');
      expect(writes).toEqual([]);
      await userEvent.click(screen.getByTestId('mbom-switch-confirm'));
      await waitFor(() => expect(screen.getByTestId(diffId + 'versions')).toHaveTextContent(/B\.1.*C\.1/));
      expect(requests.some(req => req.method === 'GET' && req.pathname === BASE + '/boms/mbom-1/source-diff' &&
        req.params.toString() === 'mbomRevisionId=m-b1')).toBe(true);
      expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
      expect(writes).toHaveLength(1);
      expect(writes[0].method).toBe('POST');
      expect(writes[0].pathname).toBe(BASE + '/boms/mbom-1/source-revisions');
      expect(writes[0].headers.get('If-Match')).toBe('"10"');
      expect(writes[0].body).toEqual({ mbomRevisionId: 'm-a1', sourceEbomRevisionId: 'e-a1',
        targetEbomRevisionId: 'e-b1', acknowledgeLostLinks: false });
    } finally {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    }
  });

  it('keeps newer E2 selected but blocks review until the exact history returns', async () => {
    const { reads, blocked, complete, requests, writes } = paired();
    await choose('e-b1');
    await userEvent.click(await screen.findByTestId('mbom-switch-review'));
    expect(screen.getByTestId('mbom-switch-confirm')).toBeVisible();
    const picker = screen.getByTestId(diffId + 'target');
    const explicit = () => requests.filter(req => req.pathname.endsWith('/source-diff') &&
      req.params.has('targetEbomRevisionId')).map(req => req.params.toString());
    const query = 'mbomRevisionId=m-a1&targetEbomRevisionId=e-b1';
    for (const items of [[choices[0], choices[2]], [choices[0]]]) {
      reads.history = () => jsonResponse({ scopeVersion: 10, items });
      await again();
      const missing = await within(picker).findByRole('option', { selected: true, name: /e-b1 .*이력에서 확인 불가/ });
      expect(missing).toBeDisabled();
      expect(picker).toHaveValue('e-b1');
      expect(picker).toHaveDisplayValue('e-b1 (이력에서 확인 불가)');
      expect(await screen.findByTestId(diffId + 'versions')).toHaveTextContent('B.1');
      blocked();
    }
    expect(explicit()).toEqual([query, query, query]);
    reads.history = complete;
    await again();
    expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
    expect(picker).toHaveValue('e-b1');
    expect(picker.querySelectorAll('option[value="e-b1"]')).toHaveLength(1);
    expect(within(picker).getByRole('option', { selected: true, name: 'B.1' })).toBeEnabled();
    expect(explicit()).toEqual([query, query, query, query]);
    reads.history = () => jsonResponse({ scopeVersion: 10, items: [choices[0]] });
    await again();
    await within(picker).findByRole('option', { selected: true, name: /e-b1/ });
    blocked();
    reads.history = () => apiErrorResponse(403, 'FORBIDDEN');
    await again();
    await screen.findByTestId('bom-error-state');
    expect(screen.queryByTestId(diffId + 'target')).toBeNull();
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    expect(writes).toEqual([]);
  });

  it('keeps equal historical E1 read-only until deliberate newer E3 selection', async () => {
    const { reads, blocked, complete } = paired(true);
    await choose('e-a1');
    await screen.findByTestId(diffId + 'older');
    blocked();
    reads.history = () => apiErrorResponse(503, 'UNAVAILABLE');
    await again();
    await screen.findByTestId('mbom-history-retry');
    blocked();
    const delayed = pendingReply();
    reads.history = () => delayed.response;
    await again();
    await screen.findByTestId(diffId + 'versions');
    blocked();
    await delayed.send(complete());
    await screen.findByTestId(diffId + 'older');
    blocked();
    await choose('e-c1');
    expect(await screen.findByTestId('mbom-switch-review')).toBeEnabled();
  });

  it('clears the open review on current automatic denial', async () => {
    const { reads, blocked } = paired();
    await choose('e-b1');
    await userEvent.click(await screen.findByTestId('mbom-switch-review'));
    reads.latest = () => apiErrorResponse(403, 'FORBIDDEN');
    await again();
    await screen.findByTestId('bom-error-state');
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    blocked();
  });
});
