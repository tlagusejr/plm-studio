import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CadComparison, CadComparisonGroup, LifecycleState } from '../../src/api/types';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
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
  makeTreeNode,
  renderWithProviders,
  TestBomView,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const COMPARE = `${BASE}/boms/bom-1/cad-comparison`;
const CSV = 'Part Number,Quantity,Unit,Material\n00-10,2,EA,Steel\nP-2001,1.50,EA,Brass\n';

const groups: CadComparisonGroup[] = [
  { partNumber: '00-10', status: 'CAD_ONLY', cad: [{ rowNumber: 2, quantity: '2', unit: 'EA' }], ebom: [] },
  {
    partNumber: 'P-2001',
    status: 'QUANTITY_DIFFERENCE',
    cad: [{ rowNumber: 3, quantity: '1.50', unit: 'EA' }],
    ebom: [{ lineKey: 'k1', quantity: '1', unit: 'EA' }],
  },
  {
    partNumber: 'P-MATCH',
    status: 'MATCH',
    cad: [{ rowNumber: 4, quantity: '1', unit: null }],
    ebom: [{ lineKey: 'k2', quantity: '1', unit: 'EA' }],
  },
];

const comparison = (overrides: Partial<CadComparison> = {}): CadComparison => ({
  bomId: 'bom-1',
  bomRevisionId: 'bom-rev-2',
  rows: groups,
  ...overrides,
});

const answer = (item = comparison(), scopeVersion = 5) => jsonResponse({ scopeVersion, item });

function install(
  respond: (req: MockRequest) => Response | Promise<Response> = () => answer(),
  options: { role?: 'MANAGER' | 'VIEWER'; usage?: 'EBOM' | 'MBOM'; state?: LifecycleState; version?: () => number; failDetail?: () => boolean } = {},
) {
  const { role = 'MANAGER', usage = 'EBOM', state = 'IN_WORK', version = () => 5, failDetail = () => false } = options;
  const requests: MockRequest[] = [];
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const line = makeLine({ lineKey: 'k1' });
  const first = makeRevision({ revisionId: 'bom-rev-1', state: 'RELEASED' });
  const second = makeRevision({ revisionId: 'bom-rev-2', iteration: 2, sequenceNo: 2, state });
  const detailOf = (revision = second) =>
    makeBomDetail({
      id: 'bom-1',
      usage,
      rootPartId: root.id,
      rootPartNumber: root.number,
      rootPartRevisionId: 'rev-root',
      lines: [line],
      revision,
      latestRevisionId: second.revisionId,
    });
  installMockFetch((req) => {
    requests.push(req);
    const scopeVersion = version();
    const selected = req.params.get('revisionId') === first.revisionId ? first : second;
    if (req.pathname === COMPARE) return respond(req);
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: role })] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion, items: [detailOf()] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion, items: [second, first] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion, item: makeBomTree({ nodes: [makeTreeNode({ path: ['k1'], line })] }) });
    }
    if (req.pathname === `${BASE}/boms/bom-1` && failDetail()) return apiErrorResponse(503, 'SERVICE_UNAVAILABLE');
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion, item: detailOf(selected) });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion, item: root });
    return undefined;
  });
  return {
    sent: () => requests.filter((req) => req.pathname === COMPARE),
    writes: () => requests.filter((req) => req.method !== 'GET' && req.pathname !== COMPARE),
  };
}

const csv = (text: BlobPart = CSV, name = 'cad.csv') => new File([text], name, { type: 'text/csv' });

async function openModal(search = '') {
  const user = userEvent.setup({ applyAccept: false });
  const view = renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
    entries: [`/pdm/bom?scope=scope-1&bom=bom-1${search}`],
    login: 'pm',
  });
  const trigger = await screen.findByTestId('pdm-bom-cad-compare-btn');
  await waitFor(() => expect(trigger).toBeEnabled());
  await user.click(trigger);
  return { ...view, user, trigger };
}

type User = ReturnType<typeof userEvent.setup>;

async function chooseFile(user: User, file = csv()) {
  await user.upload(screen.getByTestId('cad-compare-file-input'), file);
}

async function compare(user: User) {
  await chooseFile(user);
  await user.click(await screen.findByTestId('cad-compare-run'));
}

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('CAD list comparison', () => {
  it('sends exactly the normalized rows for the displayed revision and saved version, without any write', async () => {
    const server = install();
    const { user } = await openModal();
    const modal = screen.getByTestId('cad-compare-modal');
    expect(within(modal).getByTestId('cad-compare-target')).toHaveTextContent('ACT-100');
    expect(within(modal).getByTestId('cad-compare-target')).toHaveTextContent('A.1.2 · 작성 중');

    await chooseFile(user);
    expect(await screen.findByTestId('cad-compare-partNumber')).toHaveValue('0');
    expect(screen.getByTestId('cad-compare-quantity')).toHaveValue('1');
    expect(screen.getByTestId('cad-compare-unit')).toHaveValue('2');
    expect(screen.getByTestId('cad-compare-preview')).toHaveTextContent('Brass');
    expect(server.sent()).toHaveLength(0);

    await user.click(screen.getByTestId('cad-compare-run'));
    await screen.findByTestId('cad-compare-result');

    expect(server.sent()).toHaveLength(1);
    const [request] = server.sent();
    expect(request.method).toBe('POST');
    expect(request.ifMatch).toBe('"5"');
    expect(request.body).toEqual({
      bomRevisionId: 'bom-rev-2',
      rows: [
        { rowNumber: 2, partNumber: '00-10', quantity: '2', unit: 'EA' },
        { rowNumber: 3, partNumber: 'P-2001', quantity: '1.50', unit: 'EA' },
      ],
    });
    expect(request.bodyText).not.toContain('Brass');
    expect(request.bodyText).not.toContain('cad.csv');
    expect(server.writes()).toEqual([]);
  });

  it('lets a viewer compare a released historical revision by its own ID', async () => {
    const server = install(() => answer(comparison({ bomRevisionId: 'bom-rev-1' })), { role: 'VIEWER' });
    const { user } = await openModal('&bomRev=bom-rev-1');
    expect(screen.getByTestId('cad-compare-target')).toHaveTextContent('과거 개정');
    await compare(user);
    await screen.findByTestId('cad-compare-result');
    expect(server.sent()[0].body.bomRevisionId).toBe('bom-rev-1');
  });

  it('is not offered for a manufacturing BOM', async () => {
    install(undefined, { usage: 'MBOM' });
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
    await screen.findByTestId('pdm-bom-export-btn');
    expect(screen.queryByTestId('pdm-bom-cad-compare-btn')).not.toBeInTheDocument();
  });

  it('explains why an unsaved draft blocks comparison and keeps the draft', async () => {
    install();
    const user = userEvent.setup();
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
    const trigger = await screen.findByTestId('pdm-bom-cad-compare-btn');
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.type(screen.getByTestId('bom-qty-/k1'), '7');
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAccessibleDescription(/저장하지 않은 초안/);
    await user.click(trigger);
    expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('17');
  });

  it('shows counts, filters, source references and the missing unit caution', async () => {
    install();
    const { user } = await openModal();
    await compare(user);

    expect(await screen.findByTestId('cad-compare-summary')).toHaveTextContent('품번 3개: 차이 2개, 일치 1개');
    expect(screen.getByTestId('cad-compare-unit-caution')).toHaveTextContent('품번 1개');
    const shown = () => screen.getAllByTestId('cad-compare-group').map((group) => group.dataset.status);
    expect(shown()).toEqual(['CAD_ONLY', 'QUANTITY_DIFFERENCE']);
    const quantity = screen.getAllByTestId('cad-compare-group')[1];
    expect(quantity).toHaveTextContent('3행');
    expect(quantity).toHaveTextContent('1.50 EA');
    expect(quantity).toHaveTextContent('순서 10');

    await user.click(screen.getByTestId('cad-compare-filter-MATCH'));
    expect(screen.getByTestId('cad-compare-filter-MATCH')).toHaveAttribute('aria-pressed', 'true');
    expect(shown()).toEqual(['MATCH']);
    expect(screen.getByTestId('cad-compare-group')).toHaveTextContent('단위 확인 안 함');

    await user.type(screen.getByTestId('cad-compare-search'), 'nothing');
    expect(screen.getByText('조건에 맞는 품번이 없습니다.')).toBeInTheDocument();
    await user.click(screen.getByTestId('cad-compare-show-all'));
    expect(shown()).toHaveLength(3);
  });

  it('keeps every duplicate row and renders long groups in steps', async () => {
    const cad = Array.from({ length: 45 }, (_, index) => ({ rowNumber: index + 2, quantity: '1', unit: 'EA' }));
    install(() => answer(comparison({
      rows: [{ partNumber: 'P-DUP', status: 'DUPLICATE', cad, ebom: [{ lineKey: 'k1', quantity: '45', unit: 'EA' }] }],
    })));
    const { user } = await openModal();
    await compare(user);

    const rows = await screen.findByRole('list', { name: 'CAD 목록' });
    expect(within(rows).getAllByRole('listitem')).toHaveLength(20);
    expect(screen.getByTestId('cad-compare-group')).toHaveTextContent('비교하거나 합산하지 않았습니다');
    await user.click(screen.getByTestId('cad-compare-more-rows'));
    await user.click(screen.getByTestId('cad-compare-more-rows'));
    expect(within(rows).getAllByRole('listitem')).toHaveLength(45);
    expect(screen.queryByTestId('cad-compare-more-rows')).not.toBeInTheDocument();
  });

  it.each([
    ['an unsupported type', () => csv(CSV, 'cad.xlsx'), /\.csv, \.tsv, \.txt/],
    ['a file over 2 MiB', () => csv(new Uint8Array(2 * 1024 * 1024 + 1)), /2MiB보다 큽니다/],
    ['invalid UTF-8', () => csv(new Uint8Array([0x50, 0xff, 0xfe, 0x0a])), /UTF-8 파일이 아닙니다/],
  ])('rejects %s without a request', async (_name, file, message) => {
    const server = install();
    const { user } = await openModal();
    await chooseFile(user, file());
    expect(await screen.findByTestId('cad-compare-problem')).toHaveTextContent(message);
    expect(screen.queryByTestId('cad-compare-run')).not.toBeInTheDocument();
    expect(server.sent()).toEqual([]);
  });

  it('accepts a UTF-8 byte order mark and keeps Korean text', async () => {
    install();
    const { user } = await openModal();
    await chooseFile(user, csv(`\uFEFF${CSV.replace('Brass', '황동')}`));
    expect(await screen.findByTestId('cad-compare-preview')).toHaveTextContent('황동');
    expect(screen.getByTestId('cad-compare-partNumber')).toHaveValue('0');
  });

  it('points to the source row of a bad quantity and sends nothing', async () => {
    const server = install();
    const { user } = await openModal();
    await chooseFile(user, csv('Part Number,Quantity\nP-1,1\nP-2,-3\n'));
    await user.click(await screen.findByTestId('cad-compare-run'));
    expect(await screen.findByTestId('cad-compare-problem')).toHaveTextContent('3행: 수량은 0보다 큰');
    expect(server.sent()).toEqual([]);
  });

  it('ignores a slower read of a previously chosen file', async () => {
    const readers: FileReader[] = [];
    vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) {
      readers.push(this);
    });
    vi.spyOn(FileReader.prototype, 'abort').mockImplementation(() => undefined);
    const finish = (reader: FileReader, text: string) => act(() => {
      Object.defineProperty(reader, 'result', { value: new TextEncoder().encode(text).buffer });
      reader.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
    });
    install();
    const { user } = await openModal();
    await chooseFile(user, csv(CSV, 'old.csv'));
    await chooseFile(user, csv(CSV, 'new.csv'));
    await finish(readers[1], CSV.replace('Brass', 'NEW'));
    await finish(readers[0], CSV.replace('Brass', 'OLD'));
    expect(screen.getByTestId('cad-compare-file-name')).toHaveTextContent('new.csv');
    expect(screen.getByTestId('cad-compare-preview')).toHaveTextContent('NEW');
    expect(screen.getByTestId('cad-compare-preview')).not.toHaveTextContent('OLD');
  });

  it.each(['file', 'column'])('drops a pending response after the %s selection changes', async (change) => {
    const late = deferred();
    const server = install(() => late.promise);
    const { user } = await openModal();
    await compare(user);
    await waitFor(() => expect(server.sent()).toHaveLength(1));

    if (change === 'file') await chooseFile(user, csv(CSV, 'next.csv'));
    else await user.selectOptions(screen.getByTestId('cad-compare-unit'), '-1');
    expect(server.sent()[0].signal?.aborted).toBe(true);
    late.resolve(answer());
    await settle();
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
    expect(server.sent()).toHaveLength(1);
  });

  it('clears a shown result when a column changes and sends a null unit next time', async () => {
    const server = install();
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-result');
    await user.selectOptions(screen.getByTestId('cad-compare-unit'), '-1');
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('cad-compare-run'));
    await screen.findByTestId('cad-compare-result');
    expect(server.sent()[1].body.rows.map((row: { unit: string | null }) => row.unit)).toEqual([null, null]);
  });

  it('closes, returns focus to the entry and starts clean when opened again', async () => {
    const late = deferred();
    const server = install(() => late.promise);
    const { user, trigger } = await openModal();
    await compare(user);
    await waitFor(() => expect(server.sent()).toHaveLength(1));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(server.sent()[0].signal?.aborted).toBe(true);

    late.resolve(answer());
    await settle();
    await user.click(trigger);
    expect(screen.getByTestId('cad-compare-file-name')).toHaveTextContent('선택한 파일이 없습니다.');
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
  });

  it('discards the comparison when another revision is shown', async () => {
    const late = deferred();
    const server = install(() => late.promise);
    const { user } = await openModal();
    await compare(user);
    await waitFor(() => expect(server.sent()).toHaveLength(1));
    fireEvent.change(screen.getByTestId('pdm-bom-revision-select'), { target: { value: 'bom-rev-1' } });
    await waitFor(() => expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument());
    late.resolve(answer());
    await settle();
    expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument();
    expect(server.sent()[0].signal?.aborted).toBe(true);
  });

  it.each([401, 403])('removes the BOM and the comparison after HTTP %i', async (status) => {
    install(() => apiErrorResponse(status, status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'));
    const { user } = await openModal();
    await compare(user);
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('BOM을 읽을 권한이 없습니다');
    expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-container')).not.toBeInTheDocument();
  });

  it('keeps the file after a failure and retries only on request', async () => {
    let fail = true;
    const server = install(() => (fail ? apiErrorResponse(503, 'SERVICE_UNAVAILABLE') : answer()));
    const { user } = await openModal();
    await compare(user);
    expect(await screen.findByTestId('cad-compare-failure')).toHaveTextContent('비교하지 못했습니다');
    await waitFor(() => expect(screen.getByTestId('cad-compare-outcome')).toHaveFocus());
    expect(server.sent()).toHaveLength(1);
    fail = false;
    await user.click(screen.getByTestId('cad-compare-retry'));
    await screen.findByTestId('cad-compare-result');
    expect(server.sent()).toHaveLength(2);
    expect(server.sent()[1].body).toEqual(server.sent()[0].body);
  });

  it.each([
    ['ko', 'INVALID_FORMAT', 'quantity', 'CAD 4행: 수량은 정수부 18자리, 소수부 9자리 이하의 10진수입니다.', /^4행: 수량은 0보다 큰 10진수여야 합니다/],
    ['en', 'REQUIRED', 'partNumber', 'CAD 4행: 품번이 없습니다.', /^Row 4: The part number is empty/],
    ['ko', 'DUPLICATE_VALUE', 'rowNumber', 'CAD 4행: 행 번호가 중복됐습니다.', /^4행: 행 번호가 중복됐습니다\.$/],
  ])('maps a zero-based server row to the file row once (%s, %s)', async (locale, code, field, message, expected) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    install(() => apiErrorResponse(400, 'INVALID_INPUT', message, [{ code, field: `rows[1].${field}`, message }]));
    const { user } = await openModal();
    // The blank line makes the second request row the fourth file row.
    await chooseFile(user, csv('Part Number,Quantity\nP-1,1\n\nP-2,2\n'));
    await user.click(await screen.findByTestId('cad-compare-run'));
    const failure = await screen.findByTestId('cad-compare-failure');
    expect(within(failure).getByRole('listitem').textContent).toMatch(expected);
  });

  it.each([
    ['another revision', () => answer(comparison({ bomRevisionId: 'bom-rev-9' }))],
    ['another scope version', () => answer(comparison(), 6)],
  ])('does not show a response for %s', async (_name, respond) => {
    install(respond);
    const { user } = await openModal();
    await compare(user);
    expect(await screen.findByTestId('cad-compare-failure')).toHaveTextContent('선택한 BOM 개정과 맞지 않아');
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
  });

  it('keeps the file after a stale version and compares again only after a reload and a new request', async () => {
    let version = 5;
    const server = install(
      (req) => (req.ifMatch === `"${version}"` ? answer(comparison(), version) : apiErrorResponse(409, 'STALE_VERSION')),
      { version: () => version },
    );
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-result');

    version = 6;
    await user.click(screen.getByTestId('cad-compare-run'));
    expect(await screen.findByTestId('cad-compare-stale')).toHaveTextContent('v5');
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cad-compare-retry')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('cad-compare-reload'));
    expect(await screen.findByTestId('cad-compare-outdated')).toBeInTheDocument();
    expect(screen.queryByTestId('cad-compare-stale')).not.toBeInTheDocument();
    expect(screen.getByTestId('cad-compare-file-name')).toHaveTextContent('cad.csv');
    await settle();
    expect(server.sent().map((req) => req.ifMatch)).toEqual(['"5"', '"5"']);

    await user.click(screen.getByTestId('cad-compare-run'));
    await screen.findByTestId('cad-compare-result');
    expect(server.sent().map((req) => req.ifMatch)).toEqual(['"5"', '"5"', '"6"']);
    expect(server.sent()[2].body.bomRevisionId).toBe('bom-rev-2');
    expect(server.writes()).toEqual([]);
  });

  it('blocks comparison while the saved version cannot be reloaded', async () => {
    let failReload = false;
    const server = install(
      () => apiErrorResponse(409, 'STALE_VERSION'),
      { failDetail: () => failReload },
    );
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-stale');
    failReload = true;
    await user.click(screen.getByTestId('cad-compare-reload'));
    await waitFor(() => expect(screen.getByTestId('cad-compare-stale')).toHaveTextContent('BOM을 다시 조회하지 못했습니다'));
    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
    expect(server.sent()).toHaveLength(1);
  });
});

describe('CAD list comparison in English', () => {
  it('localizes the entry, guidance, problems and results', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    install(undefined, { state: 'RELEASED' });
    const { user, trigger } = await openModal();
    expect(trigger).toHaveTextContent('Compare CAD list');
    const modal = screen.getByRole('dialog', { name: 'Compare CAD parts list with EBOM' });
    expect(modal).toHaveAttribute('lang', 'en');
    expect(within(modal).getByRole('button', { name: 'Close comparison' })).toBeInTheDocument();
    expect(screen.getByTestId('cad-compare-target')).toHaveTextContent('Released');

    await chooseFile(user, csv('Part Number,Quantity\nP-1,1e3\n'));
    await user.click(await screen.findByTestId('cad-compare-run'));
    expect(await screen.findByTestId('cad-compare-problem')).toHaveTextContent('Row 2: The quantity must be a decimal');

    await compare(user);
    expect(await screen.findByTestId('cad-compare-summary')).toHaveTextContent('3 part numbers: 2 with differences, 1 matching');
    expect(screen.getByTestId('cad-compare-unit-caution')).toHaveTextContent('compared by quantity only');
    expect(screen.getByRole('button', { name: /Only in CAD 1/ })).toBeInTheDocument();
    expect(modal.textContent).not.toMatch(/비교|행|단위/);
  });

  it('localizes access loss', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    install(() => apiErrorResponse(403, 'FORBIDDEN'));
    const { user } = await openModal();
    await compare(user);
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('You do not have permission to read this BOM');
  });
});
