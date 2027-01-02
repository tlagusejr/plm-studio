import { useLayoutEffect, useState, type ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router, UNSAFE_createMemoryHistory as createMemoryHistory, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope } from './testUtils';

/** The menu opens these pages without a scope. A selection belongs to the scope it was made in, and only to that one. */

const ROOT = '/api/v1/pdm/scopes';

/** A MemoryRouter that can hold an address change before it is drawn, as a busy page does with the router's low-priority update. */
type Gate = { held: boolean; waiting: (() => void) | null };
function HeldRouter({ address, gate, children }: { address: string; gate: Gate; children: ReactNode }) {
  const [history] = useState(() => createMemoryHistory({ initialEntries: [address], v5Compat: true }));
  const [drawn, setDrawn] = useState({ action: history.action, location: history.location });
  useLayoutEffect(() => history.listen(({ action, location }) => {
    const draw = () => setDrawn({ action, location });
    if (gate.held) gate.waiting = draw;
    else draw();
  }), [history, gate]);
  return <Router navigator={history} location={drawn.location} navigationType={drawn.action}>{children}</Router>;
}
const change = (i: number) => ({
  id: `item-${i}`, number: `N-${i}`, title: `이름 ${i}`, reason: null, ownerId: 'u-pm', status: 'DRAFT', draftRevision: 1,
  items: [], lastApprovalId: null, ecnId: null, ecrId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
});
const part = (i: number) => makePart({ id: `item-${i}`, number: `N-${i}`, name: `이름 ${i}` });
const PAGES = [
  { path: '/pdm/ecr', kind: 'ecrs', make: change, param: 'ecr', row: 'pdm-ecr-row-', field: 'pdm-ecr-edit-title', search: false },
  { path: '/pdm/eco', kind: 'ecos', make: change, param: 'eco', row: 'pdm-eco-row-', field: 'pdm-eco-edit-title', search: false },
  { path: '/pdm/parts', kind: 'parts', make: part, param: 'part', row: 'pdm-part-row-', field: 'pdm-part-edit-name', search: true },
  { path: '/pdm/documents', kind: 'documents', make: (i: number) => ({ ...part(i), title: `이름 ${i}`, file: null, checkout: null }),
    param: 'doc', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title', search: true },
];

describe.each(PAGES)('$path', ({ path, kind, make, param, row, field, search }) => {
  function open(address: string, scopes: string[], held = false) {
    const gate: Gate = { held, waiting: null };
    const state = { scopes, deny: null as string | null };
    const reads: string[] = [];
    const writes: string[] = [];
    installMockFetch((req) => {
      if (req.pathname === ROOT) return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id })) });
      if (!req.pathname.startsWith(`${ROOT}/`)) return undefined;
      const target = req.pathname.slice(ROOT.length + 1);
      if (req.method !== 'GET') { writes.push(target); return undefined; }
      const [scope, collection, id, side] = target.split('/');
      reads.push(id ? target : `${target}${req.params.get('q') ? `?q=${req.params.get('q')}` : ''}`);
      if (scope === state.deny) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
      const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
      if (collection !== kind) return undefined;
      if (!id) return reply({ items: [make(0), make(1)], hasNext: false, page: 0, size: 50, totalItems: 2, totalPages: 1 });
      if (!side) return reply({ item: make(Number(id.slice(-1))) });
      return side === 'impact' ? reply({ item: { ecoId: id, partial: false, items: [] } }) : reply({ items: [] });
    });
    let navigate!: NavigateFunction;
    let current = '';
    const Probe = () => {
      navigate = useNavigate();
      const location = useLocation();
      current = `${location.pathname}${location.search}`;
      return null;
    };
    render(
      <HeldRouter address={address} gate={gate}>
        <SessionProvider initialLogin="pm"><Probe /><AppRoutes /></SessionProvider>
      </HeldRouter>,
    );
    const user = userEvent.setup();
    return {
      state, writes, user,
      release: () => act(async () => { gate.held = false; gate.waiting?.(); }),
      address: () => new URL(current, 'http://localhost'),
      back: () => act(async () => { await navigate(-1); }),
      menu: async () => {
        await waitFor(() => expect(document.querySelector(`nav a[href="${path}"]`)).not.toBeNull());
        await user.click(document.querySelector<HTMLElement>(`nav a[href="${path}"]`)!);
      },
      pick: async (i: number) => {
        await user.click(await screen.findByTestId(`${row}item-${i}`));
        await waitFor(() => expect(screen.getByTestId(field)).toHaveValue(`이름 ${i}`));
      },
      refreshScopes: () => user.click(screen.getByTestId('pdm-scope-refresh-btn')),
      of: (scope: string) => reads.filter((read) => read.startsWith(`${scope}/`)),
    };
  }
  type Page = ReturnType<typeof open>;
  const movedOn = async (page: Page) => {
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    await screen.findByTestId(`${row}item-0`);
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.of('scope-2')).toEqual([`scope-2/${kind}`]);
    await page.pick(1);
    expect(page.address().searchParams.get(param)).toBe('item-1');
    expect(page.address().searchParams.get('scope')).toBe('scope-2');
    expect(page.of('scope-2').filter((read) => read.includes('item-0'))).toEqual([]);
    expect(page.writes).toEqual([]);
  };

  it('does not send a selection made from the menu to the scope that replaces a lost one', async () => {
    const page = open('/dashboard', ['scope-1', 'scope-2']);
    await page.menu();
    await page.pick(0);
    page.state.scopes = ['scope-2'];
    await page.refreshScopes();
    await movedOn(page);
  });

  it('does not send the selection of a link without a scope to the scope that replaces a lost one', async () => {
    const page = open(`${path}?${param}=item-0`, ['scope-1', 'scope-2']);
    await waitFor(() => expect(screen.getByTestId(field)).toHaveValue('이름 0'));
    page.state.scopes = ['scope-2'];
    await page.refreshScopes();
    await movedOn(page);
  });

  it('does not send an earlier selection of the lost scope when going back to it', async () => {
    const page = open('/dashboard', ['scope-1', 'scope-2']);
    await page.menu();
    await page.pick(0);
    await page.pick(1);
    page.state.scopes = ['scope-2'];
    await page.refreshScopes();
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    await screen.findByTestId(`${row}item-0`);
    await page.back();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.address().searchParams.get(param)).toBeNull();
    expect(new Set(page.of('scope-2'))).toEqual(new Set([`scope-2/${kind}`]));
    expect(page.writes).toEqual([]);
  });

  it('does not send it after the lost scope was refused first', async () => {
    const page = open('/dashboard', ['scope-1', 'scope-2']);
    await page.menu();
    await page.pick(0);
    page.state.deny = 'scope-1';
    page.state.scopes = ['scope-2'];
    await page.user.click(screen.getByTestId(`${row}item-1`));
    await movedOn(page);
  });

  it('keeps the first selection under a link whose scope is not offered', async () => {
    const page = open(`${path}?scope=scope-1`, ['scope-2']);
    await screen.findByTestId(`${row}item-0`);
    await page.pick(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(screen.getByTestId(field)).toHaveValue('이름 1');
    expect(page.address().searchParams.get(param)).toBe('item-1');
    expect(page.address().searchParams.get('scope')).toBe('scope-2');
    expect(page.of('scope-2').filter((read) => read === `scope-2/${kind}/item-1`)).toHaveLength(1);
    expect(page.writes).toEqual([]);
  });

  it('keeps a first selection offered while the address is still being corrected', async () => {
    const page = open(`${path}?scope=scope-1`, ['scope-2'], true);
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    const offered = screen.queryByTestId(`${row}item-1`);
    if (offered) await page.user.click(offered);
    await page.release();
    if (!offered) await page.user.click(await screen.findByTestId(`${row}item-1`));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(screen.getByTestId(field)).toHaveValue('이름 1');
    expect(page.address().searchParams.get(param)).toBe('item-1');
    expect(page.address().searchParams.get('scope')).toBe('scope-2');
    expect(page.writes).toEqual([]);
  });

  it('keeps an edited draft through a scope refresh that still offers its scope', async () => {
    const page = open('/dashboard', ['scope-1', 'scope-2']);
    await page.menu();
    await page.pick(0);
    await page.user.type(screen.getByTestId(field), ' 초안');
    await page.refreshScopes();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(screen.getByTestId(field)).toHaveValue('이름 0 초안');
    expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull();
    expect(page.of('scope-2')).toEqual([]);
  });

  it('goes back through selections in the same scope one step at a time', async () => {
    const page = open('/dashboard', ['scope-1', 'scope-2']);
    await page.menu();
    await page.pick(0);
    await page.pick(1);
    await page.back();
    await waitFor(() => expect(screen.getByTestId(field)).toHaveValue('이름 0'));
    await page.back();
    await waitFor(() => expect(screen.queryByTestId(field)).toBeNull());
    expect(page.address().pathname).toBe(path);
    expect(page.address().searchParams.get(param)).toBeNull();
    await page.back();
    expect(page.address().pathname).toBe('/dashboard');
    expect(page.of('scope-2')).toEqual([]);
  });

  it('keeps the search text when the scope of a link is not offered', async () => {
    const page = open(`${path}?scope=scope-1&q=abc&${param}=item-0`, ['scope-2']);
    await screen.findByTestId(`${row}item-0`);
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.address().searchParams.get('q')).toBe('abc');
    expect(page.address().searchParams.get('scope')).toBe('scope-2');
    expect(page.of('scope-2')).toEqual([search ? `scope-2/${kind}?q=abc` : `scope-2/${kind}`]);
    const fields = within(screen.getByRole('main')).queryAllByRole('textbox');
    const searchButton = within(screen.getByRole('main')).queryByRole('button', { name: '검색' });
    if (search) {
      expect(fields).toHaveLength(1);
      expect(fields[0]).toHaveValue('abc');
      expect(searchButton).toBeEnabled();
    } else {
      // These pages have no search. The text stays in the address only, and the whole list is offered instead.
      expect(fields).toEqual([]);
      expect(searchButton).toBeNull();
      expect(screen.getByTestId(`${row}item-1`)).toBeInTheDocument();
    }
    await page.pick(1);
    expect(page.address().searchParams.get(param)).toBe('item-1');
    expect(page.address().searchParams.get('q')).toBe('abc');
    expect(page.address().searchParams.get('scope')).toBe('scope-2');
    expect(page.of('scope-2').filter((read) => read.includes('item-0'))).toEqual([]);
    expect(page.of('scope-1')).toEqual([]);
    expect(page.writes).toEqual([]);
  });
});
