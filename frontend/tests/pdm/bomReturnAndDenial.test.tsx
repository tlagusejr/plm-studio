import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../lateWriteHarness';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision, makeScope,
  type MockRequest,
} from './testUtils';

/** The real route, menu and leave prompt: a save that commits after its editor was left, and focus after a refused read. */

const ROOT = '/api/v1/pdm/scopes';
const X = '/pdm/bom?scope=scope-1&bom=bom-x';
const revisions = [3, 2, 1].map((n) => makeRevision({
  revisionId: `r${n}`, revisionLabel: `A.${n}`, iteration: n, sequenceNo: n, state: 'IN_WORK',
}));

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release: () => act(async () => release()) };
}

async function open(address = X) {
  const state = {
    version: 5,
    quantity: { 'bom-x': '2', 'bom-y': '4' } as Record<string, string>,
    scopes: ['scope-1', 'scope-2'],
    /** The save reaches the server at once but is decided only when this opens. */
    commit: gate(),
    refuseSave: null as number | null,
    /** Status of a failing read by the end of its path. */
    fail: {} as Record<string, number>,
    /** Delays a read that was already calculated. */
    hold: {} as Record<string, Promise<void>>,
  };
  const reads: Array<{ path: string; login: string | null }> = [];
  const writes: MockRequest[] = [];
  const detail = (id: string, revisionId: string | null) => makeBomDetail({
    id, rootPartNumber: id.toUpperCase(), latestRevisionId: 'r3',
    revision: revisions.find((item) => item.revisionId === revisionId) ?? revisions[0],
    lines: [makeLine({ quantity: !revisionId || revisionId === 'r3' ? state.quantity[id] : '1' })],
  });
  installMockFetch(async (req) => {
    if (req.pathname === ROOT) {
      return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id, scopeVersion: state.version })) });
    }
    const match = /^\/api\/v1\/pdm\/scopes\/([^/]+)\/(.*)$/.exec(req.pathname);
    if (!match) return undefined;
    const [, scope, path] = match;
    const [, id, side] = path.split('/');
    if (req.method !== 'GET') {
      writes.push(req);
      await state.commit.opened;
      if (state.refuseSave) return apiErrorResponse(state.refuseSave, state.refuseSave === 403 ? 'FORBIDDEN' : 'STALE_VERSION', '저장 거절');
      state.version += 1;
      state.quantity[id] = (req.body as { lines: Array<{ quantity: string }> }).lines[0].quantity;
      return jsonResponse({ scopeId: scope, scopeVersion: state.version, result: detail(id, 'r3') });
    }
    reads.push({ path: `${scope}/${path}`, login: req.demoUser });
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    const key = path.startsWith('boms/') ? side ?? 'detail' : path;
    const revisionId = req.params.get('revisionId');
    const answer = () => {
      const status = state.fail[key];
      if (status) return apiErrorResponse(status, status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', `거절 ${key} ${status}`);
      if (path === 'boms') return reply({ items: [detail('bom-x', null), detail('bom-y', null)] });
      if (path === 'parts/part-root') return reply({ item: makePart({ id: 'part-root' }) });
      if (path === 'parts') return reply({ items: [], page: 0, size: 50, totalItems: 0, totalPages: 0 });
      if (key === 'detail') return reply({ item: detail(id, revisionId) });
      if (key === 'tree') return reply({ item: bomTreeOf(detail(id, revisionId)) });
      if (key === 'revisions') return reply({ items: revisions });
      if (key === 'diff') {
        const [from, to] = [req.params.get('fromRevisionId')!, req.params.get('toRevisionId')!];
        return reply({ item: {
          bomId: id, fromRevisionId: from, toRevisionId: to,
          entries: [{ lineKey: 'k1', kinds: ['QUANTITY_CHANGED'], before: makeLine({ quantity: '1' }), after: detail(id, to).lines[0] }],
        } });
      }
      return undefined;
    };
    const response = answer();
    await state.hold[key];
    return response;
  });
  const user = userEvent.setup();
  const app = renderApp(address);
  const ready = async () => {
    await screen.findByTestId('bom-row-/k1');
    await screen.findByTestId('pdm-bom-diff-from');
  };
  await ready();
  return {
    state, reads, writes, user, app, ready,
    menu: (path: string) => user.click(document.querySelector<HTMLElement>(`nav a[href="${path}"]`)!),
    compare: async () => {
      await user.selectOptions(screen.getByTestId('pdm-bom-diff-from'), 'r1');
      await user.selectOptions(screen.getByTestId('pdm-bom-diff-to'), 'r3');
      await user.click(screen.getByTestId('pdm-bom-diff-btn'));
    },
    edit: async (value: string) => {
      await user.click(screen.getByTestId('bom-row-/k1'));
      await user.clear(screen.getByLabelText('수량'));
      await user.type(screen.getByLabelText('수량'), value);
    },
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
/** The scope version in the page header and the quantity in the tree, which a user reads without opening anything. */
const displayed = async (version: number, amount: string) => {
  await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent(new RegExp(`v${version}$`)));
  await waitFor(() => expect(screen.getByTestId('bom-row-/k1')).toHaveTextContent(`${amount} EA`));
};
const quantity = async (page: Page) => {
  await page.user.click(screen.getByTestId('bom-row-/k1'));
  return (screen.getByLabelText('수량') as HTMLInputElement).value;
};
const savedOnce = ({ writes }: Page) => {
  expect(writes.map((req) => [req.method, req.pathname, req.ifMatch, req.body.lines[0].quantity]))
    .toEqual([['PUT', `${ROOT}/scope-1/boms/bom-x`, '"5"', '7']]);
};

/** Edits X to 7, sends the save and leaves through the real prompt while the server has not decided it. */
async function leaveWhileSaving(page: Page, go: () => Promise<void>) {
  await page.edit('7');
  await page.user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(page.writes).toHaveLength(1));
  await go();
  await page.user.click(await screen.findByTestId('unsaved-leave-btn'));
  await waitFor(() => expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull());
}
const toY = (page: Page) => async () => { await page.user.click(screen.getByTestId('pdm-bom-row-bom-y')); };
async function backToX(page: Page) {
  await waitFor(() => expect(page.app.path()).toContain('bom=bom-y'));
  await page.ready();
  await page.user.click(screen.getByTestId('pdm-bom-row-bom-x'));
  await waitFor(() => expect(page.app.path()).toBe(X));
  await page.ready();
}

describe('a save that commits after its editor was left', () => {
  it.each(['another BOM', 'another page'] as const)('hides the old comparison and reads the saved BOM after returning from %s', async (by) => {
    const page = await open();
    if (by === 'another BOM') {
      await leaveWhileSaving(page, toY(page));
      await backToX(page);
    } else {
      await leaveWhileSaving(page, () => page.menu('/pdm/parts'));
      await waitFor(() => expect(page.app.path()).toBe('/pdm/parts'));
      await page.app.go(X);
      await page.ready();
    }
    await page.compare();
    await shown('2');
    await displayed(5, '2');
    await page.state.commit.release();
    await outdated();
    await displayed(6, '7');
    expect(await quantity(page)).toBe('7');
    expect(screen.getByTestId('bom-base-version')).toHaveTextContent('v6');
    expect(screen.queryByTestId('bom-dirty-badge')).toBeNull();
    expect(page.app.path()).toBe(X);
    await page.compare();
    await shown('7');
    savedOnce(page);
  });

  it.each(['detail', 'tree'])('hides the old comparison although the next %s read fails', async (part) => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await backToX(page);
    await page.compare();
    await shown('2');
    page.state.fail[part] = 503;
    await page.state.commit.release();
    await outdated();
    // The rows could not be read again, so they stay under a warning with an explicit retry.
    expect(await screen.findByTestId('bom-refresh-error-banner')).toBeInTheDocument();
    expect(screen.getByTestId('bom-refresh-retry-btn')).toBeEnabled();
    await displayed(6, '2');
    await page.compare();
    await shown('7');
    page.state.fail = {};
    await page.user.click(screen.getByTestId('bom-refresh-retry-btn'));
    await displayed(6, '7');
    expect(screen.queryByTestId('bom-refresh-error-banner')).toBeNull();
    savedOnce(page);
  });

  it('does not show the older read of the reopened BOM that finishes after the save', async () => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await backToX(page);
    const older = gate();
    page.state.hold.detail = older.opened;
    await page.user.click(screen.getByTestId('pdm-bom-reload-btn'));
    await screen.findByTestId('bom-refreshing-banner');
    page.state.hold = {};
    await page.state.commit.release();
    await waitFor(async () => expect(await quantity(page)).toBe('7'));
    await older.release();
    expect(await quantity(page)).toBe('7');
    await page.compare();
    await shown('7');
    savedOnce(page);
  });

  it('keeps a new draft and its focus, and offers the saved BOM as a conflict', async () => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await backToX(page);
    await page.edit('9');
    const input = screen.getByLabelText('수량');
    expect(input).toHaveFocus();
    await page.state.commit.release();
    await screen.findByTestId('bom-conflict-banner');
    expect(screen.getByLabelText('수량')).toHaveValue('9');
    expect(screen.getByLabelText('수량')).toHaveFocus();
    expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull();
    expect(page.app.path()).toBe(X);
    savedOnce(page);
  });

  it('hides the old comparison under a pinned earlier revision without leaving that revision', async () => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await waitFor(() => expect(page.app.path()).toContain('bom=bom-y'));
    await page.app.go(`${X}&bomRev=r2`);
    await page.ready();
    await waitFor(() => expect(screen.getByTestId('pdm-bom-revision-select')).toHaveValue('r2'));
    await page.compare();
    await shown('2');
    await page.state.commit.release();
    await outdated();
    expect(page.app.path()).toBe(`${X}&bomRev=r2`);
    expect(screen.getByTestId('pdm-bom-revision-select')).toHaveValue('r2');
    savedOnce(page);
  });

  it('closes the reopened BOM when reading it after the save is refused', async () => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await backToX(page);
    await page.compare();
    await shown('2');
    page.state.fail = { detail: 403 };
    await page.state.commit.release();
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('BOM을 읽을 권한이 없습니다');
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    expect(entry()).toBeNull();
    savedOnce(page);
  });

  it.each(['another BOM', 'another scope', 'another account'] as const)('leaves %s as it is', async (where) => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await waitFor(() => expect(page.app.path()).toContain('bom=bom-y'));
    await page.ready();
    if (where === 'another scope') await page.app.go('/pdm/bom?scope=scope-2&bom=bom-x');
    if (where === 'another account') {
      await page.user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
      await page.app.go(X);
    }
    await page.ready();
    await page.compare();
    const before = where === 'another BOM' ? '4' : '2';
    await shown(before);
    const address = page.app.path();
    page.reads.length = 0;
    await page.state.commit.release();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    await shown(before);
    expect(screen.queryByTestId('pdm-bom-diff-outdated')).toBeNull();
    expect(page.reads.filter(({ path }) => path.startsWith('scope-'))).toEqual([]);
    expect(page.app.path()).toBe(address);
    savedOnce(page);
  });

  it.each([403, 409])('changes nothing after returning when the save is refused with %d', async (status) => {
    const page = await open();
    await leaveWhileSaving(page, toY(page));
    await backToX(page);
    await page.compare();
    await shown('2');
    page.state.refuseSave = status;
    page.reads.length = 0;
    await page.state.commit.release();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    await shown('2');
    expect(await quantity(page)).toBe('2');
    expect(screen.queryByText('저장 거절')).toBeNull();
    expect(page.reads).toEqual([]);
    savedOnce(page);
  });
});

describe('focus when a comparison is refused', () => {
  const closed = async () => {
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent('BOM을 읽을 권한이 없습니다');
    for (const id of ['pdm-bom-container', 'pdm-bom-list', 'pdm-bom-diff-panel']) expect(screen.queryByTestId(id)).toBeNull();
    expect(document.body).not.toHaveTextContent('BOM-X');
  };

  it('moves from the removed compare button to the refusal', async () => {
    const page = await open();
    await page.compare();
    await shown('2');
    page.state.fail.diff = 403;
    expect(screen.getByTestId('pdm-bom-diff-btn')).toHaveFocus();
    await page.user.keyboard('{Enter}');
    await closed();
    expect(document.body).not.toHaveFocus();
    expect(document.activeElement).toHaveTextContent('BOM을 읽을 권한이 없습니다');
    // The way back stays in reach of the keyboard, and nothing reopens by itself.
    expect(screen.getByTestId('pdm-scope-refresh-btn')).toBeEnabled();
    expect(page.writes).toEqual([]);
  });

  it('keeps focus that was moved to another control before the refusal', async () => {
    const page = await open();
    const held = gate();
    page.state.fail.diff = 403;
    page.state.hold.diff = held.opened;
    await page.compare();
    screen.getByTestId('pdm-scope-select').focus();
    await held.release();
    await closed();
    expect(screen.getByTestId('pdm-scope-select')).toHaveFocus();
  });

  it('does not take focus when nothing was focused', async () => {
    const page = await open();
    const held = gate();
    page.state.fail.diff = 403;
    page.state.hold.diff = held.opened;
    await page.compare();
    screen.getByTestId('pdm-bom-diff-btn').blur();
    await held.release();
    await closed();
    expect(document.body).toHaveFocus();
  });

  it('keeps a focus target when the refused scope is replaced by the remaining one', async () => {
    const page = await open();
    await page.compare();
    await shown('2');
    page.state.fail.diff = 403;
    page.state.scopes = ['scope-2'];
    await page.user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-2'));
    await screen.findByTestId('pdm-bom-list');
    expect(document.body).not.toHaveFocus();
    expect(document.activeElement).toContainElement(screen.getByTestId('pdm-bom-list'));
    expect(page.app.path()).toBe('/pdm/bom?scope=scope-2');
  });
});
