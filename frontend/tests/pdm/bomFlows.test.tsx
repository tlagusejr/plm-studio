import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import type { BomDetail, BomDiff, BomSummary, BomTree } from '../../src/api/types';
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

const SCOPE = makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' });

function summaryOf(detail: BomDetail): BomSummary {
  return {
    id: detail.id,
    usage: detail.usage,
    ownerId: detail.ownerId,
    rootPartId: detail.rootPartId,
    rootPartNumber: detail.rootPartNumber,
    rootPartName: detail.rootPartName,
    rootPartRevisionId: detail.rootPartRevisionId,
    revision: detail.revision,
  };
}

function draftOf(text: string) {
  return JSON.parse(text);
}

describe('BOM container flows', () => {
  it('adds a temp line with lineKey null on save and moves the selection to the server key', async () => {
    const rootPart = makePart({ id: 'part-root', number: 'P-ROOT', name: '루트 조립품', revision: makeRevision({ revisionId: 'rev-root-a1' }) });
    const leafRevision = makeRevision({ revisionId: 'rev-leaf-a1', revisionLabel: 'A.1' });
    const leafPart = makePart({
      id: 'part-leaf',
      number: 'P-LEAF',
      name: '잎 부품',
      revision: leafRevision,
      latestRevisionId: leafRevision.revisionId,
    });
    let detail = makeBomDetail({
      id: 'bom-1',
      ownerId: 'u-pm',
      rootPartId: rootPart.id,
      rootPartNumber: rootPart.number,
      rootPartName: rootPart.name,
      rootPartRevisionId: 'rev-root-a1',
      lines: [],
      revision: makeRevision({ revisionId: 'rev-bom-a1' }),
      latestRevisionId: 'rev-bom-a1',
    });
    let tree: BomTree = makeBomTree({ bomRevisionId: 'rev-bom-a1', nodes: [] });
    let scopeVersion = 5;
    const putBodies: any[] = [];

    const handle = (req: MockRequest): Response | undefined => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: [rootPart, leafPart] });
      }
      if (req.pathname === `${base}/parts/part-leaf/revisions`) {
        return jsonResponse({ scopeVersion, items: [leafRevision] });
      }
      if (req.pathname === `${base}/parts/part-root`) {
        return jsonResponse({ scopeVersion, item: rootPart });
      }
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        if (req.params.get('partId')) return jsonResponse({ scopeVersion, items: [] });
        return jsonResponse({ scopeVersion, items: [summaryOf(detail)] });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions`) {
        return jsonResponse({ scopeVersion, items: [detail.revision] });
      }
      if (req.pathname === `${base}/boms/bom-1/tree`) {
        return jsonResponse({ scopeVersion, item: tree });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, item: detail });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
        putBodies.push({ body: req.body, ifMatch: req.headers.get('If-Match') });
        scopeVersion = 6;
        const serverLine = makeLine({
          lineKey: 'server-k9',
          sortNo: 10,
          childPartId: leafPart.id,
          childPartNumber: leafPart.number,
          childPartName: leafPart.name,
          childPartRevisionId: leafRevision.revisionId,
          childPartRevisionLabel: leafRevision.revisionLabel,
          quantity: '2',
          unit: 'EA',
          note: null,
        });
        detail = { ...detail, lines: [serverLine] };
        tree = makeBomTree({ bomRevisionId: detail.revision.revisionId, nodes: [makeTreeNode({ path: ['server-k9'], line: serverLine })] });
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
      }
      return undefined;
    };
    installMockFetch(handle);

    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });

    await screen.findByTestId('bom-root');
    expect(within(screen.getByTestId('bom-rows')).queryAllByRole('button')).toHaveLength(0);

    const user = userEvent.setup();
    await user.click(screen.getByTestId('bom-add-line'));
    const modal = await screen.findByTestId('pdm-bom-picker-modal');
    const select = within(modal).getByTestId('pdm-bom-picker-part');
    await waitFor(() => expect(within(select).getByRole('option', { name: /P-LEAF/ })).toBeInTheDocument());
    await user.selectOptions(select, leafPart.id);
    await waitFor(() => {
      expect((within(modal).getByTestId('pdm-bom-picker-revision') as HTMLSelectElement).value).toBe('rev-leaf-a1');
    });
    const qtyInput = within(modal).getByTestId('pdm-bom-picker-quantity');
    await user.clear(qtyInput);
    await user.type(qtyInput, '2');
    await user.click(within(modal).getByTestId('pdm-bom-picker-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('bom-qty-/tmp-1')).toHaveValue('2');
    });
    expect(screen.getByTestId('bom-row-/tmp-1')).toHaveAttribute('data-change', 'added');
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/tmp-1');

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0].ifMatch).toBe('"5"');
    expect(putBodies[0].body.lines[0]).toMatchObject({
      lineKey: null,
      sortNo: 10,
      childPartId: 'part-leaf',
      childPartRevisionId: 'rev-leaf-a1',
      childBomRevisionId: null,
      quantity: '2',
      unit: 'EA',
      note: null,
    });

    await waitFor(() => {
      expect(screen.getByTestId('bom-row-/server-k9')).toBeInTheDocument();
    });
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/server-k9');
    expect(screen.getByTestId('bom-row-/server-k9')).toHaveAttribute('data-change', '');
    const draft = draftOf(screen.getByTestId('bom-draft').textContent ?? '{}');
    expect(draft.baseVersion).toBe(6);
    expect(draft.dirty).toBe(false);
  });

  it('shows nested rows as non-editable with exact path totals and handles cycle rejection without losing the draft', async () => {
    const rootPart = makePart({ id: 'part-root', number: 'P-ROOT', name: '루트 조립품', revision: makeRevision({ revisionId: 'rev-root-a1' }) });
    const subLine = makeLine({
      lineKey: 'k1',
      sortNo: 10,
      childPartId: 'part-sub',
      childPartNumber: 'P-SUB',
      childPartName: '서브 조립품',
      childPartRevisionId: 'rev-sub-a1',
      quantity: '2',
      unit: 'EA',
      childBomId: 'bom-sub',
      childBomRevisionId: 'rev-bomsub-a1',
    });
    const nestedLine = makeLine({
      lineKey: 'k2',
      sortNo: 10,
      childPartId: 'part-bolt',
      childPartNumber: 'P-BOLT',
      childPartName: '볼트',
      childPartRevisionId: 'rev-bolt-a1',
      quantity: '4',
      unit: 'EA',
    });
    let detail = makeBomDetail({
      id: 'bom-1',
      ownerId: 'u-pm',
      rootPartId: rootPart.id,
      rootPartNumber: rootPart.number,
      rootPartName: rootPart.name,
      rootPartRevisionId: 'rev-root-a1',
      lines: [subLine],
      revision: makeRevision({ revisionId: 'rev-bom-a1' }),
      latestRevisionId: 'rev-bom-a1',
    });
    const initialTree = makeBomTree({
      bomRevisionId: 'rev-bom-a1',
      nodes: [
        makeTreeNode({ path: ['k1'], depth: 1, line: subLine, totalQuantity: '2' }),
        makeTreeNode({ path: ['k1', 'k2'], depth: 2, line: nestedLine, totalQuantity: '999' }),
      ],
    });
    let tree = initialTree;
    let scopeVersion = 5;
    const putCalls: Array<{ ifMatch: string | null; body: any }> = [];

    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/parts/part-root`) {
        return jsonResponse({ scopeVersion, item: rootPart });
      }
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: [summaryOf(detail)] });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions`) {
        return jsonResponse({ scopeVersion, items: [detail.revision] });
      }
      if (req.pathname === `${base}/boms/bom-1/tree`) {
        return jsonResponse({ scopeVersion, item: tree });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, item: detail });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
        putCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        if (putCalls.length === 1) {
          return apiErrorResponse(409, 'BOM_CYCLE', 'BOM에 순환 참조가 있습니다.', [
            { code: 'COMPONENT_CYCLE', entityId: 'part-sub', message: '상위 품목을 거치는 순환입니다.' },
          ]);
        }
        scopeVersion = 6;
        const qty = req.body.lines[0].quantity;
        detail = { ...detail, lines: [{ ...subLine, quantity: qty }] };
        tree = { ...initialTree, nodes: initialTree.nodes.map((node) => (node.depth === 1 ? { ...node, line: detail.lines[0] } : node)) };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
      }
      return undefined;
    });

    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });

    const nested = await screen.findByTestId('bom-row-/k1/k2');
    expect(nested).toHaveAttribute('data-editable', 'false');
    expect(nested).toHaveAttribute('data-depth', '2');
    expect(nested).toHaveAttribute('data-parent', '/k1');
    expect(nested).toHaveAttribute('data-total', '8');
    expect(screen.getByTestId('bom-row-/k1')).toHaveAttribute('data-editable', 'true');
    expect(screen.getByTestId('bom-row-/k1')).toHaveAttribute('data-total', '2');
    expect(screen.queryByTestId('bom-qty-/k1/k2')).not.toBeInTheDocument();

    const user = userEvent.setup();
    const qty = screen.getByTestId('bom-qty-/k1');
    await user.clear(qty);
    await user.type(qty, '3');
    expect(screen.getByTestId('bom-row-/k1/k2')).toHaveAttribute('data-total', '12');
    await user.click(screen.getByTestId('bom-save'));

    await waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0].body.lines[0]).toMatchObject({ lineKey: 'k1', quantity: '3' });
    await waitFor(() => {
      const draft = draftOf(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.saveError?.message).toContain('순환 참조');
      expect(draft.saveError?.traceId).toBe('trace-pdm-test');
      expect(draft.fieldErrors.k1.row).toContain('상위 품목을 거치는 순환');
      expect(draft.baseVersion).toBe(5);
      expect(draft.dirty).toBe(true);
      expect(draft.conflict).toBeNull();
    });
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('3');
    expect(putCalls).toHaveLength(1);

    await user.clear(screen.getByTestId('bom-qty-/k1'));
    await user.type(screen.getByTestId('bom-qty-/k1'), '4');
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(putCalls).toHaveLength(2));
    expect(putCalls[1].ifMatch).toBe('"5"');
    expect(putCalls[1].body.lines[0].quantity).toBe('4');
    await waitFor(() => {
      const draft = draftOf(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.baseVersion).toBe(6);
      expect(draft.dirty).toBe(false);
      expect(draft.saveError).toBeNull();
    });
  });

  it('creates a new iteration, compares revisions with diff, and blocks client validation errors before API call', async () => {
    const rootPart = makePart({ id: 'part-root', number: 'P-ROOT', name: '루트 조립품', revision: makeRevision({ revisionId: 'rev-root-a1' }) });
    const revA1 = makeRevision({ revisionId: 'rev-bom-a1', revisionLabel: 'A.1', iteration: 1, sequenceNo: 1, state: 'IN_WORK' });
    const revA2 = makeRevision({ revisionId: 'rev-bom-a2', revisionLabel: 'A.2', iteration: 2, sequenceNo: 2, state: 'IN_WORK' });
    const lineA1 = makeLine({ lineKey: 'k1', childPartNumber: 'P-LEAF', quantity: '2' });
    let detail = makeBomDetail({
      id: 'bom-1',
      ownerId: 'u-pm',
      rootPartId: rootPart.id,
      rootPartNumber: rootPart.number,
      rootPartName: rootPart.name,
      rootPartRevisionId: 'rev-root-a1',
      lines: [{ ...lineA1 }],
      revision: revA1,
      latestRevisionId: revA1.revisionId,
    });
    let tree = makeBomTree({ bomRevisionId: revA1.revisionId, nodes: [makeTreeNode({ path: ['k1'], line: { ...lineA1 } })] });
    let revisions = [revA1];
    let scopeVersion = 5;
    const requests: Array<{ method: string; path: string; body: any; ifMatch: string | null }> = [];
    const diffEntries: BomDiff['entries'] = [];

    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/parts/part-root`) return jsonResponse({ scopeVersion, item: rootPart });
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: [summaryOf(detail)] });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: revisions });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions` && req.method === 'POST') {
        requests.push({ method: req.method, path: req.path, body: req.body, ifMatch: req.headers.get('If-Match') });
        scopeVersion = 6;
        revisions = [revA2, revA1];
        detail = { ...detail, revision: revA2, latestRevisionId: revA2.revisionId };
        tree = { ...tree, bomRevisionId: revA2.revisionId };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
      }
      if (req.pathname === `${base}/boms/bom-1/tree`) return jsonResponse({ scopeVersion, item: tree });
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, item: detail });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
        requests.push({ method: req.method, path: req.path, body: req.body, ifMatch: req.headers.get('If-Match') });
        scopeVersion = 7;
        const qty = req.body.lines[0].quantity;
        const beforeLine = { ...lineA1, quantity: '2' };
        const afterLine = { ...lineA1, quantity: qty };
        detail = { ...detail, lines: [afterLine] };
        tree = makeBomTree({ bomRevisionId: revA2.revisionId, nodes: [makeTreeNode({ path: ['k1'], line: afterLine })] });
        diffEntries.splice(0, diffEntries.length, {
          lineKey: 'k1',
          kinds: ['QUANTITY_CHANGED'],
          before: beforeLine,
          after: afterLine,
        });
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
      }
      if (req.pathname === `${base}/boms/bom-1/diff`) {
        requests.push({ method: req.method, path: req.path, body: null, ifMatch: null });
        return jsonResponse({
          scopeVersion,
          item: {
            bomId: 'bom-1',
            fromRevisionId: req.params.get('fromRevisionId') ?? '',
            toRevisionId: req.params.get('toRevisionId') ?? '',
            entries: diffEntries,
          },
        });
      }
      return undefined;
    });

    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });

    await screen.findByTestId('bom-row-/k1');
    const user = userEvent.setup();

    // Create NEW_ITERATION before editing (dirty drafts disable revision creation).
    await user.click(screen.getByTestId('pdm-bom-new-iteration-btn'));
    const revisionModal = await screen.findByTestId('pdm-bom-revision-modal');
    await user.type(within(revisionModal).getByTestId('pdm-bom-revision-note'), '수량 조정');
    await user.click(within(revisionModal).getByTestId('pdm-bom-revision-confirm'));
    await waitFor(() => expect(requests.some((r) => r.path.endsWith('/revisions') && r.method === 'POST')).toBe(true));
    const revisionCall = requests.find((r) => r.path.endsWith('/revisions') && r.method === 'POST')!;
    expect(revisionCall.ifMatch).toBe('"5"');
    expect(revisionCall.body).toEqual({ change: 'NEW_ITERATION', rootPartRevisionId: 'rev-root-a1', note: '수량 조정' });

    await waitFor(() => {
      expect((screen.getByTestId('pdm-bom-revision-select') as HTMLSelectElement).value).toBe('latest');
    });

    // Client-side quantity validation blocks the save without sending a PUT.
    const qty = await screen.findByTestId('bom-qty-/k1');
    await user.clear(qty);
    await user.type(qty, '0');
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => {
      const draft = draftOf(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.saveError?.message).toContain('입력 오류');
      expect(draft.fieldErrors.k1.quantity).toContain('0보다 커야');
    });
    expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    // Save changed quantity on A.2
    await user.clear(qty);
    await user.type(qty, '3');
    expect(draftOf(screen.getByTestId('bom-draft').textContent ?? '{}').dirty).toBe(true);
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1));
    const putCall = requests.find((r) => r.method === 'PUT')!;
    expect(putCall.ifMatch).toBe('"6"');
    expect(putCall.body.lines[0].quantity).toBe('3');

    // Diff A.1 -> A.2
    await waitFor(() => {
      expect(screen.getByTestId('pdm-bom-diff-from')).toBeInTheDocument();
    });
    const fromSelect = screen.getByTestId('pdm-bom-diff-from') as HTMLSelectElement;
    const toSelect = screen.getByTestId('pdm-bom-diff-to') as HTMLSelectElement;
    await user.selectOptions(fromSelect, 'rev-bom-a1');
    await user.selectOptions(toSelect, 'rev-bom-a2');
    await user.click(screen.getByTestId('pdm-bom-diff-btn'));
    const diffEntry = await screen.findByTestId('pdm-bom-diff-entry-k1-0');
    expect(diffEntry).toHaveTextContent('수량 변경');
    expect(diffEntry).toHaveTextContent('2 EA');
    expect(diffEntry).toHaveTextContent('3 EA');
    const diffCall = requests.find((r) => r.path.includes('/diff'))!;
    expect(diffCall.path).toContain('fromRevisionId=rev-bom-a1');
    expect(diffCall.path).toContain('toRevisionId=rev-bom-a2');
  });
});
