import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { CadComparison, CadComparisonEbomLine, CadComparisonGroup, LifecycleState } from '../../src/api/types';
import { useSession } from '../../src/context/SessionContext';
import { CadComparisonModal } from '../../src/features/pdm/bom/CadComparisonModal';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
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
  TestBomView,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const COMPARE = `${BASE}/boms/bom-1/cad-comparison`;
const CSV = 'Part Number,Quantity,Unit,Material\n00-10,2,EA,Steel\nP-2001,1.50,EA,Brass\n';

const ebomRow = (overrides: Partial<CadComparisonEbomLine> = {}): CadComparisonEbomLine => ({
  lineKey: 'k1',
  sortNo: 10,
  partNumber: 'P-2001',
  childPartRevisionId: 'rev-child-a1',
  childPartRevisionLabel: 'A.1',
  childPartIteration: 1,
  quantity: '1',
  unit: 'EA',
  note: null,
  ...overrides,
});

const groups: CadComparisonGroup[] = [
  { partNumber: '00-10', status: 'CAD_ONLY', cad: [{ rowNumber: 2, partNumber: '00-10', quantity: '2', unit: 'EA' }], ebom: [] },
  {
    partNumber: 'P-2001',
    status: 'QUANTITY_DIFFERENCE',
    cad: [{ rowNumber: 3, partNumber: 'P-2001', quantity: '1.50', unit: 'EA' }],
    ebom: [ebomRow()],
  },
  {
    partNumber: 'P-MATCH',
    status: 'MATCH',
    cad: [{ rowNumber: 4, partNumber: 'p-match', quantity: '1', unit: null }],
    ebom: [ebomRow({ lineKey: 'k2', sortNo: 20, partNumber: 'P-MATCH' })],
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
  options: { role?: 'MANAGER' | 'VIEWER'; usage?: 'EBOM' | 'MBOM'; state?: LifecycleState; version?: () => number; failDetail?: () => boolean; superseded?: () => boolean; onDetail?: (req: MockRequest) => Response | Promise<Response> | undefined } = {},
) {
  const { role = 'MANAGER', usage = 'EBOM', state = 'IN_WORK', version = () => 5, failDetail = () => false, superseded = () => false, onDetail } = options;
  const requests: MockRequest[] = [];
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const line = makeLine({ lineKey: 'k1' });
  const first = makeRevision({ revisionId: 'bom-rev-1', state: 'RELEASED' });
  const second = makeRevision({ revisionId: 'bom-rev-2', iteration: 2, sequenceNo: 2, state });
  /** 비교하는 사이 다른 사람이 만든 최신 개정. 개정을 지정하지 않은 조회에만 나온다. */
  const third = makeRevision({ revisionId: 'bom-rev-3', iteration: 3, sequenceNo: 3 });
  const detailOf = (revision = second) =>
    makeBomDetail({
      id: 'bom-1',
      usage,
      rootPartId: root.id,
      rootPartNumber: root.number,
      rootPartRevisionId: 'rev-root',
      lines: [line],
      revision,
      latestRevisionId: superseded() ? third.revisionId : second.revisionId,
    });
  installMockFetch((req) => {
    requests.push(req);
    const scopeVersion = version();
    const wanted = req.params.get('revisionId');
    const selected = wanted === first.revisionId ? first : wanted === third.revisionId || (!wanted && superseded()) ? third : second;
    if (req.pathname === COMPARE) return respond(req);
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: role })] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion, items: [detailOf()] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion, items: [second, first] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion, item: bomTreeOf(detailOf(selected)) });
    }
    if (req.pathname === `${BASE}/boms/bom-1` && failDetail()) return apiErrorResponse(503, 'SERVICE_UNAVAILABLE');
    const custom = req.pathname === `${BASE}/boms/bom-1` ? onDetail?.(req) : undefined;
    if (custom) return custom;
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion, item: detailOf(selected) });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion, item: root });
    return undefined;
  });
  return {
    sent: () => requests.filter((req) => req.pathname === COMPARE),
    details: () => requests.filter((req) => req.pathname === `${BASE}/boms/bom-1`),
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
    const cad = Array.from({ length: 45 }, (_, index) => ({ rowNumber: index + 2, partNumber: 'P-DUP', quantity: '1', unit: 'EA' }));
    install(() => answer(comparison({
      rows: [{ partNumber: 'P-DUP', status: 'DUPLICATE', cad, ebom: [ebomRow({ partNumber: 'P-DUP', quantity: '45' })] }],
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

  it('leaves the focus where the user moved it while comparing', async () => {
    const late = deferred();
    const server = install(() => late.promise);
    const { user } = await openModal();
    await compare(user);
    await waitFor(() => expect(server.sent()).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('cad-compare-outcome')).toHaveFocus());
    const fileButton = screen.getByTestId('cad-compare-file-btn');
    act(() => fileButton.focus());
    late.resolve(apiErrorResponse(503, 'SERVICE_UNAVAILABLE'));
    await screen.findByTestId('cad-compare-failure');
    await settle();
    expect(fileButton).toHaveFocus();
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

    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
    await user.click(screen.getByTestId('cad-compare-refresh'));
    expect(await screen.findByTestId('cad-compare-outdated')).toHaveTextContent('v6');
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
    await user.click(screen.getByTestId('cad-compare-refresh'));
    expect(await screen.findByTestId('cad-compare-refresh-failed')).toHaveTextContent('다시 조회하지 못했습니다');
    expect(screen.getByTestId('cad-compare-file-name')).toHaveTextContent('cad.csv');
    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
    expect(server.sent()).toHaveLength(1);
  });
});

describe('CAD column positions and roles', () => {
  // 15 columns: blank and repeated headings, with the mapped ones at 12 and 15.
  const headings = ['Item', '', 'Note', 'Note', '', 'F', 'G', 'H', 'I', 'J', 'K', 'Part Number', 'M', 'N', 'Qty'];
  const wide = csv([headings, headings.map((_, index) => (index === 11 ? 'P-1' : index === 14 ? '2' : `c${index + 1}`))]
    .map((cells) => cells.join(',')).join('\n'));

  it.each([
    ['ko', '2열: 제목 없음', '12열: Part Number', ['품번', '수량', '단위'], '표시하지 않은 열: 11, 13–14', '(품번 열로 선택됨)'],
    ['en', 'Column 2: Untitled', 'Column 12: Part Number', ['Part number', 'Quantity', 'Unit'], 'Columns not shown: 11, 13–14', '(selected as Part number)'],
  ] as const)('keeps file positions and names every role in text (%s)', async (locale, blank, mapped, roles, omitted, used) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    install();
    const { user } = await openModal();
    await chooseFile(user, wide);

    const select = await screen.findByTestId('cad-compare-partNumber');
    expect(select).toHaveValue('11');
    const options = within(select).getAllByRole('option').map((option) => option.textContent);
    expect(options).toContain(blank);
    expect(options).toContain(mapped);
    expect(new Set(options).size).toBe(options.length);
    const quantityOptions = within(screen.getByTestId('cad-compare-quantity')).getAllByRole('option');
    expect(quantityOptions.find((option) => option.getAttribute('value') === '11')).toHaveTextContent(used);

    const preview = screen.getByTestId('cad-compare-preview');
    const shown = within(preview).getAllByTestId(/^cad-compare-preview-column-/).map((cell) => cell.dataset.testid);
    expect(shown).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15].map((column) => `cad-compare-preview-column-${column}`));
    expect(screen.getByTestId('cad-compare-preview-column-12')).toHaveTextContent(roles[0]);
    expect(screen.getByTestId('cad-compare-preview-column-15')).toHaveTextContent(roles[1]);
    expect(screen.getByTestId('cad-compare-preview-omitted')).toHaveTextContent(omitted);
    expect(within(preview).getByRole('region')).toHaveAttribute('tabindex', '0');

    await user.selectOptions(screen.getByTestId('cad-compare-unit'), '12');
    expect(screen.getByTestId('cad-compare-preview-column-13')).toHaveTextContent(roles[2]);
    await user.selectOptions(screen.getByTestId('cad-compare-quantity'), '2');
    expect(screen.getAllByTestId('cad-compare-role-quantity')).toHaveLength(1);
    expect(screen.getByTestId('cad-compare-preview-column-3')).toHaveTextContent(roles[1]);
    expect(screen.queryByTestId('cad-compare-preview-column-15')).not.toBeInTheDocument();
    expect(screen.getByTestId('cad-compare-roles')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('cad-compare-roles')).toHaveTextContent(locale === 'ko' ? '수량: 3열: Note' : 'Quantity: Column 3: Note');
  });

  it('shows both roles when one column is chosen twice and refuses to compare', async () => {
    const server = install();
    const { user } = await openModal();
    await chooseFile(user);
    await user.selectOptions(await screen.findByTestId('cad-compare-unit'), '1');
    const column = screen.getByTestId('cad-compare-preview-column-2');
    expect(within(column).getByTestId('cad-compare-role-quantity')).toHaveTextContent('수량');
    expect(within(column).getByTestId('cad-compare-role-unit')).toHaveTextContent('단위');
    await user.click(screen.getByTestId('cad-compare-run'));
    expect(await screen.findByTestId('cad-compare-problem')).toBeInTheDocument();
    expect(server.sent()).toEqual([]);
  });
});

describe('CAD comparison source rows', () => {
  const duplicate = (ebom: CadComparisonEbomLine[]): CadComparisonGroup => ({
    partNumber: 'P-2001',
    status: 'DUPLICATE',
    cad: [
      { rowNumber: 2, partNumber: 'p-2001', quantity: '1', unit: 'EA' },
      { rowNumber: 7, partNumber: 'P-2001', quantity: '1', unit: 'EA' },
    ],
    ebom,
  });

  it.each([
    ['ko', 'CAD 목록', ['2행', '원문 품번: p-2001'], ['순서 10', '행 ID: line-a', '하위 품목 개정: A.1', '비고: 왼쪽']],
    ['en', 'CAD list', ['Row 2', 'Original part number: p-2001'], ['Order 10', 'Line ID: line-a', 'Child part revision: A.1', 'Note: 왼쪽']],
  ] as const)('tells equal occurrences apart and keeps each one (%s)', async (locale, cadList, cadText, ebomText) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    install(() => answer(comparison({
      rows: [duplicate([
        ebomRow({ lineKey: 'line-a', note: '왼쪽' }),
        ebomRow({ lineKey: 'line-b', childPartRevisionId: 'rev-child-a2', childPartRevisionLabel: 'A', childPartIteration: 2 }),
      ])],
    })));
    const { user } = await openModal();
    await compare(user);

    const cad = within(await screen.findByRole('list', { name: cadList })).getAllByRole('listitem');
    expect(cad).toHaveLength(2);
    cadText.forEach((text) => expect(cad[0]).toHaveTextContent(text));
    const ebom = within(screen.getByRole('list', { name: 'EBOM' })).getAllByRole('listitem');
    expect(ebom).toHaveLength(2);
    ebomText.forEach((text) => expect(ebom[0]).toHaveTextContent(text));
    expect(ebom[1]).toHaveTextContent('line-b');
    expect(ebom[1]).toHaveTextContent('A.2');
    expect(screen.getByTestId('cad-compare-spelling')).toBeInTheDocument();
  });

  it('says a missing reference is unavailable instead of filling it from the screen', async () => {
    const partial = { lineKey: 'k1', quantity: '1', unit: 'EA' } as CadComparisonEbomLine;
    install(() => answer(comparison({ rows: [duplicate([partial])] })));
    const { user } = await openModal();
    await compare(user);
    const [row] = within(await screen.findByRole('list', { name: 'EBOM' })).getAllByRole('listitem');
    expect(row).toHaveTextContent('순서 확인할 수 없음');
    expect(row).toHaveTextContent('하위 품목 개정: 확인할 수 없음');
    expect(row).not.toHaveTextContent('A.1');
  });

  it('finds a part by its original spelling in any letter case', async () => {
    install();
    const { user } = await openModal();
    await compare(user);
    await user.click(await screen.findByTestId('cad-compare-filter-ALL'));
    await user.type(screen.getByTestId('cad-compare-search'), 'p-MaTcH');
    expect(screen.getAllByTestId('cad-compare-group')).toHaveLength(1);
  });
});

describe('CAD comparison recovery after another change in the scope', () => {
  /** 첫 비교는 409가 나고, 그 사이 범위는 v6이 됐다. */
  function conflict(options: Parameters<typeof install>[1] = {}) {
    let version = 5;
    const server = install((req) => {
      if (version === 5) version = 6;
      return req.ifMatch === '"6"' ? answer(comparison(), 6) : apiErrorResponse(409, 'STALE_VERSION');
    }, { version: () => version, ...options });
    return server;
  }

  it.each(['ko', 'en'])('reloads the exact revision, keeps the mapping and waits for a new request (%s)', async (locale) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    let newer = false;
    const server = conflict({ superseded: () => newer });
    const { user } = await openModal();
    await chooseFile(user);
    await user.selectOptions(await screen.findByTestId('cad-compare-unit'), '-1');
    await user.click(screen.getByTestId('cad-compare-run'));
    newer = true;
    expect(await screen.findByTestId('cad-compare-stale')).toHaveTextContent('A.1.2');
    const before = server.details().length;

    await user.click(screen.getByTestId('cad-compare-refresh'));
    expect(await screen.findByTestId('cad-compare-outdated')).toHaveTextContent('v6');
    await waitFor(() => expect(screen.getByTestId('cad-compare-outcome')).toHaveFocus());
    expect(server.details()).toHaveLength(before + 1);
    expect(server.details().at(-1)?.params.get('revisionId')).toBe('bom-rev-2');
    expect(screen.getByTestId('cad-compare-unit')).toHaveValue('-1');
    expect(screen.getByTestId('cad-compare-preview')).toHaveTextContent('Brass');
    await settle();
    expect(server.sent()).toHaveLength(1);

    await user.click(screen.getByTestId('cad-compare-run'));
    await screen.findByTestId('cad-compare-result');
    expect(server.sent()[1].ifMatch).toBe('"6"');
    expect(server.sent()[1].body).toEqual(server.sent()[0].body);
    expect(server.writes()).toEqual([]);
  });

  it('keeps the refresh requirement when another file is chosen', async () => {
    const server = conflict();
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-stale');
    await chooseFile(user, csv(CSV, 'next.csv'));
    await screen.findByTestId('cad-compare-run');
    expect(screen.getByTestId('cad-compare-stale')).toBeInTheDocument();
    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
    expect(server.sent()).toHaveLength(1);
  });

  it('does not accept another revision in place of the selected one', async () => {
    let wrong = false;
    const other = makeBomDetail({ id: 'bom-1', revision: makeRevision({ revisionId: 'bom-rev-3' }) });
    conflict({ onDetail: () => (wrong ? jsonResponse({ scopeVersion: 6, item: other }) : undefined) });
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-stale');
    wrong = true;
    await user.click(screen.getByTestId('cad-compare-refresh'));
    expect(await screen.findByTestId('cad-compare-refresh-failed')).toBeInTheDocument();
    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
  });

  it.each([401, 403])('clears everything when the refresh is denied with HTTP %i', async (status) => {
    let deny = false;
    conflict({ onDetail: () => (deny ? apiErrorResponse(status, status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN') : undefined) });
    const { user } = await openModal();
    await compare(user);
    await screen.findByTestId('cad-compare-stale');
    deny = true;
    await user.click(screen.getByTestId('cad-compare-refresh'));
    expect(await screen.findByTestId('bom-error-state')).toBeInTheDocument();
    expect(screen.queryByTestId('cad-compare-modal')).not.toBeInTheDocument();
  });

  /** 부모의 key 없이 대상과 사용자를 바꿔 창 자체의 초기화를 확인한다. */
  const Direct = ({ onReadDenied, bomStatus = 'ready', onReload = () => undefined }: {
    onReadDenied?: () => void;
    bomStatus?: 'ready' | 'error';
    onReload?: () => void;
  }) => {
    const { switchUser } = useSession();
    const [revisionId, setRevisionId] = useState('bom-rev-2');
    return (
      <>
        <button data-testid="change-user" onClick={() => switchUser('engineer')}>user</button>
        <button data-testid="change-revision" onClick={() => setRevisionId('bom-rev-1')}>revision</button>
        <CadComparisonModal
          scopeId="scope-1"
          detail={makeBomDetail({ id: 'bom-1', revision: makeRevision({ revisionId }) })}
          scopeVersion={5}
          bomStatus={bomStatus}
          onReload={onReload}
          onClose={() => undefined}
          onReadDenied={onReadDenied}
        />
      </>
    );
  };

  it.each(['change-user', 'change-revision'])('drops the file and a late refresh after %s', async (trigger) => {
    const late = deferred();
    conflict({ onDetail: () => late.promise });
    const user = userEvent.setup({ applyAccept: false });
    renderWithProviders(<Direct />);
    await compare(user);
    await user.click(await screen.findByTestId('cad-compare-refresh'));
    fireEvent.click(screen.getByTestId(trigger));
    await waitFor(() => expect(screen.queryByTestId('cad-compare-columns')).not.toBeInTheDocument());
    late.resolve(jsonResponse({ scopeVersion: 6, item: makeBomDetail({ id: 'bom-1', revision: makeRevision({ revisionId: 'bom-rev-2' }) }) }));
    await settle();
    expect(screen.getByTestId('cad-compare-file-name')).toHaveTextContent('선택한 파일이 없습니다.');
    expect(screen.queryByTestId('cad-compare-outdated')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
  });

  it('offers the BOM screen reload separately when that read failed', async () => {
    const onReload = vi.fn();
    const server = install();
    const user = userEvent.setup({ applyAccept: false });
    renderWithProviders(<Direct bomStatus="error" onReload={onReload} />);
    await chooseFile(user);
    expect(await screen.findByTestId('cad-compare-run')).toBeDisabled();
    await user.click(within(screen.getByTestId('cad-compare-screen-error')).getByTestId('cad-compare-reload'));
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(server.sent()).toEqual([]);
  });

  it('leaves only the access notice when the parent keeps the window open', async () => {
    const onReadDenied = vi.fn();
    install(() => apiErrorResponse(403, 'FORBIDDEN'));
    const user = userEvent.setup({ applyAccept: false });
    renderWithProviders(<Direct onReadDenied={onReadDenied} />);
    await compare(user);
    expect(await screen.findByTestId('cad-compare-denied')).toBeInTheDocument();
    expect(onReadDenied).toHaveBeenCalled();
    expect(screen.getByTestId('cad-compare-modal')).not.toHaveTextContent(/cad\.csv|Brass|P-ROOT/);
  });
});

describe('CAD list comparison in English', () => {
  it('asks once per file whether a period separates thousands and sends nothing before the answer', async () => {
    const server = install();
    const { user } = await openModal();
    await chooseFile(user, csv('Part Number;Quantity\nP-1;2\nP-2;1.000\nP-3;12.500\n'));
    const question = await screen.findByRole('group', { name: '수량의 마침표가 소수점인지 천 단위 구분 기호인지 고르세요.' });
    expect(question).toHaveTextContent('3행의 수량은 1.000입니다.');
    const run = screen.getByTestId('cad-compare-run');
    expect(run).toBeDisabled();
    for (const radio of within(question).getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(server.sent()).toHaveLength(0);

    await user.click(within(question).getByRole('radio', { name: '천 단위 구분 기호 (1.000은 1000)' }));
    expect(server.sent()).toHaveLength(0);
    await user.click(run);
    await waitFor(() => expect(server.sent()).toHaveLength(1));
    const quantities = (index: number) => (server.sent()[index].body as { rows: { quantity: string }[] }).rows.map((row) => row.quantity);
    expect(quantities(0)).toEqual(['2', '1000', '12500']);

    // 답을 바꾸면 이전 결과를 버리고, 사용자가 비교를 다시 눌러야 보낸다.
    await screen.findByTestId('cad-compare-result');
    await user.click(within(question).getByRole('radio', { name: '소수점 (1.000은 1)' }));
    expect(screen.queryByTestId('cad-compare-result')).not.toBeInTheDocument();
    await settle();
    expect(server.sent()).toHaveLength(1);
    await user.click(run);
    await waitFor(() => expect(server.sent()).toHaveLength(2));
    expect(quantities(1)).toEqual(['2', '1.000', '12.500']);

    // 다른 파일에서는 앞의 답을 쓰지 않고 다시 묻는다.
    await chooseFile(user, csv('Part Number;Quantity\nP-1;3.000\n', 'next.csv'));
    await waitFor(() => expect(screen.getByTestId('cad-compare-period')).toHaveTextContent('2행의 수량은 3.000입니다.'));
    for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(screen.getByTestId('cad-compare-run')).toBeDisabled();
    expect(server.sent()).toHaveLength(2);
  });

  it.each([
    ['another quantity proves a decimal point', 'Part Number;Quantity\nP-1;1.000\nP-2;2.5\n'],
    ['commas separate the columns', 'Part Number,Quantity\nP-1,1.000\nP-2,3\n'],
  ])('does not ask when %s', async (_name, text) => {
    const server = install();
    const { user } = await openModal();
    await chooseFile(user, csv(text));
    await user.click(await screen.findByTestId('cad-compare-run'));
    await waitFor(() => expect(server.sent()).toHaveLength(1));
    expect(screen.queryByTestId('cad-compare-period')).not.toBeInTheDocument();
    expect((server.sent()[0].body as { rows: { quantity: string }[] }).rows[0].quantity).toBe('1.000');
  });

  it('explains a bad quantity by the chosen meaning, in English as well', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const server = install();
    const { user } = await openModal();
    await chooseFile(user, csv('Part Number;Quantity\nP-1;1.000\nP-2;2,5\n'));
    const question = await screen.findByRole('group', { name: /decimal point or a thousands separator/ });
    expect(question).toHaveTextContent('Row 2 has the quantity 1.000.');
    await user.click(within(question).getByRole('radio', { name: 'Thousands separator (1.000 is 1000)' }));
    await user.click(screen.getByTestId('cad-compare-run'));
    expect(await screen.findByTestId('cad-compare-problem')).toHaveTextContent('Row 3: The quantity must be a whole number');
    expect(question.textContent).not.toMatch(/[가-힣]/);
    expect(server.sent()).toHaveLength(0);
  });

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
