import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import type { BomDetail, BomSummary, BomTree } from '../../src/api/types';
import {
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
  type MockRequest,
} from './testUtils';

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

function buildMock() {
  const rootPart = makePart({
    id: 'part-root',
    number: 'P-ROOT',
    name: '루트 조립품',
    revision: makeRevision({ revisionId: 'rev-root-a1', revisionLabel: 'A.1' }),
  });
  const leafRevision = makeRevision({ revisionId: 'rev-leaf-a1', revisionLabel: 'A.1' });
  const leafPart = makePart({
    id: 'part-leaf',
    number: 'P-LEAF',
    name: '리프 부품',
    revision: leafRevision,
    latestRevisionId: leafRevision.revisionId,
  });
  const extraRevision = makeRevision({ revisionId: 'rev-extra-a1', revisionLabel: 'A.1' });
  const extraPart = makePart({
    id: 'part-extra',
    number: 'P-EXTRA',
    name: '추가 부품',
    revision: extraRevision,
    latestRevisionId: extraRevision.revisionId,
  });
  const revBom = makeRevision({ revisionId: 'rev-bom-a1', revisionLabel: 'A.1', iteration: 1, sequenceNo: 1 });
  const initialLine = makeLine({
    lineKey: 'k1',
    sortNo: 10,
    childPartId: leafPart.id,
    childPartNumber: leafPart.number,
    childPartName: leafPart.name,
    childPartRevisionId: leafRevision.revisionId,
    childPartRevisionLabel: leafRevision.revisionLabel,
    quantity: '1',
    unit: 'EA',
  });
  let detail = makeBomDetail({
    id: 'bom-1',
    ownerId: 'u-pm',
    rootPartId: rootPart.id,
    rootPartNumber: rootPart.number,
    rootPartName: rootPart.name,
    rootPartRevisionId: rootPart.revision.revisionId,
    revision: revBom,
    latestRevisionId: revBom.revisionId,
    lines: [initialLine],
  });
  let tree: BomTree = makeBomTree({
    bomRevisionId: revBom.revisionId,
    rootPartRevisionId: detail.rootPartRevisionId,
    nodes: [makeTreeNode({ path: ['k1'], depth: 1, line: initialLine, totalQuantity: '1' })],
  });
  let scopeVersion = 5;
  const putCalls: Array<{ ifMatch: string | null; body: any }> = [];

  const handler = (req: MockRequest): Response | undefined => {
    const base = '/api/v1/pdm/scopes/scope-1';
    if (req.pathname === '/api/v1/pdm/scopes') {
      const role = req.demoUser === 'viewer' ? 'VIEWER' : 'MANAGER';
      return jsonResponse({ items: [makeScope({ id: 'scope-1', myRole: role })] });
    }
    if (req.pathname === `${base}/parts` && req.method === 'GET') {
      return jsonResponse({ scopeVersion, items: [rootPart, leafPart, extraPart] });
    }
    if (req.pathname === `${base}/parts/part-root`) {
      return jsonResponse({ scopeVersion, item: rootPart });
    }
    if (req.pathname === `${base}/parts/part-leaf/revisions`) {
      return jsonResponse({ scopeVersion, items: [leafRevision] });
    }
    if (req.pathname === `${base}/parts/part-extra/revisions`) {
      return jsonResponse({ scopeVersion, items: [extraRevision] });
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
      putCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
      scopeVersion += 1;
      const lines = req.body.lines.map((line: any) => {
        if (line.lineKey) {
          return { ...detail.lines.find((item) => item.lineKey === line.lineKey)!, quantity: line.quantity, unit: line.unit };
        }
        const part = line.childPartId === extraPart.id ? extraPart : leafPart;
        const revision = part.revision;
        return makeLine({
          lineKey: 'srv-extra',
          sortNo: line.sortNo,
          childPartId: part.id,
          childPartNumber: part.number,
          childPartName: part.name,
          childPartRevisionId: revision.revisionId,
          childPartRevisionLabel: revision.revisionLabel,
          quantity: line.quantity,
          unit: line.unit,
          note: line.note,
        });
      });
      const sorted = [...lines].sort((a, b) => a.sortNo - b.sortNo || a.lineKey.localeCompare(b.lineKey));
      detail = { ...detail, lines: sorted };
      tree = makeBomTree({
        bomRevisionId: detail.revision.revisionId,
        rootPartRevisionId: detail.rootPartRevisionId,
        nodes: sorted.map((line) => makeTreeNode({ path: [line.lineKey], depth: 1, line, totalQuantity: line.quantity })),
      });
      return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
    }
    return undefined;
  };
  return { handler, putCalls, rootPart, leafPart, extraPart };
}

describe('Actual D BomView + C container wiring', () => {
  it('renders root and rows, edits and saves, injects ops through picker, and remaps selection to server lineKey', async () => {
    const mock = buildMock();
    installMockFetch(mock.handler);
    renderWithProviders(<PdmBomPage />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });

    expect(await screen.findByTestId('bom-root-number')).toHaveTextContent('P-ROOT');
    await screen.findByTestId('bom-row-/k1');

    const user = userEvent.setup();
    await user.click(screen.getByTestId('bom-row-/k1'));
    expect(screen.getByTestId('bom-detail-editor')).toBeInTheDocument();
    const qtyInput = screen.getByLabelText('수량');
    expect(qtyInput).toHaveValue('1');
    await user.clear(qtyInput);
    await user.type(qtyInput, '3');
    expect(screen.getByTestId('bom-dirty-badge')).toBeInTheDocument();

    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(mock.putCalls).toHaveLength(1));
    expect(mock.putCalls[0].ifMatch).toBe('"5"');
    expect(mock.putCalls[0].body.lines[0]).toMatchObject({ lineKey: 'k1', quantity: '3' });
    await waitFor(() => {
      expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v6');
    });
    expect(screen.queryByTestId('bom-dirty-badge')).not.toBeInTheDocument();

    // Add a new line through the real BomView add button and C picker modal.
    await user.click(screen.getByTestId('bom-add-line-btn'));
    const modal = await screen.findByTestId('pdm-bom-picker-modal');
    const partSelect = within(modal).getByTestId('pdm-bom-picker-part');
    await waitFor(() => expect(within(partSelect).getByRole('option', { name: /P-EXTRA/ })).toBeInTheDocument());
    await user.selectOptions(partSelect, 'part-extra');
    await waitFor(() => {
      expect((within(modal).getByTestId('pdm-bom-picker-revision') as HTMLSelectElement).value).toBe('rev-extra-a1');
    });
    const pickerQty = within(modal).getByTestId('pdm-bom-picker-quantity');
    await user.clear(pickerQty);
    await user.type(pickerQty, '2');
    await user.click(within(modal).getByTestId('pdm-bom-picker-submit'));

    await waitFor(() => expect(screen.getByTestId('bom-row-/tmp-1')).toBeInTheDocument());
    expect(screen.getByTestId('bom-detail-path-key')).toHaveTextContent('/tmp-1');

    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(mock.putCalls).toHaveLength(2));
    expect(mock.putCalls[1].ifMatch).toBe('"6"');
    const sentLines = mock.putCalls[1].body.lines;
    expect(sentLines).toHaveLength(2);
    const newLine = sentLines.find((line: any) => line.childPartId === 'part-extra');
    expect(newLine).toMatchObject({ lineKey: null, quantity: '2', unit: 'EA' });

    await waitFor(() => {
      expect(screen.getByTestId('bom-row-/srv-extra')).toBeInTheDocument();
    });
    expect(screen.getByTestId('bom-detail-path-key')).toHaveTextContent('/srv-extra');
    expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v7');
  });

  it('connects readonly role permission to the actual BomView banner and hides edit commands', async () => {
    const mock = buildMock();
    installMockFetch(mock.handler);
    renderWithProviders(<PdmBomPage />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'viewer',
    });

    expect(await screen.findByTestId('bom-root-number')).toHaveTextContent('P-ROOT');
    expect(await screen.findByTestId('bom-readonly-banner')).toHaveTextContent('읽기 전용');
    expect(screen.getByTestId('bom-permission-badge')).toHaveTextContent('읽기 전용');
    expect(screen.queryByTestId('bom-add-line-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
    await screen.findByTestId('bom-row-/k1');
    await userEvent.setup().click(screen.getByTestId('bom-row-/k1'));
    expect(await screen.findByTestId('bom-detail-readonly')).toBeInTheDocument();
    expect(screen.queryByTestId('bom-detail-editor')).not.toBeInTheDocument();
  });
});
