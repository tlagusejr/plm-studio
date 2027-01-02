import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { multiplyDecimal } from '../../src/features/pdm/bom/bomDraft';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makeLine, makePart, makeScope, makeTreeNode,
  renderWithProviders, type MockRequest,
} from './testUtils';

/** Accumulated quantities of a draft are exact products, however small or large the intermediate value is. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const LEAF = '/k1/k2/k3';

async function open(saved: [string, string, string], total: string) {
  const line = (index: number) => makeLine({
    lineKey: `k${index + 1}`, childPartId: `p${index + 1}`, childPartNumber: `P-${index + 1}`, childPartRevisionId: `p${index + 1}-a1`,
    quantity: saved[index], ...(index < 2 && { childBomId: `b${index + 1}`, childBomRevisionId: `b${index + 1}-a1` }),
  });
  const detail = makeBomDetail({ lines: [line(0)] });
  const tree = makeBomTree({ nodes: [
    makeTreeNode({ path: ['k1'], depth: 1, line: line(0) }),
    makeTreeNode({ path: ['k1', 'k2'], depth: 2, line: line(1), totalQuantity: 'saved-middle' }),
    makeTreeNode({ path: ['k1', 'k2', 'k3'], depth: 3, line: line(2), totalQuantity: total }),
  ] });
  const writes: MockRequest[] = [];
  installMockFetch((req) => {
    if (req.method !== 'GET') writes.push(req);
    const item = (value: unknown) => jsonResponse({ scopeVersion: 5, item: value });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 5, items: [detail] });
    if (req.pathname === `${BASE}/boms/bom-1`) return item(detail);
    if (req.pathname === `${BASE}/boms/bom-1/tree`) return item(tree);
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [detail.revision] });
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
  await user.click(await screen.findByTestId('bom-row-/k1'));
  const change = async (value: string) => {
    await user.click(screen.getByTestId('bom-row-/k1'));
    const input = screen.getByLabelText('수량');
    await user.clear(input);
    if (value) await user.type(input, value);
  };
  const expectLeaf = async (value: string) => {
    await waitFor(() => expect(screen.getByTestId(`bom-row-${LEAF}`).querySelector('.bom-view__qty-total')?.textContent?.trim()).toBe(`누계 ${value}`));
    await user.click(screen.getByTestId(`bom-row-${LEAF}`));
    expect(screen.getByTestId('bom-detail-total-qty').textContent?.trim()).toBe(`${value} EA`);
  };
  return { user, writes, change, expectLeaf };
}

it('shows the exact tiny product in the tree and the details', async () => {
  const { writes, change, expectLeaf } = await open(['1', '0.001', '2'], '0.002');
  await expectLeaf('0.002');
  await change('0.0001');
  await expectLeaf('0.0000002');
  await change('1');
  await expectLeaf('0.002');
  expect(writes).toEqual([]);
});

it('shows the exact product beyond twelve integer digits', async () => {
  const { change, expectLeaf } = await open(['1', '999999999999', '3.000001'], '3000000999996.999999');
  await change('20');
  // 20 * 999999999999 * 3.000001
  await expectLeaf('60000019999939.99998');
});

it('keeps the input limits and the saved total for an invalid draft', async () => {
  const { user, writes, change, expectLeaf } = await open(['1', '0.001', '2'], '0.002');
  await change('0.0000001');
  await expectLeaf('0.002');
  await user.click(screen.getByTestId('bom-save-btn'));
  expect(writes).toEqual([]);
  expect(multiplyDecimal('0.0000001', '2')).toBeNull();
  expect(multiplyDecimal('1234567890123', '2')).toBeNull();
  expect(multiplyDecimal('0.0001', '0.001')).toBe('0.0000001');
});
