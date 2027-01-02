import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope, renderWithProviders } from './testUtils';

/** When the scope in the address is no longer offered, its selection is not sent to the scope opened instead. */

const ROOT = '/api/v1/pdm/scopes';
const change = (i: number) => ({
  id: `item-${i}`, number: `N-${i}`, title: `이름 ${i}`, reason: null, ownerId: 'u-pm', status: 'DRAFT', draftRevision: 1,
  items: [], lastApprovalId: null, ecnId: null, ecrId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
});
const part = (i: number) => makePart({ id: `item-${i}`, number: `N-${i}`, name: `이름 ${i}` });
const PAGES = [
  { kind: 'ecrs', Page: PdmEcrPage, make: change, param: 'ecr', row: 'pdm-ecr-row-', field: 'pdm-ecr-edit-title' },
  { kind: 'ecos', Page: PdmEcoPage, make: change, param: 'eco', row: 'pdm-eco-row-', field: 'pdm-eco-edit-title' },
  { kind: 'parts', Page: PdmPartsPage, make: part, param: 'part', row: 'pdm-part-row-', field: 'pdm-part-edit-name' },
  { kind: 'documents', Page: PdmDocumentsPage, make: (i: number) => ({ ...part(i), title: `이름 ${i}`, file: null, checkout: null }),
    param: 'doc', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title' },
];

describe.each(PAGES)('$kind', ({ kind, Page, make, param, row, field }) => {
  function open(address: string, scopes: string[]) {
    const state = { scopes, scopesFail: false };
    const reads: string[] = [];
    const writes: string[] = [];
    installMockFetch((req) => {
      if (req.pathname === ROOT) {
        return state.scopesFail
          ? apiErrorResponse(503, 'UNAVAILABLE', '범위 조회 실패')
          : jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id })) });
      }
      const path = req.pathname.slice(ROOT.length + 1);
      if (req.method !== 'GET') { writes.push(path); return undefined; }
      reads.push(path);
      const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
      const [, collection, id, side] = path.split('/');
      if (collection !== kind) return undefined;
      const items = [make(0), make(1)];
      if (!id) return reply({ items, hasNext: false, page: 0, size: 50, totalItems: 2, totalPages: 1 });
      if (!side) return reply({ item: make(Number(id.slice(-1))) });
      return side === 'impact' ? reply({ item: { ecoId: id, partial: false, items: [] } }) : reply({ items: [] });
    });
    renderWithProviders(<Page />, { entries: [`/pdm/${kind}?${address}`], login: 'pm' });
    return { state, writes, user: userEvent.setup(), of: (scope: string) => reads.filter((path) => path.startsWith(`${scope}/`)) };
  }
  const fellBack = async ({ of, user, writes }: ReturnType<typeof open>) => {
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    await screen.findByTestId(`${row}item-0`);
    expect(screen.queryByTestId(field)).toBeNull();
    expect(of('scope-2')).toEqual([`scope-2/${kind}`]);
    // The scope opened instead is fully usable.
    await user.click(screen.getByTestId(`${row}item-1`));
    expect(await screen.findByTestId(field)).toHaveValue('이름 1');
    expect(of('scope-2')).not.toContain(`scope-2/${kind}/item-0`);
    expect(writes).toEqual([]);
  };

  it('drops the selection when a scope refresh no longer offers its scope', async () => {
    const page = open(`scope=scope-1&${param}=item-0`, ['scope-1', 'scope-2']);
    expect(await screen.findByTestId(field)).toHaveValue('이름 0');
    page.state.scopes = ['scope-2'];
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await fellBack(page);
  });

  it('drops the selection of a stale link to a scope that is not offered', async () => {
    const page = open(`scope=scope-1&${param}=item-0`, ['scope-2']);
    await fellBack(page);
    expect(page.of('scope-1')).toEqual([]);
  });

  it('keeps the selection when its scope is still offered or the scope refresh fails', async () => {
    const page = open(`scope=scope-1&${param}=item-0`, ['scope-2', 'scope-1']);
    expect(await screen.findByTestId(field)).toHaveValue('이름 0');
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    page.state.scopesFail = true;
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await screen.findByText('범위 조회 실패');
    expect(screen.getByTestId(field)).toHaveValue('이름 0');
    expect(page.of('scope-2')).toEqual([]);
  });

  it('opens a link that names no scope in the first scope', async () => {
    const page = open(`${param}=item-0`, ['scope-2']);
    expect(await screen.findByTestId(field)).toHaveValue('이름 0');
    expect(page.of('scope-2')).toContain(`scope-2/${kind}/item-0`);
  });
});
