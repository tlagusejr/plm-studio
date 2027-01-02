import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import type { BomDetail, MbomPut, MbomSourceDiff, MbomSourceView } from '../../src/api/types';
import { UnsavedChangesProvider } from '../../src/context/UnsavedChangesContext';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision,
  makeScope, renderWithProviders, type MockRequest,
} from './testUtils';

/** A dirty MBOM draft belongs to the exact MBOM revision and source pin it was started on. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const MBOM = `${BASE}/boms/mbom-1`;
const pin = (id: string, label: string): MbomSourceView => ({
  ebomBomId: 'ebom-1', ebomRevisionId: id, revisionLabel: label, iteration: 1,
});
const E1 = pin('e-a1', 'A.1');
const E2 = pin('e-b1', 'B.1');
const row = (lineKey: string, part: string, quantity: string, sortNo = 10) => makeLine({
  lineKey, quantity, sortNo, childPartId: part, childPartNumber: part.toUpperCase(), childPartRevisionId: `${part}-a1`,
});
const engineering = [
  makeBomDetail({ id: 'ebom-1', revision: makeRevision({ revisionId: 'e-a1', state: 'RELEASED' }),
    lines: [row('e', 'px', '9'), row('f', 'py', '2', 20)] }),
  // The same line key names a different component in the later release.
  makeBomDetail({ id: 'ebom-1', revision: makeRevision({ revisionId: 'e-b1', revisionLabel: 'B.1', sequenceNo: 2, state: 'RELEASED' }),
    lines: [row('e', 'pz', '9'), row('f', 'py', '2', 20)] }),
];
const m2 = makeRevision({ revisionId: 'm-b1', revisionLabel: 'B.1', sequenceNo: 2 });

function setup(locale = 'en') {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const server = {
    version: 10,
    denied: false,
    gate: null as Promise<void> | null,
    /** Holds only the answer: the save itself is already stored. */
    answer: null as Promise<void> | null,
    mbom: makeBomDetail({
      id: 'mbom-1', usage: 'MBOM', revision: makeRevision({ revisionId: 'm-a1' }), source: E1,
      lines: [row('m', 'px', '9'), row('n', 'py', '2', 20)],
      lineMappings: [{ lineKey: 'm', sourceLineKey: 'e' }, { lineKey: 'n', sourceLineKey: 'f' }],
    }),
  };
  const writes: MockRequest[] = [];
  installMockFetch(async (req) => {
    const item = (value: unknown) => jsonResponse({ scopeVersion: server.version, item: value });
    const items = (value: unknown[]) => jsonResponse({ scopeVersion: server.version, items: value });
    if (req.method !== 'GET') {
      writes.push(req);
      if (req.pathname !== `${MBOM}/mbom`) return undefined;
      await server.gate;
      if (req.headers.get('If-Match') !== `"${server.version}"`) return apiErrorResponse(409, 'STALE_VERSION', 'Conflict');
      const body = req.body as MbomPut;
      server.version += 1;
      server.mbom = {
        ...server.mbom,
        lines: body.lines.map((line) => ({ ...server.mbom.lines.find((old) => old.lineKey === line.lineKey)!, quantity: line.quantity })),
        lineMappings: body.mappings.map((link) => ({ lineKey: link.targetLineKey!, sourceLineKey: link.sourceLineKey })),
      };
      const response = jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: { bom: server.mbom, createdLines: [] } });
      await server.answer;
      return response;
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/boms`) return items(req.params.get('usage') === 'EBOM' ? [] : [server.mbom]);
    if (req.pathname === MBOM) return server.denied ? apiErrorResponse(403, 'FORBIDDEN') : item(server.mbom);
    if (req.pathname === `${MBOM}/tree`) return item(bomTreeOf(server.mbom));
    if (req.pathname === `${MBOM}/revisions`) return items([server.mbom.revision]);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) return items(engineering.map((bom) => bom.revision));
    if (req.pathname === `${BASE}/boms/ebom-1`) {
      return item(engineering.find((bom) => bom.revision.revisionId === req.params.get('revisionId')) ?? engineering[1]);
    }
    if (req.pathname === `${MBOM}/source-diff`) return item({
      bomId: 'mbom-1', mbomRevisionId: server.mbom.revision.revisionId, source: server.mbom.source!, target: server.mbom.source!,
      status: 'NO_NEW_REVISION', entries: [], sourceRootPartRevisionId: 'rev-root-a1', targetRootPartRevisionId: 'rev-root-a1',
    } satisfies MbomSourceDiff);
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    return undefined;
  });
  renderWithProviders(
    <I18nProvider><UnsavedChangesProvider><PdmBomPage /></UnsavedChangesProvider></I18nProvider>,
    { entries: ['/pdm/bom?scope=scope-1&bom=mbom-1'] },
  );
  const user = userEvent.setup();
  return { server, writes, user };
}

type Fixture = ReturnType<typeof setup>;
/** The other tab released M1, acknowledged the lost link and switched to E2. */
const switchedInOtherTab = (server: Fixture['server'], change: Partial<BomDetail> = {}) => {
  server.version = 12;
  server.mbom = {
    ...server.mbom, revision: m2, latestRevisionId: m2.revisionId, source: E2,
    lineMappings: [{ lineKey: 'n', sourceLineKey: 'f' }], ...change,
  };
};
const quantity = () => screen.getByTestId('pdm-mbom-map-quantity');
async function editQuantity(user: Fixture['user'], value = '77') {
  const toggle = await screen.findByTestId('pdm-mbom-map-toggle-m');
  if (!screen.queryByTestId('pdm-mbom-map-quantity')) await user.click(toggle);
  await user.clear(quantity());
  await user.type(quantity(), value);
}
const copy = () => screen.getByTestId<HTMLTextAreaElement>('bom-past-draft').value;
const reload = (user: Fixture['user']) => user.click(screen.getByTestId('pdm-bom-reload-btn'));
const mapped = (req: MockRequest) => (req.body as MbomPut).mappings;
/** Follow every control the page offers for keeping and saving the old draft. */
async function tryToKeep(user: Fixture['user']) {
  const keep = screen.queryByTestId('bom-conflict-rebase-btn');
  if (keep) await user.click(keep);
  const save = screen.queryByTestId('bom-save-btn');
  if (save) await user.click(save);
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it.each([
  ['reload', 'en'], ['reload', 'ko'], ['409', 'en'], ['409', 'ko'],
])('never reapplies the M1 source links to M2 after %s in %s', async (route, locale) => {
  const { server, writes, user } = setup(locale);
  await editQuantity(user);
  switchedInOtherTab(server);
  if (route === 'reload') await reload(user);
  else await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(screen.getByTestId('pdm-bom-container')).toHaveTextContent('B.1'));
  const rejected = route === '409' ? ['"10"'] : [];

  await tryToKeep(user);
  expect(writes.map((req) => req.headers.get('If-Match'))).toEqual(rejected);

  const notice = screen.getByTestId('mbom-draft-moved');
  expect(notice).toHaveAttribute('role', 'alert');
  expect(notice).toHaveTextContent(locale === 'en' ? /another MBOM revision or source/ : /다른 MBOM 개정이나 원본/);
  expect(copy()).toContain('"quantity": "77"');
  expect(copy()).toContain('"sourceLineKey": "e"');
  // The server's own M2 is shown, including the deliberately missing link.
  expect(screen.getByTestId('pdm-mbom-map-row-m')).toHaveTextContent('9 EA');
  expect(screen.getByTestId('pdm-bom-new-iteration-btn')).toBeDisabled();
  expect(document.body).not.toHaveFocus();
});

it('keeps the old draft through Stay and cancel, then starts fresh only after a confirmed discard', async () => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  switchedInOtherTab(server);
  await reload(user);
  await screen.findByTestId('mbom-draft-moved');
  const before = copy();
  await user.click(await screen.findByTestId('bom-row-/m'));
  await user.click(screen.getByTestId('bom-open-part-btn'));
  await user.click(await screen.findByTestId('unsaved-stay-btn'));
  expect(copy()).toBe(before);
  await user.click(screen.getByTestId('bom-past-discard'));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('pdm-bom-discard-modal')).toBeNull());
  await reload(user);
  expect(copy()).toBe(before);

  await user.click(screen.getByTestId('bom-past-discard'));
  await user.click(await screen.findByTestId('pdm-bom-discard-confirm'));
  await waitFor(() => expect(screen.queryByTestId('bom-past-draft')).toBeNull());
  expect(screen.queryByTestId('mbom-draft-moved')).toBeNull();
  expect(writes).toEqual([]);

  await editQuantity(user, '5');
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].headers.get('If-Match')).toBe('"12"');
  expect(mapped(writes[0])).toEqual([{ targetLineKey: 'n', sourceLineKey: 'f' }]);
  expect(server.mbom.lines[0].quantity).toBe('5');
});

it.each([
  ['a new iteration with the same pin', { source: E1, revision: makeRevision({ revisionId: 'm-a2', revisionLabel: 'A.2', iteration: 2, sequenceNo: 2 }), latestRevisionId: 'm-a2' }],
  ['another pin on the same revision', { revision: makeRevision({ revisionId: 'm-a1' }), latestRevisionId: 'm-a1' }],
])('does not rebase onto %s', async (_name, change) => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  switchedInOtherTab(server, change);
  await reload(user);
  await waitFor(() => expect(screen.queryByTestId('bom-conflict-rebase-btn') ?? screen.queryByTestId('bom-past-draft')).not.toBeNull());
  await tryToKeep(user);
  expect(writes).toEqual([]);
  expect(copy()).toContain('"quantity": "77"');
});

it.each(['reload', '409'])('still keeps the draft on the same revision and pin after %s', async (route) => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  server.version = 11;
  if (route === 'reload') await reload(user);
  else await user.click(screen.getByTestId('bom-save-btn'));
  await user.click(await screen.findByTestId('bom-conflict-rebase-btn'));
  expect(screen.queryByTestId('mbom-draft-moved')).toBeNull();
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(server.version).toBe(12));
  expect(writes.at(-1)!.headers.get('If-Match')).toBe('"11"');
  expect(mapped(writes.at(-1)!)).toEqual([
    { targetLineKey: 'm', sourceLineKey: 'e' }, { targetLineKey: 'n', sourceLineKey: 'f' },
  ]);
});

it('protects the draft when M2 is read before the rejected save answers', async () => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  let release!: () => void;
  server.gate = new Promise<void>((resolve) => { release = resolve; });
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(writes).toHaveLength(1));
  switchedInOtherTab(server);
  await reload(user);
  await act(async () => release());
  await screen.findByTestId('bom-past-draft');
  await tryToKeep(user);
  expect(writes).toHaveLength(1);
  expect(copy()).toContain('"quantity": "77"');
});

it('takes M2 as it is when the M1 save answers after M2 was read', async () => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  let release!: () => void;
  server.answer = new Promise<void>((resolve) => { release = resolve; });
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(server.version).toBe(11));
  switchedInOtherTab(server);
  await reload(user);
  await waitFor(() => expect(screen.getByTestId('pdm-bom-container')).toHaveTextContent('B.1'));
  await act(async () => release());
  await waitFor(() => expect(screen.queryByTestId('bom-past-draft')).toBeNull());
  await tryToKeep(user);
  expect(writes).toHaveLength(1);
  server.answer = null;
  await editQuantity(user, '6');
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].headers.get('If-Match')).toBe('"12"');
  expect(mapped(writes[1])).toEqual([{ targetLineKey: 'n', sourceLineKey: 'f' }]);
});

it('removes the protected copy when the read is denied', async () => {
  const { server, writes, user } = setup();
  await editQuantity(user);
  switchedInOtherTab(server);
  await reload(user);
  await screen.findByTestId('bom-past-draft');
  server.denied = true;
  await reload(user);
  await screen.findByTestId('bom-error-state');
  expect(screen.queryByTestId('bom-past-draft')).toBeNull();
  expect(screen.queryByTestId('pdm-mbom-map-row-m')).toBeNull();
  expect(writes).toEqual([]);
});
