import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope } from './testUtils';

/**
 * Back to a page that was left. Its address names no scope, so the selection must reopen in the scope it was made in,
 * even if a scope with an earlier code is now offered first. Every id exists in one scope only.
 */

const ROOT = '/api/v1/pdm/scopes';
/**
 * The scope of the case that searches the saved browser state. React Router saves a random key of at most eight letters
 * and digits there. It can contain a short id such as "s1" by chance, but never this one.
 */
const TRACED = 'traced-scope-0001';
const CODES: Record<string, string> = { s0: 'AAA-000', s1: 'PDM-001', s2: 'PDM-002', [TRACED]: 'PDM-001' };
const nameOf = (id: string) => `이름 ${id}`;
const change = (id: string) => ({
  id, number: `N-${id}`, title: nameOf(id), reason: null, ownerId: 'u-pm', status: 'DRAFT', draftRevision: 1,
  items: [], lastApprovalId: null, ecnId: null, ecrId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
});
const part = (id: string) => makePart({ id, number: `N-${id}`, name: nameOf(id) });
const document_ = (id: string) => ({ ...part(id), title: nameOf(id), file: null, checkout: null });
const MAKE: Record<string, (id: string) => object> = { ecrs: change, ecos: change, parts: part, documents: document_ };
const PAGES = [
  { path: '/pdm/ecr', away: '/pdm/parts', kind: 'ecrs', param: 'ecr', row: 'pdm-ecr-row-', field: 'pdm-ecr-edit-title' },
  { path: '/pdm/eco', away: '/pdm/parts', kind: 'ecos', param: 'eco', row: 'pdm-eco-row-', field: 'pdm-eco-edit-title' },
  { path: '/pdm/parts', away: '/pdm/documents', kind: 'parts', param: 'part', row: 'pdm-part-row-', field: 'pdm-part-edit-name' },
  { path: '/pdm/documents', away: '/pdm/parts', kind: 'documents', param: 'doc', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title' },
];

/** Everything saved in the current history entry, the router's own key included. */
const savedState = () => JSON.stringify(window.history.state);
const fullAddress = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

afterEach(() => window.history.replaceState(null, '', '/'));

describe.each(PAGES)('$path', ({ path, away, kind, param, row, field }) => {
  function open(offered: string[] = ['s1', 's2']) {
    const state = { scopes: { pm: offered } as Record<string, string[]>, refuse: null as string | null, scopesFail: false };
    const reads: Array<{ login: string; scope: string; kind: string; id?: string }> = [];
    const writes: string[] = [];
    installMockFetch((req) => {
      const login = req.demoUser ?? 'pm';
      if (req.pathname === ROOT) {
        if (req.method === 'POST') {
          state.scopes[login] = ['s0', ...state.scopes[login]];
          return jsonResponse(makeScope({ id: 's0', code: req.body.code, name: req.body.name, scopeVersion: 0 }), 201);
        }
        if (state.scopesFail) return apiErrorResponse(503, 'UNAVAILABLE', '범위 조회 실패');
        return jsonResponse({ items: state.scopes[login].map((id) => makeScope({ id, name: id, code: CODES[id] })) });
      }
      if (!req.pathname.startsWith(`${ROOT}/`)) return undefined;
      const [scope, collection, id, side] = req.pathname.slice(ROOT.length + 1).split('/');
      if (req.method !== 'GET') { writes.push(req.pathname); return undefined; }
      reads.push({ login, scope, kind: collection, id });
      if (scope === state.refuse) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
      const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
      const make = MAKE[collection];
      if (!make) return reply({ items: [] });
      if (!id) {
        return reply({ items: [make(`${scope}-0`), make(`${scope}-1`)], hasNext: false, page: 0, size: 50, totalItems: 2, totalPages: 1 });
      }
      if (!id.startsWith(`${scope}-`)) return apiErrorResponse(404, 'NOT_FOUND', '대상을 찾을 수 없습니다.');
      if (!side) return reply({ item: make(id) });
      return side === 'impact' ? reply({ item: { ecoId: id, partial: false, items: [] } }) : reply({ items: [] });
    });
    let navigate!: NavigateFunction;
    let address = '';
    const Probe = () => {
      navigate = useNavigate();
      const location = useLocation();
      address = `${location.pathname}${location.search}`;
      return null;
    };
    const mount = () => render(
      <BrowserRouter>
        <SessionProvider initialLogin="pm"><Probe /><AppRoutes /></SessionProvider>
      </BrowserRouter>,
    );
    window.history.replaceState(null, '', '/dashboard');
    const mounted = mount();
    const user = userEvent.setup();
    const at = (expected: string) => waitFor(() => expect(address).toBe(expected));
    const scopeIs = (id: string) => waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue(id));
    const menu = async (to: string) => {
      await waitFor(() => expect(document.querySelector(`nav a[href="${to}"]`)).not.toBeNull());
      await user.click(document.querySelector<HTMLElement>(`nav a[href="${to}"]`)!);
    };
    return {
      state, reads, writes, user, at, scopeIs, menu,
      address: () => address,
      reload: () => { mounted.unmount(); mount(); },
      go: (to: string) => act(async () => { await navigate(to); }),
      back: () => act(async () => window.history.back()),
      forward: () => act(async () => window.history.forward()),
      pick: async (id: string) => {
        await user.click(await screen.findByTestId(`${row}${id}`));
        await waitFor(() => expect(screen.getByTestId(field)).toHaveValue(nameOf(id)));
      },
      shows: (id: string) => waitFor(() => expect(screen.getByTestId(field)).toHaveValue(nameOf(id))),
      settle: () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); }),
      /** Reads of this page's items that were sent to a scope they do not belong to. */
      misplaced: () => reads.filter((read) => read.kind === kind && read.id && !read.id.startsWith(`${read.scope}-`)),
      itemReads: (from: number) => reads.slice(from).filter((read) => read.kind === kind && read.id),
    };
  }
  const selected = `${path}?${param}=s1-0`;

  /** Selects an item in the automatic scope and leaves for another page. */
  async function selectAndLeave(page: ReturnType<typeof open>, scope = 's1') {
    await page.menu(path);
    await page.scopeIs(scope);
    await page.pick(`${scope}-0`);
    expect(page.address()).toBe(`${path}?${param}=${scope}-0`);
    await page.menu(away);
    await page.at(away);
    await page.scopeIs(scope);
  }
  /** Creates, on the other page, a scope whose code sorts first. That page then names it in its own address. */
  async function createEarlierScope({ user, at, scopeIs }: ReturnType<typeof open>) {
    await user.click(screen.getByTestId('pdm-open-create-scope-btn'));
    await user.type(screen.getByTestId('pdm-scope-code-input'), CODES.s0);
    await user.type(screen.getByTestId('pdm-scope-name-input'), '앞선 범위');
    await user.click(screen.getByTestId('pdm-create-scope-submit'));
    await at(`${away}?scope=s0`);
    await scopeIs('s0');
  }

  it('reopens the item in its own scope on Back, Forward and Back again', async () => {
    const page = open();
    await selectAndLeave(page);
    await createEarlierScope(page);
    const steps = window.history.length;
    for (let round = 0; round < 2; round += 1) {
      const before = page.reads.length;
      await page.back();
      await page.at(selected);
      await page.shows('s1-0');
      await page.scopeIs('s1');
      await page.settle();
      expect(page.address()).toBe(selected);
      expect(new Set(page.itemReads(before).map((read) => `${read.scope} ${read.id}`))).toEqual(new Set(['s1 s1-0']));
      await page.forward();
      await page.at(`${away}?scope=s0`);
      await page.scopeIs('s0');
    }
    expect(window.history.length).toBe(steps);
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('drops the item before any request when its scope is gone on Back', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's2'];
    const [before, steps] = [page.reads.length, window.history.length];
    await page.back();
    await page.at(`${path}?scope=s0`);
    await screen.findByTestId(`${row}s0-0`);
    await page.settle();
    expect(screen.queryByTestId(field)).toBeNull();
    expect(page.itemReads(before)).toEqual([]);
    expect(window.history.length).toBe(steps);
    await page.pick('s0-1');
    expect(page.address()).toBe(`${path}?scope=s0&${param}=s0-1`);
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('closes the page when its scope is still offered but refused on Back', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1'];
    page.state.refuse = 's1';
    await page.back();
    await page.at(selected);
    expect(await screen.findByText('읽기 거절')).toBeInTheDocument();
    await page.settle();
    expect(screen.queryByTestId(field)).toBeNull();
    expect(screen.queryByTestId(`${row}s1-0`)).toBeNull();
    expect(page.reads.filter((read) => read.kind === kind && read.scope === 's0')).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('sends nothing while the scope list fails on Back, then reopens the item in its own scope', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1'];
    page.state.scopesFail = true;
    const before = page.reads.length;
    await page.back();
    await page.at(selected);
    expect((await screen.findAllByText('범위 조회 실패')).length).toBeGreaterThan(0);
    expect(page.reads.slice(before)).toEqual([]);
    page.state.scopesFail = false;
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await page.shows('s1-0');
    await page.scopeIs('s1');
    expect(page.address()).toBe(selected);
    expect(page.misplaced()).toEqual([]);
  });

  it('follows a scope chosen after Back, and keeps that choice in the history', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1', 's2'];
    await page.back();
    await page.shows('s1-0');
    await page.user.selectOptions(screen.getByTestId('pdm-scope-select'), 's2');
    await page.at(`${path}?scope=s2`);
    await page.pick('s2-1');
    await page.menu(away);
    await page.at(away);
    await page.back();
    await page.at(`${path}?scope=s2&${param}=s2-1`);
    await page.shows('s2-1');
    await page.scopeIs('s2');
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('stays in the reopened scope when the same menu is used after Back', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1'];
    await page.back();
    await page.shows('s1-0');
    await page.menu(path);
    await page.at(path);
    await page.scopeIs('s1');
    await page.pick('s1-1');
    expect(page.address()).toBe(`${path}?${param}=s1-1`);
    expect(page.misplaced()).toEqual([]);
  });

  it('reads the item again on Back without the discarded edit', async () => {
    const page = open();
    await page.menu(path);
    await page.pick('s1-0');
    await page.user.type(screen.getByTestId(field), ' 초안');
    await page.menu(away);
    await page.user.click(await screen.findByTestId('unsaved-leave-btn'));
    await page.at(away);
    page.state.scopes.pm = ['s0', 's1'];
    await page.back();
    await page.at(selected);
    await page.shows('s1-0');
    await page.settle();
    expect(screen.getByTestId(field)).toHaveValue(nameOf('s1-0'));
    expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull();
    expect(page.misplaced()).toEqual([]);
    expect(page.writes).toEqual([]);
  });

  it('opens a new link without a scope in the first offered scope', async () => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1'];
    await page.go(`${path}?${param}=s0-1`);
    await page.shows('s0-1');
    await page.scopeIs('s0');
    expect(page.address()).toBe(`${path}?${param}=s0-1`);
    expect(page.misplaced()).toEqual([]);
  });

  it.each(['another user', 'the same user signed in again'])('does not carry the scope over to %s', async (next) => {
    const page = open();
    await selectAndLeave(page);
    page.state.scopes.pm = ['s0', 's1'];
    page.state.scopes.qa = ['s0', 's1'];
    await page.user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await page.scopeIs('s0');
    if (next !== 'another user') {
      await page.user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
      await page.scopeIs('s0');
    }
    const before = page.reads.length;
    await page.back();
    await waitFor(() => expect(page.address().startsWith(path)).toBe(true));
    await screen.findByTestId(`${row}s0-0`);
    await page.settle();
    await page.scopeIs('s0');
    expect(screen.queryByTestId(field)).toBeNull();
    expect(new Set(page.reads.slice(before).map((read) => `${read.login} ${read.scope}`)))
      .toEqual(new Set([`${next === 'another user' ? 'qa' : 'pm'} s0`]));
    expect(page.writes).toEqual([]);
  });

  it('forgets the scope on a full reload and leaves nothing in the browser', async () => {
    const page = open([TRACED, 's2']);
    const traced = `${path}?${param}=${TRACED}-0`;
    await selectAndLeave(page, TRACED);
    const kept = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]);
    expect(kept).not.toContain(TRACED);
    page.state.scopes.pm = ['s0', TRACED];
    await page.back();
    await page.at(traced);
    await page.settle();
    expect(savedState()).not.toContain(TRACED);
    expect(fullAddress()).toBe(traced);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])).toBe(kept);
    page.reload();
    await screen.findByTestId(`${row}s0-0`);
    await page.scopeIs('s0');
    expect(page.address()).toBe(traced);
  });
});

describe('the search for the traced scope', () => {
  const entry = { usr: null, key: 'ywjj3ks1', idx: 2 };

  it('is not confused by a random router key that contains a short scope id', () => {
    window.history.replaceState(entry, '', '/');
    expect(savedState()).toContain('s1');
    expect(savedState()).not.toContain(TRACED);
    expect(TRACED.length).toBeGreaterThan(8);
  });

  it.each([
    ['the page state', { ...entry, usr: TRACED }],
    ['nested page state', { ...entry, usr: { from: [{ scope: { id: TRACED } }] } }],
    ['a nested field named key', { ...entry, usr: { key: `${TRACED}-0` } }],
    ['a field name', { ...entry, usr: { [TRACED]: true } }],
    ['a key that the app passed to the router', { ...entry, key: TRACED }],
    ['the masked address', { ...entry, masked: { pathname: '/pdm/eco', search: `?scope=${TRACED}`, hash: '' } }],
    ['any other field', { ...entry, scope: TRACED }],
  ])('finds it in %s', (_where, state) => {
    window.history.replaceState(state, '', '/');
    expect(savedState()).toContain(TRACED);
  });

  it.each([`/${TRACED}`, `?scope=${TRACED}`, `#${TRACED}`])('sees %s in the full address', (added) => {
    window.history.replaceState(entry, '', `/pdm/eco${added}`);
    expect(fullAddress()).toBe(`/pdm/eco${added}`);
  });
});
