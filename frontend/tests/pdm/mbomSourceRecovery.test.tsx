import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { LifecycleState, MbomSourceDiff } from '../../src/api/types';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision,
  makeScope, renderWithProviders, type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MBOM = `${BASE}/boms/mbom-1`;
const view = (id: string, label: string) => ({ ebomBomId: 'ebom-1', ebomRevisionId: id, revisionLabel: label, iteration: 1 });
const row = makeLine({ lineKey: 'm1' });

function setup({ state, enabled, ownerId = 'u-pm', reject = false }: {
  state: LifecycleState; enabled?: boolean; ownerId?: string; reject?: boolean;
}) {
  const server = {
    version: 10,
    scopeVersion: 5,
    mbom: makeBomDetail({
      id: 'mbom-1', usage: 'MBOM', ownerId, revision: makeRevision({ revisionId: 'm-a1', state }), lines: [row],
      source: view('e-a1', 'A'), lineMappings: [{ lineKey: 'm1', sourceLineKey: 'e1' }],
    }),
  };
  const writes: MockRequest[] = [];
  const ebom = makeBomDetail({ id: 'ebom-1', revision: makeRevision({ revisionId: 'e-a1', state: 'RELEASED' }), lines: [makeLine({ lineKey: 'e1' })] });
  installMockFetch((req) => {
    const item = (value: unknown) => jsonResponse({ scopeVersion: server.version, item: value });
    const items = (value: unknown[]) => jsonResponse({ scopeVersion: server.version, items: value });
    if (req.method !== 'GET') {
      writes.push(req);
      if (reject) {
        server.version += 1;
        return apiErrorResponse(409, 'STALE_VERSION', 'Conflict');
      }
      const revision = makeRevision({ revisionId: 'm-a2', iteration: 2, sequenceNo: 2 });
      server.version += 1;
      server.mbom = { ...server.mbom, revision, latestRevisionId: 'm-a2', source: view('e-b1', 'B'), lineMappings: [] };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: server.mbom }, 201);
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: server.scopeVersion })] });
    if (req.pathname === `${BASE}/boms`) return items(req.params.get('usage') === 'EBOM' ? [] : [server.mbom]);
    if (req.pathname === MBOM) return item(server.mbom);
    if (req.pathname === `${MBOM}/tree`) return item(bomTreeOf(server.mbom));
    if (req.pathname === `${MBOM}/revisions`) return items([server.mbom.revision]);
    if (req.pathname === `${BASE}/boms/ebom-1`) return item(ebom);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) return items([
      makeRevision({ revisionId: 'e-a1', state: 'RELEASED' }),
      makeRevision({ revisionId: 'e-b1', revisionLabel: 'B', sequenceNo: 2, state: 'RELEASED' }),
    ]);
    if (req.pathname === `${MBOM}/source-diff`) return item({
      bomId: 'mbom-1', mbomRevisionId: server.mbom.revision.revisionId, source: server.mbom.source!, target: view('e-b1', 'B'),
      status: 'CHANGES', sourceRootPartRevisionId: 'root-A', targetRootPartRevisionId: 'root-B',
      entries: [{ sourceLineKey: 'e1', kinds: ['REMOVED'], before: makeLine({ lineKey: 'e1' }), after: null, lineKeys: ['m1'] }],
      ...(enabled !== undefined && { draftCorrectionEnabled: enabled }),
    } satisfies MbomSourceDiff);
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    return undefined;
  });
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=mbom-1'], login: 'pm' });
  return { server, writes };
}

const target = () => screen.findByTestId('pdm-mbom-source-diff-target');

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it('keeps the target after the scope moves and needs a fresh review without sending a write', async () => {
  const { server, writes } = setup({ state: 'RELEASED' });
  await userEvent.selectOptions(await target(), 'e-b1');
  await userEvent.click(await screen.findByTestId('mbom-switch-review'));
  await userEvent.click(screen.getByTestId('mbom-switch-ack'));
  server.version = 11;
  server.scopeVersion = 11;
  await userEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
  const alert = await screen.findByTestId('mbom-review-stale');
  expect(alert).toHaveAttribute('role', 'alert');
  expect(alert).toHaveTextContent('earlier review no longer applies');
  expect(await target()).toHaveValue('e-b1');
  expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
  await userEvent.click(within(alert).getByTestId('mbom-review-reload'));
  await userEvent.click(await screen.findByTestId('mbom-switch-review'));
  expect(await target()).toHaveValue('e-b1');
  expect(screen.queryByTestId('mbom-review-stale')).toBeNull();
  expect(screen.getByTestId('mbom-switch-ack')).not.toBeChecked();
  expect(screen.getByTestId('mbom-switch-confirm')).toBeDisabled();
  expect(writes).toEqual([]);
});

it('offers a read-only reload beside a rejected switch and never repeats the write', async () => {
  const { writes } = setup({ state: 'RELEASED', reject: true });
  await userEvent.selectOptions(await target(), 'e-b1');
  await userEvent.click(await screen.findByTestId('mbom-switch-review'));
  await userEvent.click(screen.getByTestId('mbom-switch-ack'));
  await userEvent.click(screen.getByTestId('mbom-switch-confirm'));
  const reload = await screen.findByTestId('mbom-switch-reload');
  await userEvent.click(reload);
  expect(screen.getByTestId('mbom-switch-status')).toHaveFocus();
  expect(await screen.findByTestId('mbom-switch-review')).toHaveAttribute('aria-expanded', 'false');
  expect(await target()).toHaveValue('e-b1');
  expect(writes).toHaveLength(1);
});

it.each([undefined, false])('explains the fixed draft source when the correction is %s', async (enabled) => {
  const { writes } = setup({ state: 'IN_WORK', enabled });
  expect(await screen.findByTestId('mbom-draft-source-blocked')).toHaveTextContent('Release this MBOM through an ECO first');
  await userEvent.selectOptions(await target(), 'e-b1');
  await screen.findByTestId('pdm-mbom-source-diff-versions');
  expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
  expect(writes).toEqual([]);
});

it('creates an enabled correction only after both explicit confirmations', async () => {
  const { writes } = setup({ state: 'IN_WORK', enabled: true });
  await userEvent.selectOptions(await target(), 'e-b1');
  await userEvent.click(await screen.findByRole('button', { name: 'Review draft source correction' }));
  const confirm = screen.getByTestId('mbom-switch-confirm');
  expect(confirm).toBeDisabled();
  await userEvent.click(screen.getByTestId('mbom-correction-ack'));
  expect(confirm).toBeDisabled();
  await userEvent.click(screen.getByTestId('mbom-switch-ack'));
  await userEvent.click(confirm);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].pathname).toBe(`${MBOM}/draft-source-corrections`);
  expect(writes[0].headers.get('If-Match')).toBe('"10"');
  expect(writes[0].body).toEqual({
    mbomRevisionId: 'm-a1', sourceEbomRevisionId: 'e-a1', targetEbomRevisionId: 'e-b1',
    acknowledgeLostLinks: true, acknowledgeCorrection: true,
  });
});

it('does not offer the correction to someone who does not own the draft', async () => {
  setup({ state: 'IN_WORK', enabled: true, ownerId: 'u-other' });
  await userEvent.selectOptions(await target(), 'e-b1');
  await screen.findByTestId('pdm-mbom-source-diff-versions');
  expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
  expect(screen.queryByTestId('mbom-draft-source-blocked')).toBeNull();
});

it('localizes the comparison rows', async () => {
  setup({ state: 'RELEASED' });
  const entry = await screen.findByTestId('pdm-mbom-source-diff-entry-e1');
  expect(entry).toHaveTextContent('Removed');
  expect(entry).toHaveTextContent('MBOM rows linked to the removed source row');
  expect(entry).toHaveTextContent('(order 10)');
  expect(within(entry).queryByText(/[가-힣]/, { selector: 'p:not(.font-mono-num)' })).toBeNull();
});
