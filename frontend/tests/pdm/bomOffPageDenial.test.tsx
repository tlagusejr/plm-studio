import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../lateWriteHarness';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeScope, typeAndCheckSearchDelay, type MockRequest,
} from './testUtils';

/**
 * The selected BOM is not on the list page shown, so the page asks for its owner by ID. The server answers that request with
 * the same scope read check as the list itself: a refusal means the whole scope can no longer be read.
 */

const ROOT = '/api/v1/pdm/scopes';
const TOTAL = 60;
const SELECTED = 'bom-3';
const bomOf = (id: string, quantity = '2') => makeBomDetail({
  id, rootPartNumber: `N-${id}`, rootPartName: `이름 ${id}`, lines: [makeLine({ quantity })],
});
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release: () => act(async () => release()) };
}

async function open() {
  const state = {
    scopes: ['scope-1', 'scope-2'],
    quantity: '2',
    /** Status of the next owner lookups, decided when each request arrives. */
    lookup: 200,
    holdLookup: null as Promise<void> | null,
    holdSave: null as Promise<void> | null,
  };
  const calls = { scopes: 0, lookups: [] as string[], searches: [] as string[], reads: [] as string[], writes: [] as MockRequest[] };
  installMockFetch(async (req) => {
    if (req.pathname === ROOT) {
      calls.scopes += 1;
      return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id })) });
    }
    const match = /^\/api\/v1\/pdm\/scopes\/([^/]+)\/(.*)$/.exec(req.pathname);
    if (!match) return undefined;
    const [, scope, path] = match;
    const [, id, side] = path.split('/');
    const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
    if (req.method !== 'GET') {
      calls.writes.push(req);
      await state.holdSave;
      state.quantity = (req.body as { lines: Array<{ quantity: string }> }).lines[0].quantity;
      return jsonResponse({ scopeId: scope, scopeVersion: 6, result: bomOf(id, state.quantity) });
    }
    calls.reads.push(`${scope}/${path}`);
    if (path === 'boms') {
      const q = req.params.get('q') ?? '';
      if (/^bom-\d+$/.test(q)) {
        calls.lookups.push(`${scope}/${q}`);
        const status = state.lookup;
        await state.holdLookup;
        if (status !== 200) return apiErrorResponse(status, status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', `소유자 조회 ${status}`);
      } else if (q) calls.searches.push(q);
      const rows = Array.from({ length: TOTAL }, (_, i) => bomOf(`${scope === 'scope-1' ? 'bom' : 'other'}-${i}`, state.quantity))
        .filter((bom) => !q || bom.id === q || bom.rootPartName.includes(q));
      const [page, size] = [Number(req.params.get('page')), Number(req.params.get('size'))];
      return reply({ items: rows.slice(page * size, (page + 1) * size), page, size, totalItems: rows.length, totalPages: Math.ceil(rows.length / size) });
    }
    if (path === 'parts/part-root') return reply({ item: makePart({ id: 'part-root' }) });
    if (!id || !path.startsWith('boms/')) return reply({ items: [], page: 0, size: 50, totalItems: 0, totalPages: 0 });
    const bom = bomOf(id, state.quantity);
    if (!side) return reply({ item: bom });
    if (side === 'tree') return reply({ item: bomTreeOf(bom) });
    return side === 'revisions' ? reply({ items: [bom.revision] }) : undefined;
  });
  const user = userEvent.setup();
  const app = renderApp('/pdm/bom?scope=scope-1');
  const select = async (id: string) => {
    await user.click(await screen.findByTestId(`pdm-bom-row-${id}`));
    await waitFor(() => expect(app.path()).toContain(`bom=${id}`));
    await screen.findByTestId('bom-row-/k1');
  };
  await select(SELECTED);
  return {
    state, calls, user, app, select,
    nextPage: async () => {
      await waitFor(() => expect(screen.getByTestId('pdm-list-next')).not.toHaveAttribute('aria-disabled'));
      await user.click(screen.getByTestId('pdm-list-next'));
      await screen.findByTestId('pdm-bom-row-bom-55');
    },
    filter: async () => {
      await typeAndCheckSearchDelay(screen.getByTestId('pdm-bom-filter-input'), '이름 bom-5', () => calls.searches.length);
      await waitFor(() => expect(screen.queryByTestId(`pdm-bom-row-${SELECTED}`)).toBeNull());
      await screen.findByTestId('pdm-bom-row-bom-55');
    },
    asked: (times = 1) => waitFor(() => expect(calls.lookups).toEqual(Array(times).fill(`scope-1/${SELECTED}`))),
    edit: async (value: string) => {
      await user.click(screen.getByTestId('bom-row-/k1'));
      await user.clear(screen.getByLabelText('수량'));
      await user.type(screen.getByLabelText('수량'), value);
    },
    settle: () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); }),
  };
}
type Page = Awaited<ReturnType<typeof open>>;

/** The list, the BOM and any draft are gone, and only the refusal is left. */
async function closed({ calls, settle }: Page) {
  expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('BOM을 읽을 권한이 없습니다');
  await waitFor(() => expect(calls.scopes).toBe(2));
  await settle();
  expect(screen.queryByTestId('pdm-bom-list')).toBeNull();
  expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
  expect(screen.queryByTestId('bom-save-btn')).toBeNull();
  expect(screen.queryByText(`N-${SELECTED}`)).toBeNull();
  expect(calls.scopes).toBe(2);
}

describe('an owner lookup that is refused', () => {
  it.each(['another list page', 'a filter'])('closes the whole page after %s hid the selected BOM, until the user refreshes', async (by) => {
    const page = await open();
    const held = gate();
    page.state.lookup = 403;
    page.state.holdLookup = held.opened;
    await (by === 'a filter' ? page.filter() : page.nextPage());
    await page.asked();
    await held.release();
    await closed(page);
    expect(document.activeElement).not.toBe(document.body);
    expect(page.calls.lookups).toHaveLength(1);
    page.state.lookup = 200;
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await screen.findByTestId('bom-row-/k1');
    expect(screen.queryByTestId('bom-error-state')).toBeNull();
    expect(page.app.path()).toBe(`/pdm/bom?scope=scope-1&bom=${SELECTED}`);
    expect(page.calls.writes).toEqual([]);
  });

  it('opens the remaining scope without the old selection when the refused one is no longer offered', async () => {
    const page = await open();
    page.state.lookup = 403;
    page.state.scopes = ['scope-2'];
    const held = gate();
    page.state.holdLookup = held.opened;
    await page.nextPage();
    await page.asked();
    expect(screen.getByTestId('pdm-bom-container')).toBeInTheDocument();
    await held.release();
    await screen.findByTestId('pdm-bom-row-other-0');
    await page.settle();
    expect(page.app.path()).toBe('/pdm/bom?scope=scope-2');
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    expect(page.calls.reads.filter((read) => read.startsWith('scope-2/') && read.includes('bom-'))).toEqual([]);
    expect(page.calls.writes).toEqual([]);
  });

  it('closes the page when the refusal arrives late, and does not bring the draft back', async () => {
    const page = await open();
    const held = gate();
    page.state.lookup = 403;
    page.state.holdLookup = held.opened;
    await page.nextPage();
    await page.asked();
    await page.edit('7');
    await held.release();
    await closed(page);
    page.state.lookup = 200;
    page.state.holdLookup = null;
    await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await page.user.click(await screen.findByTestId('bom-row-/k1'));
    expect(screen.getByLabelText('수량')).toHaveValue('2');
    expect(screen.queryByTestId('bom-dirty-badge')).toBeNull();
    expect(page.calls.writes).toEqual([]);
  });

  it('closes the page during a save and neither repeats the save nor reopens when it ends', async () => {
    const page = await open();
    const [lookup, save] = [gate(), gate()];
    page.state.lookup = 403;
    page.state.holdLookup = lookup.opened;
    page.state.holdSave = save.opened;
    await page.nextPage();
    await page.asked();
    await page.edit('7');
    await page.user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(page.calls.writes).toHaveLength(1));
    await lookup.release();
    await closed(page);
    await save.release();
    await page.settle();
    expect(screen.getByTestId('bom-error-state')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    expect(page.calls.writes).toHaveLength(1);
  });
});

describe('an owner lookup that does not end the current visit', () => {
  it.each(['another BOM was selected', 'the list shows the BOM again'])('ignores a late refusal after %s', async (by) => {
    const page = await open();
    const held = gate();
    page.state.lookup = 403;
    page.state.holdLookup = held.opened;
    await page.nextPage();
    await page.asked();
    if (by === 'another BOM was selected') await page.select('bom-55');
    else {
      await page.user.click(screen.getByTestId('pdm-list-previous'));
      await screen.findByTestId(`pdm-bom-row-${SELECTED}`);
    }
    await page.edit('9');
    await held.release();
    await page.settle();
    expect(screen.queryByTestId('bom-error-state')).toBeNull();
    expect(screen.getByLabelText('수량')).toHaveValue('9');
    expect(page.calls.scopes).toBe(1);
    expect(page.calls.writes).toEqual([]);
  });

  it('keeps the BOM and its draft after a temporary failure, and still saves once', async () => {
    const page = await open();
    page.state.lookup = 503;
    await page.nextPage();
    await page.asked();
    await page.edit('7');
    await page.settle();
    expect(screen.queryByTestId('bom-error-state')).toBeNull();
    expect(screen.getByLabelText('수량')).toHaveValue('7');
    expect(screen.getByTestId('pdm-bom-row-bom-55')).toBeInTheDocument();
    await page.user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(page.calls.writes).toHaveLength(1));
    await page.settle();
    expect(page.calls.writes.map((req) => [req.method, req.pathname, req.ifMatch])).toEqual([['PUT', `${ROOT}/scope-1/boms/${SELECTED}`, '"5"']]);
  });
});
