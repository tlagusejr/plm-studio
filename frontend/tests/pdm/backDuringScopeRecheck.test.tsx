import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope } from './testUtils';

/**
 * A scope was refused and its list of scopes is being read again when the user goes Back to an item of another scope.
 * That item was chosen on its own. Only a selection of the refused scope may be dropped. Every id exists in one scope only.
 */

const ROOT = '/api/v1/pdm/scopes';
const nameOf = (id: string) => `이름 ${id}`;
const change = (id: string) => ({
  id, number: `N-${id}`, title: nameOf(id), reason: null, ownerId: 'u-pm', status: 'DRAFT', draftRevision: 1,
  items: [], lastApprovalId: null, ecnId: null, ecrId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
});
const part = (id: string) => makePart({ id, number: `N-${id}`, name: nameOf(id) });
const document_ = (id: string) => ({ ...part(id), title: nameOf(id), file: null, checkout: null });
const PAGES = [
  { path: '/pdm/ecr', kind: 'ecrs', make: change, param: 'ecr', row: 'pdm-ecr-row-', field: 'pdm-ecr-edit-title' },
  { path: '/pdm/eco', kind: 'ecos', make: change, param: 'eco', row: 'pdm-eco-row-', field: 'pdm-eco-edit-title' },
  { path: '/pdm/parts', kind: 'parts', make: part, param: 'part', row: 'pdm-part-row-', field: 'pdm-part-edit-name' },
  { path: '/pdm/documents', kind: 'documents', make: document_, param: 'doc', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title' },
];

afterEach(() => window.history.replaceState(null, '', '/'));

describe.each(PAGES)('$path', ({ path, kind, make, param, row, field }) => {
  function open(query = '') {
    const state = { scopes: ['s1', 's2'], refuse: [] as string[], hold: null as Promise<void> | null };
    const reads: Array<{ scope: string; id?: string }> = [];
    const writes: string[] = [];
    const scopeReads = { started: 0 };
    installMockFetch(async (req) => {
      if (req.pathname === ROOT) {
        scopeReads.started += 1;
        // The server decides the answer when the request arrives. Holding only delays it.
        const body = { items: state.scopes.map((id) => makeScope({ id, name: id })) };
        await state.hold;
        return jsonResponse(body);
      }
      if (!req.pathname.startsWith(`${ROOT}/`)) return undefined;
      const [scope, collection, id, side] = req.pathname.slice(ROOT.length + 1).split('/');
      if (req.method !== 'GET') { writes.push(req.pathname); return undefined; }
      const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
      if (collection !== kind) return reply({ items: [] });
      reads.push({ scope, id });
      if (state.refuse.includes(scope)) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
      if (!id) return reply({ items: [make(`${scope}-0`), make(`${scope}-1`)], hasNext: false, page: 0, size: 50, totalItems: 2, totalPages: 1 });
      if (!id.startsWith(`${scope}-`)) return apiErrorResponse(404, 'NOT_FOUND', '대상을 찾을 수 없습니다.');
      if (!side) return reply({ item: make(id) });
      return side === 'impact' ? reply({ item: { ecoId: id, partial: false, items: [] } }) : reply({ items: [] });
    });
    let address = '';
    const Probe = () => {
      const location = useLocation();
      address = `${location.pathname}${location.search}`;
      return null;
    };
    window.history.replaceState(null, '', `${path}${query}`);
    render(
      <BrowserRouter>
        <SessionProvider initialLogin="pm"><Probe /><AppRoutes /></SessionProvider>
      </BrowserRouter>,
    );
    const user = userEvent.setup();
    return {
      state, reads, writes, scopeReads, user,
      address: () => address,
      at: (expected: string) => waitFor(() => expect(address).toBe(expected)),
      scopeIs: (id: string) => waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue(id)),
      back: () => act(async () => window.history.back()),
      pick: async (id: string) => {
        await user.click(await screen.findByTestId(`${row}${id}`));
        await waitFor(() => expect(screen.getByTestId(field)).toHaveValue(nameOf(id)));
      },
      shows: (id: string) => waitFor(() => expect(screen.getByTestId(field)).toHaveValue(nameOf(id))),
      settle: () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); }),
      misplaced: () => reads.filter((read) => read.id && !read.id.startsWith(`${read.scope}-`)),
    };
  }
  type Page = ReturnType<typeof open>;

  /** Holds every scope list read that starts from now on, each until its own release. */
  function holdScopes({ state }: Page) {
    let release!: () => void;
    state.hold = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => release());
  }
  /** Chooses the other scope after losing it, and waits for the refusal while the scope list is being read again. */
  async function enterRefusedScope(page: Page) {
    const release = holdScopes(page);
    const before = page.scopeReads.started;
    page.state.refuse = ['s2'];
    await page.user.selectOptions(screen.getByTestId('pdm-scope-select'), 's2');
    await page.at(`${path}?scope=s2`);
    expect(await screen.findByText('읽기 거절')).toBeInTheDocument();
    await waitFor(() => expect(page.scopeReads.started).toBe(before + 1));
    return release;
  }

  it.each([
    { kind: 'an address without a scope', query: '', selected: `${path}?${param}=s1-0` },
    { kind: 'an address that names the scope', query: '?scope=s1', selected: `${path}?scope=s1&${param}=s1-0` },
  ])('keeps the item that Back opens at $kind, before and after the check ends', async ({ query, selected }) => {
    const page = open(query);
    await page.pick('s1-0');
    await page.pick('s1-1');
    page.state.scopes = ['s1'];
    const release = await enterRefusedScope(page);
    const [steps, before] = [window.history.length, page.reads.length];
    await page.back();
    await page.at(selected);
    await page.shows('s1-0');
    await page.scopeIs('s1');
    await page.settle();
    expect(page.address()).toBe(selected);
    await release();
    await page.settle();
    expect(page.address()).toBe(selected);
    expect(screen.getByTestId(field)).toHaveValue(nameOf('s1-0'));
    expect(screen.queryByText('읽기 거절')).toBeNull();
    expect(screen.getByTestId('pdm-scope-select')).toHaveFocus();
    expect(window.history.length).toBe(steps);
    expect(page.reads.slice(before).every((read) => read.scope === 's1')).toBe(true);
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('drops the item when the check shows that its scope is gone too', async () => {
    const page = open();
    await page.pick('s1-0');
    await page.pick('s1-1');
    page.state.scopes = ['s0'];
    const release = await enterRefusedScope(page);
    await page.back();
    await release();
    await page.at(`${path}?scope=s0`);
    await screen.findByTestId(`${row}s0-0`);
    await page.settle();
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.reads.filter((read) => read.scope === 's0' && read.id)).toEqual([]);
    await page.pick('s0-1');
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('closes the page when the scope of that item is refused as well', async () => {
    const page = open();
    await page.pick('s1-0');
    await page.pick('s1-1');
    page.state.scopes = [];
    const release = await enterRefusedScope(page);
    page.state.refuse = ['s1', 's2'];
    await page.back();
    await page.settle();
    await release();
    expect(await screen.findByText('접근 가능한 PDM 범위가 없습니다.')).toBeInTheDocument();
    await page.settle();
    expect(screen.queryByTestId(field)).toBeNull();
    expect(screen.queryByTestId(`${row}s1-0`)).toBeNull();
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('ignores the first check when a newer one started from the keyboard answers first', async () => {
    const page = open();
    await page.pick('s1-0');
    await page.pick('s1-1');
    page.state.scopes = ['s0'];
    const releaseFirst = await enterRefusedScope(page);
    await page.back();
    await page.at(`${path}?${param}=s1-0`);
    page.state.scopes = ['s0', 's1'];
    page.state.hold = null;
    const refresh = screen.getByTestId('pdm-scope-refresh-btn');
    act(() => refresh.focus());
    await page.user.keyboard('{Enter}');
    await page.settle();
    await releaseFirst();
    await page.settle();
    expect(page.address()).toBe(`${path}?${param}=s1-0`);
    await page.shows('s1-0');
    await page.scopeIs('s1');
    expect(refresh).toHaveFocus();
    expect(page.reads.filter((read) => read.scope === 's0')).toEqual([]);
    expect(page.misplaced()).toEqual([]);
  });

  it('still drops a selection of the refused scope itself', async () => {
    const page = open();
    await page.pick('s1-0');
    await page.user.selectOptions(screen.getByTestId('pdm-scope-select'), 's2');
    await page.pick('s2-0');
    page.state.refuse = ['s2'];
    page.state.scopes = ['s1'];
    await page.user.click(screen.getByTestId(`${row}s2-1`));
    await page.at(`${path}?scope=s1`);
    await screen.findByTestId(`${row}s1-0`);
    await page.settle();
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('opens the same menu during the check without an item, and keeps the next choice', async () => {
    const page = open();
    await page.pick('s1-0');
    page.state.scopes = ['s1'];
    const release = await enterRefusedScope(page);
    await page.user.click(document.querySelector<HTMLElement>(`nav a[href="${path}"]`)!);
    await page.at(path);
    await page.scopeIs('s1');
    await page.pick('s1-1');
    await release();
    await page.settle();
    expect(page.address()).toBe(`${path}?${param}=s1-1`);
    expect(screen.getByTestId(field)).toHaveValue(nameOf('s1-1'));
    expect(page.misplaced()).toEqual([]);
  });
});
