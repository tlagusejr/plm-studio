import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BomDetail, BomTreeNode } from '../../src/api/types';
import { matchesBomTree } from '../../src/features/pdm/bom/bomDraft';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision,
  makeScope, makeTreeNode, renderWithProviders, type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const BOM = `${BASE}/boms/bom-1`;
const line = makeLine({ lineKey: 'k1', quantity: '1' });
const a1 = makeBomDetail({ lines: [line] });

type Reply = Response | Promise<Response> | undefined;

function setup(override: (req: MockRequest) => Reply = () => undefined, initial: BomDetail = a1) {
  const server = { version: 5, detail: initial, revisions: [initial.revision] };
  const requests: MockRequest[] = [];
  installMockFetch((req) => {
    requests.push(req);
    const custom = override(req);
    if (custom) return custom;
    const item = (value: unknown) => jsonResponse({ scopeVersion: server.version, item: value });
    const items = (value: unknown[]) => jsonResponse({ scopeVersion: server.version, items: value });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/boms`) {
      return items([server.detail].filter((bom) => [bom.usage, 'ALL'].includes(req.params.get('usage') ?? 'EBOM')));
    }
    if (req.pathname === `${BOM}/revisions`) return items(server.revisions);
    if (req.pathname === `${BOM}/tree`) return item(bomTreeOf(server.detail));
    if (req.pathname === BOM) return item(server.detail);
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    return undefined;
  });
  return {
    server, requests,
    reads: (path: string) => requests.filter((req) => req.method === 'GET' && req.pathname === path),
    writes: () => requests.filter((req) => req.method !== 'GET'),
  };
}

const open = (query = '') => renderWithProviders(<PdmBomPage />, { entries: [`/pdm/bom?scope=scope-1&bom=bom-1${query}`], login: 'pm' });

async function editQuantity(value: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('bom-row-/k1'));
  await user.clear(screen.getByLabelText('수량'));
  await user.type(screen.getByLabelText('수량'), value);
  return user;
}

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe('matchesBomTree', () => {
  const detail = { scopeVersion: 5, item: a1 };
  const tree = bomTreeOf(a1);
  const withLine = (change: object) => ({ ...tree, nodes: [makeTreeNode({ line: { ...line, ...change } })] });

  it('accepts one snapshot, including nested rows and an empty BOM', () => {
    const nested = makeTreeNode({ path: ['k1', 'x'], depth: 2, line: makeLine({ lineKey: 'x' }) });
    expect(matchesBomTree(detail, { scopeVersion: 5, item: tree })).toBe(true);
    expect(matchesBomTree(detail, { scopeVersion: 5, item: { ...tree, nodes: [...tree.nodes, nested] } })).toBe(true);
    const empty = makeBomDetail({ lines: [] });
    expect(matchesBomTree({ scopeVersion: 5, item: empty }, { scopeVersion: 5, item: bomTreeOf(empty) })).toBe(true);
  });

  const noRows: BomTreeNode[] = [];

  it.each([
    ['scope version', 6, tree],
    ['BOM', 5, { ...tree, bomId: 'other' }],
    ['revision', 5, { ...tree, bomRevisionId: 'rev-a2' }],
    ['root part', 5, { ...tree, rootPartId: 'other' }],
    ['root revision', 5, { ...tree, rootPartRevisionId: 'rev-root-a2' }],
    ['missing row', 5, { ...tree, nodes: noRows }],
    ['replaced part', 5, withLine({ childPartId: 'replacement' })],
    ['replaced part revision', 5, withLine({ childPartRevisionId: 'replacement' })],
    ['replaced child BOM', 5, withLine({ childBomRevisionId: 'replacement' })],
    ['quantity', 5, withLine({ quantity: '2' })],
  ] as const)('rejects a different %s', (_, scopeVersion, item) => {
    expect(matchesBomTree(detail, { scopeVersion, item })).toBe(false);
  });
});

describe('BOM snapshot reads', () => {
  it('requests the tree for the revision that Latest actually returned', async () => {
    const { reads } = setup();
    open();
    await screen.findByTestId('bom-row-/k1');
    expect(reads(BOM).map((req) => req.params.get('revisionId'))).toEqual([null]);
    expect(reads(`${BOM}/tree`).map((req) => req.params.get('revisionId'))).toEqual(['rev-a1']);
    expect(screen.queryByTestId('pdm-bom-snapshot-mismatch')).toBeNull();
  });

  it('reads the pair once more when a new revision appears between the two requests', async () => {
    const a2 = makeBomDetail({ revision: makeRevision({ revisionId: 'rev-a2', iteration: 2, sequenceNo: 2 }), lines: [{ ...line, quantity: '7' }] });
    let raced = false;
    const fixture = setup((req) => {
      if (raced || req.pathname !== `${BOM}/tree`) return undefined;
      raced = true;
      fixture.server.version = 6;
      fixture.server.detail = a2;
      return jsonResponse({ scopeVersion: 6, item: bomTreeOf(a1) });
    });
    open();
    expect(await screen.findByTestId('bom-row-/k1')).toHaveTextContent('7');
    expect(fixture.reads(BOM)).toHaveLength(2);
    expect(fixture.reads(`${BOM}/tree`).map((req) => req.params.get('revisionId'))).toEqual(['rev-a1', 'rev-a2']);
  });

  it('stops after two mismatched pairs and recovers only when asked', async () => {
    let broken = true;
    const { reads } = setup((req) => broken && req.pathname === `${BOM}/tree`
      ? jsonResponse({ scopeVersion: 6, item: bomTreeOf(a1) }) : undefined);
    open();
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('came from different versions');
    expect(screen.queryByTestId('bom-row-/k1')).toBeNull();
    expect(reads(BOM)).toHaveLength(2);
    broken = false;
    await userEvent.click(screen.getByTestId('bom-error-reload-btn'));
    expect(await screen.findByTestId('bom-row-/k1')).toBeVisible();
    expect(reads(BOM)).toHaveLength(3);
  });

  it('keeps a readable draft and blocks writes while a row was replaced under the same key', async () => {
    let broken = false;
    const { reads, writes } = setup((req) => broken && req.pathname === `${BOM}/tree`
      ? jsonResponse({ scopeVersion: 5, item: { ...bomTreeOf(a1), nodes: [makeTreeNode({ line: { ...line, childPartId: 'replacement' } })] } })
      : undefined);
    open();
    const user = await editQuantity('42');
    broken = true;
    await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    const alert = await screen.findByTestId('pdm-bom-snapshot-mismatch');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(reads(BOM)).toHaveLength(3);
    expect(screen.queryByTestId('bom-save-btn')).toBeNull();
    expect(screen.getByTestId('pdm-bom-new-iteration-btn')).toBeDisabled();
    expect((screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value).toContain('42');
    broken = false;
    await user.click(screen.getByTestId('pdm-bom-snapshot-reload'));
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-snapshot-mismatch')).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
    expect(await screen.findByLabelText('수량')).toHaveValue('42');
    expect(screen.getByTestId('bom-save-btn')).toBeEnabled();
    expect(writes()).toEqual([]);
  });

  it('keeps writes blocked while the retry is still pending', async () => {
    let broken = false;
    let held: Promise<Response> | undefined;
    let release!: (response: Response) => void;
    setup((req) => {
      if (req.pathname === BOM && held) return held;
      return broken && req.pathname === `${BOM}/tree` ? jsonResponse({ scopeVersion: 6, item: bomTreeOf(a1) }) : undefined;
    });
    open();
    const user = await editQuantity('42');
    broken = true;
    await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    await screen.findByTestId('pdm-bom-snapshot-mismatch');
    broken = false;
    held = new Promise((resolve) => { release = resolve; });
    await user.click(screen.getByTestId('pdm-bom-snapshot-reload'));
    expect(screen.getByTestId('pdm-bom-snapshot-mismatch')).toBeVisible();
    expect(screen.queryByTestId('bom-save-btn')).toBeNull();
    await act(async () => release(jsonResponse({ scopeVersion: 5, item: a1 })));
    expect(await screen.findByTestId('bom-save-btn')).toBeEnabled();
  });

  it('ignores a mismatched tree that arrives after a newer read', async () => {
    const late: Array<(response: Response) => void> = [];
    let hold = false;
    const { reads } = setup((req) => hold && req.pathname === `${BOM}/tree`
      ? new Promise<Response>((resolve) => { late.push(resolve); }) : undefined);
    open();
    await screen.findByTestId('bom-row-/k1');
    hold = true;
    await userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
    await waitFor(() => expect(late).toHaveLength(1));
    hold = false;
    await userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
    await waitFor(() => expect(reads(`${BOM}/tree`)).toHaveLength(3));
    await act(async () => late[0](jsonResponse({ scopeVersion: 9, item: bomTreeOf(a1) })));
    expect(screen.queryByTestId('pdm-bom-snapshot-mismatch')).toBeNull();
    expect(screen.getByTestId('bom-row-/k1')).toBeVisible();
  });

  it('closes the page when the tree is denied after the root read already failed', async () => {
    let broken = false;
    let deny!: (response: Response) => void;
    setup((req) => {
      if (!broken) return undefined;
      if (req.pathname === `${BASE}/parts/part-root`) return apiErrorResponse(503, 'UNAVAILABLE', 'Root failed');
      if (req.pathname === `${BOM}/tree`) return new Promise<Response>((resolve) => { deny = resolve; });
      return undefined;
    });
    open();
    const user = await editQuantity('42');
    broken = true;
    await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    await screen.findAllByText(/Root failed/);
    await act(async () => deny(apiErrorResponse(403, 'FORBIDDEN')));
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-container')).toBeNull());
    expect(screen.queryByTestId('bom-past-draft')).toBeNull();
  });
});

describe('BOM revision chooser', () => {
  const pinned = makeBomDetail({
    usage: 'MBOM', revision: makeRevision({ revisionId: 'm-a1', state: 'RELEASED' }), latestRevisionId: 'm-b1',
    lines: [line], source: null, lineMappings: null,
  });
  const other = makeRevision({ revisionId: 'm-b1', revisionLabel: 'B', sequenceNo: 2 });
  const chooser = () => screen.getByTestId('pdm-bom-revision-select');

  it.each(['pending', 'failed', 'partial', 'empty'])('keeps the exact pinned revision selected when history is %s', async (mode) => {
    const { server } = setup((req) => {
      if (req.pathname !== `${BOM}/revisions`) return undefined;
      if (mode === 'pending') return new Promise<Response>(() => {});
      if (mode === 'failed') return apiErrorResponse(503, 'UNAVAILABLE', 'History failed');
      return jsonResponse({ scopeVersion: 5, items: mode === 'partial' ? [other] : [] });
    }, pinned);
    open('&bomRev=m-a1');
    await screen.findByTestId('bom-row-/k1');
    expect(server.detail.revision.revisionId).toBe('m-a1');
    expect(chooser()).toHaveValue('m-a1');
    expect(chooser()).toHaveDisplayValue('A.1 (not confirmed in history)');
    if (mode === 'failed') {
      expect(await screen.findByTestId('pdm-bom-history-error')).toHaveAttribute('role', 'alert');
      expect(screen.queryByTestId('pdm-bom-history-note')).toBeNull();
      return;
    }
    expect(screen.queryByTestId('pdm-bom-history-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('pdm-bom-history-note')).toHaveTextContent(
      mode === 'pending' ? 'Loading revision history' : mode === 'partial' ? 'missing from the returned history' : 'history is empty'));
  });

  it('retries failed history without changing the selection, then allows Latest on purpose', async () => {
    let failed = true;
    const { server, reads } = setup((req) => failed && req.pathname === `${BOM}/revisions`
      ? apiErrorResponse(503, 'UNAVAILABLE') : undefined, pinned);
    server.revisions = [other, pinned.revision];
    open('&bomRev=m-a1');
    await userEvent.click(await screen.findByTestId('pdm-bom-history-retry'));
    await screen.findByTestId('pdm-bom-history-error');
    failed = false;
    await userEvent.click(screen.getByTestId('pdm-bom-history-retry'));
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-history-error')).toBeNull());
    expect(chooser()).toHaveFocus();
    expect(chooser()).toHaveValue('m-a1');
    expect(chooser().querySelectorAll('option[value="m-a1"]')).toHaveLength(1);
    expect(reads(BOM).every((req) => req.params.get('revisionId') === 'm-a1')).toBe(true);
    await userEvent.selectOptions(chooser(), 'latest');
    await waitFor(() => expect(reads(BOM).at(-1)!.params.get('revisionId')).toBeNull());
  });

  it('shows the pinned identity while its detail is unavailable', async () => {
    setup((req) => req.pathname === BOM ? apiErrorResponse(503, 'UNAVAILABLE') : undefined, pinned);
    open('&bomRev=m-a1');
    await screen.findByTestId('bom-error-state');
    expect(chooser()).toHaveValue('m-a1');
  });

  it('follows the linked MBOM in the list, keeps the pin and respects a deliberate filter', async () => {
    const { reads } = setup(undefined, pinned);
    open('&bomRev=m-a1');
    const filter = await screen.findByTestId('pdm-bom-usage-filter');
    await waitFor(() => expect(filter).toHaveValue('MBOM'));
    expect(await screen.findByTestId('pdm-bom-row-bom-1')).toHaveAttribute('aria-current', 'true');
    expect(chooser()).toHaveValue('m-a1');
    await userEvent.selectOptions(filter, 'EBOM');
    await userEvent.click(screen.getByTestId('pdm-bom-reload-btn'));
    await waitFor(() => expect(reads(BOM)).toHaveLength(2));
    expect(filter).toHaveValue('EBOM');
  });

  it('leaves the EBOM filter alone for a linked EBOM', async () => {
    const { reads } = setup();
    open();
    await screen.findByTestId('bom-row-/k1');
    expect(screen.getByTestId('pdm-bom-usage-filter')).toHaveValue('EBOM');
    expect(reads(`${BASE}/boms`)).toHaveLength(1);
  });
});
