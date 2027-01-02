import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision, makeScope,
  renderWithProviders, type MockRequest,
} from './testUtils';

/** A confirmed save outdates earlier comparisons even when the next read fails, and a refused comparison closes the page. */

const ROOT = '/api/v1/pdm/scopes';
const revisions = [3, 2, 1].map((n) => makeRevision({
  revisionId: `r${n}`, revisionLabel: `A.${n}`, iteration: n, sequenceNo: n, state: 'IN_WORK',
}));
type Part = 'detail' | 'tree' | 'diff' | 'put';

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release: () => act(async () => release()) };
}

async function open() {
  const state = {
    version: 5, quantity: '2', scopes: ['scope-1'],
    /** Status of a failing answer, decided when the request arrives. */
    fail: {} as Partial<Record<Part, number>>,
    /** Delays an answer that was already calculated. */
    hold: {} as Partial<Record<Part, Promise<void>>>,
  };
  const reads: string[] = [];
  const writes: MockRequest[] = [];
  const compared: string[] = [];
  const detail = (revisionId: string | null) => makeBomDetail({
    revision: revisions.find((item) => item.revisionId === revisionId) ?? revisions[0], latestRevisionId: 'r3',
    lines: [makeLine({ quantity: !revisionId || revisionId === 'r3' ? state.quantity : '1' })],
  });
  const answer = async (part: Part, ok: () => Response) => {
    const status = state.fail[part];
    const response = status
      ? apiErrorResponse(status, status === 403 ? 'FORBIDDEN' : status === 401 ? 'UNAUTHENTICATED' : 'UNAVAILABLE', `거절 ${part} ${status}`)
      : ok();
    await state.hold[part];
    return response;
  };
  installMockFetch(async (req) => {
    if (req.pathname === ROOT) return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id, scopeVersion: state.version })) });
    const match = /^\/api\/v1\/pdm\/scopes\/([^/]+)\/(.*)$/.exec(req.pathname);
    if (!match) return undefined;
    const [, scope, path] = match;
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.method === 'PUT' && path === 'boms/bom-1') {
      writes.push(req);
      return answer('put', () => {
        state.version += 1;
        state.quantity = (req.body as { lines: Array<{ quantity: string }> }).lines[0].quantity;
        return jsonResponse({ scopeId: scope, scopeVersion: state.version, result: detail('r3') });
      });
    }
    if (req.method !== 'GET') { writes.push(req); return undefined; }
    reads.push(`${scope}/${path}`);
    const revisionId = req.params.get('revisionId');
    if (path === 'boms') return reply({ items: [detail(null)] });
    if (path === 'boms/bom-1') return answer('detail', () => reply({ item: detail(revisionId) }));
    if (path === 'boms/bom-1/tree') return answer('tree', () => reply({ item: bomTreeOf(detail(revisionId)) }));
    if (path === 'boms/bom-1/revisions') return reply({ items: revisions });
    if (path === 'boms/bom-1/diff') {
      const [from, to] = [req.params.get('fromRevisionId')!, req.params.get('toRevisionId')!];
      compared.push(`${from}-${to}`);
      return answer('diff', () => reply({ item: {
        bomId: 'bom-1', fromRevisionId: from, toRevisionId: to,
        entries: [{ lineKey: 'k1', kinds: ['QUANTITY_CHANGED'], before: makeLine({ quantity: '1' }), after: detail(to).lines[0] }],
      } }));
    }
    if (path === 'parts/part-root') return reply({ item: makePart({ id: 'part-root' }) });
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
  await screen.findByTestId('pdm-bom-diff-btn');
  const choose = (side: 'from' | 'to', value: string) => user.selectOptions(screen.getByTestId(`pdm-bom-diff-${side}`), value);
  await choose('from', 'r1');
  await choose('to', 'r3');
  return {
    state, reads, writes, compared, user, choose,
    compare: () => user.click(screen.getByTestId('pdm-bom-diff-btn')),
    edit: async () => {
      await user.click(screen.getByTestId('bom-row-/k1'));
      await user.clear(screen.getByLabelText('수량'));
      await user.type(screen.getByLabelText('수량'), '7');
    },
    save: () => user.click(screen.getByTestId('bom-save-btn')),
  };
}
type Page = Awaited<ReturnType<typeof open>>;

const entry = () => screen.queryByTestId('pdm-bom-diff-entry-k1-0');
const shown = async (quantity: string) => {
  await waitFor(() => expect(entry()).not.toBeNull());
  expect(entry()).toHaveTextContent(`${quantity} EA`);
};
const outdated = async () => {
  expect(await screen.findByTestId('pdm-bom-diff-outdated')).toBeInTheDocument();
  expect(entry()).toBeNull();
};
const savedOnce = ({ writes }: Page) => {
  expect(writes.map((req) => [req.method, req.headers.get('If-Match'), req.body.lines[0].quantity])).toEqual([['PUT', '"5"', '7']]);
};

it.each(['detail', 'tree'] as const)('drops the shown comparison when the save succeeds and the next %s read fails', async (part) => {
  const page = await open();
  await page.compare();
  await shown('2');
  await page.edit();
  await shown('2');
  page.state.fail[part] = 503;
  await page.save();
  await screen.findAllByText(`거절 ${part} 503`);
  await outdated();
  expect(screen.getByTestId('pdm-bom-diff-to')).toHaveValue('r3');
  // A new comparison belongs to the saved version, although the BOM itself still cannot be read.
  await page.compare();
  await shown('7');
  expect(screen.queryByTestId('pdm-bom-diff-outdated')).toBeNull();
  expect(page.compared).toEqual(['r1-r3', 'r1-r3']);
  savedOnce(page);
});

it('drops the shown comparison as soon as the save is confirmed, before the next read answers', async () => {
  const page = await open();
  await page.compare();
  await shown('2');
  await page.edit();
  const held = { put: gate(), detail: gate() };
  page.state.hold = { put: held.put.opened, detail: held.detail.opened };
  await page.save();
  await waitFor(() => expect(page.writes).toHaveLength(1));
  await shown('2');
  await held.put.release();
  await outdated();
  await held.detail.release();
  await outdated();
  savedOnce(page);
});

it('does not show a comparison calculated before the save that answers after it', async () => {
  const page = await open();
  await page.edit();
  const held = gate();
  page.state.hold.diff = held.opened;
  await page.compare();
  await waitFor(() => expect(page.compared).toHaveLength(1));
  page.state.fail.detail = 503;
  await page.save();
  await screen.findAllByText('거절 detail 503');
  expect(entry()).toBeNull();
  await held.release();
  await outdated();
  savedOnce(page);
});

it('keeps a comparison calculated after the save although the save answers later', async () => {
  const page = await open();
  await page.edit();
  const held = gate();
  page.state.hold.put = held.opened;
  await page.save();
  await waitFor(() => expect(page.writes).toHaveLength(1));
  await page.compare();
  await shown('7');
  page.state.fail.detail = 503;
  await held.release();
  await screen.findAllByText('거절 detail 503');
  await shown('7');
  expect(page.compared).toEqual(['r1-r3']);
  savedOnce(page);
});

it('drops a comparison of the saved revision when the save answers after another revision was opened', async () => {
  const page = await open();
  await page.edit();
  const held = gate();
  page.state.hold.put = held.opened;
  // The server commits only when it answers this time.
  const version = page.state.version;
  await page.save();
  await waitFor(() => expect(page.writes).toHaveLength(1));
  const committed = { version: page.state.version, quantity: page.state.quantity };
  Object.assign(page.state, { version, quantity: '2' });
  await page.user.selectOptions(screen.getByTestId('pdm-bom-revision-select'), 'r2');
  await waitFor(() => expect(screen.getByTestId('pdm-bom-revision-select')).toHaveValue('r2'));
  await screen.findByTestId('pdm-bom-diff-btn');
  await page.choose('from', 'r1');
  await page.choose('to', 'r3');
  await page.compare();
  await shown('2');
  Object.assign(page.state, committed);
  page.state.fail.detail = 503;
  await held.release();
  await screen.findAllByText('거절 detail 503');
  await outdated();
  savedOnce(page);
});

it('asks for a new comparison after an ordinary save and refresh', async () => {
  const page = await open();
  await page.compare();
  await shown('2');
  await page.edit();
  await page.save();
  await outdated();
  await waitFor(() => expect(screen.getByTestId('bom-save-btn')).toBeDisabled());
  await page.compare();
  await shown('7');
  expect(page.compared).toEqual(['r1-r3', 'r1-r3']);
  savedOnce(page);
});

it('keeps the comparison, the page and the draft when the save is refused', async () => {
  const page = await open();
  await page.compare();
  await shown('2');
  await page.edit();
  page.state.fail.put = 403;
  const before = page.reads.length;
  await page.save();
  await waitFor(() => expect(page.reads.slice(before)).toContain('scope-1/boms/bom-1/tree'));
  await screen.findByText('거절 put 403');
  await shown('2');
  expect(screen.queryByTestId('pdm-bom-diff-outdated')).toBeNull();
  expect(screen.queryByTestId('bom-error-state')).toBeNull();
  expect(screen.getByLabelText('수량')).toHaveValue('7');
  savedOnce(page);
});

it.each([403, 401])('closes the page when the comparison is denied with %d and reopens it only from new reads', async (status) => {
  const page = await open();
  await page.compare();
  await shown('2');
  await page.edit();
  page.state.fail.diff = status;
  await page.compare();
  expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('BOM을 읽을 권한이 없습니다');
  for (const id of ['pdm-bom-container', 'pdm-bom-diff-panel', 'pdm-bom-list', 'bom-save-btn', 'bom-row-/k1']) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
  expect(screen.queryByText(/거절 diff/)).toBeNull();
  page.state.fail = {};
  page.reads.length = 0;
  await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await screen.findByTestId('bom-row-/k1');
  expect(page.reads).toEqual(expect.arrayContaining(['scope-1/boms', 'scope-1/boms/bom-1', 'scope-1/boms/bom-1/tree']));
  expect(page.reads).not.toContain('scope-1/boms/bom-1/diff');
  await page.user.click(screen.getByTestId('bom-row-/k1'));
  expect(screen.getByLabelText('수량')).toHaveValue('2');
  expect(entry()).toBeNull();
  expect(page.writes).toEqual([]);
});

it.each(['a newer comparison', 'another selection', 'another scope'] as const)('ignores a denied comparison replaced by %s', async (by) => {
  const page = await open();
  page.state.scopes = ['scope-1', 'scope-2'];
  await page.user.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await screen.findByRole('option', { name: /scope-2/ });
  await page.compare();
  await shown('2');
  const held = gate();
  page.state.fail.diff = 403;
  page.state.hold.diff = held.opened;
  await page.compare();
  await waitFor(() => expect(page.compared).toHaveLength(2));
  page.state.fail = {};
  page.state.hold = {};
  if (by === 'a newer comparison') await page.compare();
  else if (by === 'another selection') await page.choose('to', 'r2');
  else await page.user.selectOptions(screen.getByTestId('pdm-scope-select'), 'scope-2');
  await held.release();
  if (by === 'a newer comparison') await shown('2');
  else expect(entry()).toBeNull();
  expect(await screen.findByTestId('pdm-bom-list')).toBeInTheDocument();
  expect(screen.queryByTestId('bom-error-state')).toBeNull();
  expect(screen.queryByText(/거절 diff/)).toBeNull();
  expect(page.writes).toEqual([]);
});

it('keeps the page and the draft through a temporary comparison failure', async () => {
  const page = await open();
  await page.edit();
  page.state.fail.diff = 503;
  await page.compare();
  await screen.findByText('거절 diff 503');
  expect(screen.queryByTestId('bom-error-state')).toBeNull();
  expect(screen.getByLabelText('수량')).toHaveValue('7');
  page.state.fail = {};
  await page.compare();
  await shown('2');
  expect(page.writes).toEqual([]);
});
