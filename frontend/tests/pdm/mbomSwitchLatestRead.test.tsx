import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BomDetail, MbomSourceDiff, MbomSourceView } from '../../src/api/types';
import { useSession } from '../../src/context/SessionContext';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision,
  makeScope, renderWithProviders, type MockRequest,
} from './testUtils';

/**
 * A source switch confirmed in the Latest view. No revision is pinned, so the query key stays the same and a failed
 * read leaves the earlier released revision on screen. The finished switch must still be reported.
 */

const BASE = '/api/v1/pdm/scopes/scope-1';
const MBOM = `${BASE}/boms/mbom-1`;
const SWITCH = `${MBOM}/source-revisions`;
const SUCCESS = 'New manufacturing draft created.';
const pin = (id: string, label: string): MbomSourceView => ({
  ebomBomId: 'ebom-1', ebomRevisionId: id, revisionLabel: label, iteration: 1,
});
const E1 = pin('e-a1', 'A');
const E2 = pin('e-b1', 'B');
const engineering = [
  makeRevision({ revisionId: 'e-a1', revisionLabel: 'A', sequenceNo: 1, state: 'RELEASED' }),
  makeRevision({ revisionId: 'e-b1', revisionLabel: 'B', sequenceNo: 2, state: 'RELEASED' }),
];
const line = makeLine({ lineKey: 'm' });
const released = makeBomDetail({
  id: 'mbom-1', usage: 'MBOM', revision: makeRevision({ revisionId: 'm-a1', revisionLabel: 'A', state: 'RELEASED' }),
  lines: [line], source: E1, lineMappings: [{ lineKey: 'm', sourceLineKey: 'e' }],
});
const created = makeBomDetail({
  ...released, revision: makeRevision({ revisionId: 'm-b1', revisionLabel: 'B', sequenceNo: 2 }),
  latestRevisionId: 'm-b1', source: E2,
});
/** 바꾼 뒤 우리가 읽기 전에 다른 사용자가 만든 다음 개정. */
const later = makeBomDetail({
  ...created, revision: makeRevision({ revisionId: 'm-c1', revisionLabel: 'C', sequenceNo: 3 }), latestRevisionId: 'm-c1',
});
const byRevision = (id: string | null) => [released, later].find((bom) => bom.revision.revisionId === id) ?? created;
const other = makeBomDetail({ ...released, id: 'mbom-2', rootPartNumber: 'P-OTHER', rootPartName: 'Other assembly' });

type Failure = '503' | 'mismatch' | '403';

function setup(query = '') {
  const server = {
    version: 10,
    mbom: released as BomDetail,
    rejectSwitch: false,
    /** How a read of the latest revision fails once the switch was sent. */
    failure: null as Failure | null,
    /** Every read of the latest revision fails, with or without a switch. */
    down: false,
    gate: null as Promise<void> | null,
  };
  const writes: MockRequest[] = [];
  const latestReads: MockRequest[] = [];
  installMockFetch(async (req) => {
    const item = (value: unknown) => jsonResponse({ scopeVersion: server.version, item: value });
    const items = (value: unknown[]) => jsonResponse({ scopeVersion: server.version, items: value });
    if (req.method !== 'GET') {
      writes.push(req);
      if (req.pathname !== SWITCH) return undefined;
      if (server.rejectSwitch) return apiErrorResponse(409, 'STALE_VERSION', 'Conflict');
      server.version += 1;
      server.mbom = created;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: created }, 201);
    }
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope(), makeScope({ id: 'scope-2', code: 'PDM-002', name: 'Second scope' })] });
    }
    if (req.pathname.startsWith('/api/v1/pdm/scopes/scope-2/')) return items([]);
    if (req.pathname === `${BASE}/boms`) return items(req.params.get('usage') === 'EBOM' ? [] : [server.mbom, other]);
    if (req.pathname === MBOM) {
      const revision = req.params.get('revisionId');
      if (revision) return item({ ...byRevision(revision), latestRevisionId: server.mbom.latestRevisionId });
      latestReads.push(req);
      await server.gate;
      if (server.down || (writes.length && server.failure === '503')) return apiErrorResponse(503, 'SERVICE_UNAVAILABLE', 'Try later');
      if (writes.length && server.failure === '403') return apiErrorResponse(403, 'FORBIDDEN');
      return item(server.mbom);
    }
    if (req.pathname === `${MBOM}/tree`) {
      const tree = bomTreeOf(byRevision(req.params.get('revisionId')));
      return item(writes.length && server.failure === 'mismatch' ? { ...tree, bomRevisionId: 'm-other' } : tree);
    }
    if (req.pathname === `${MBOM}/revisions`) {
      return items([later, created, released].slice([later, created, released].indexOf(server.mbom)).map((bom) => bom.revision));
    }
    if (req.pathname === `${BASE}/boms/mbom-2`) return item(other);
    if (req.pathname === `${BASE}/boms/mbom-2/tree`) return item(bomTreeOf(other));
    if (req.pathname === `${BASE}/boms/mbom-2/revisions`) return items([other.revision]);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) return items(engineering);
    if (req.pathname === `${BASE}/boms/ebom-1`) {
      const revision = engineering.find((rev) => rev.revisionId === req.params.get('revisionId')) ?? engineering[1];
      return item(makeBomDetail({ id: 'ebom-1', revision, latestRevisionId: 'e-b1', lines: [makeLine({ lineKey: 'e' })] }));
    }
    if (req.pathname.endsWith('/source-diff')) {
      const revisionId = req.params.get('mbomRevisionId')!;
      return item({
        bomId: req.pathname.split('/').at(-2)!, mbomRevisionId: revisionId, source: revisionId === 'm-a1' ? E1 : E2, target: E2,
        status: 'NO_CHANGE', entries: [], sourceRootPartRevisionId: 'rev-root-a1', targetRootPartRevisionId: 'rev-root-a1',
      } satisfies MbomSourceDiff);
    }
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    return undefined;
  });
  const SwitchUser = () => {
    const { switchUser } = useSession();
    return <button onClick={() => void switchUser('engineer')}>Switch account</button>;
  };
  renderWithProviders(<><SwitchUser /><PdmBomPage /></>, { entries: [`/pdm/bom?scope=scope-1&bom=mbom-1${query}`] });
  const user = userEvent.setup();
  return { server, writes, latestReads, user };
}

type Fixture = ReturnType<typeof setup>;

const status = () => screen.getByTestId('mbom-switch-status');
const errorId = { 503: 'bom-refresh-error-banner', mismatch: 'pdm-bom-snapshot-mismatch' } as const;
const retryId = { 503: 'bom-refresh-retry-btn', mismatch: 'pdm-bom-snapshot-reload' } as const;

async function confirmSwitch({ user, writes }: Fixture) {
  await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e-b1');
  await user.click(await screen.findByTestId('mbom-switch-review'));
  screen.getByTestId('mbom-switch-confirm').focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(writes.map((req) => req.pathname)).toEqual([SWITCH]));
}

/** The switch is stored and the read after it has failed. The earlier released revision is still on screen. */
async function switchThenFail(fixture: Fixture, failure: '503' | 'mismatch') {
  fixture.server.failure = failure;
  await confirmSwitch(fixture);
  expect(await screen.findByTestId(errorId[failure])).toBeVisible();
  expect(screen.getByTestId('pdm-mbom-source-diff-panel')).toBeVisible();
  expect(screen.getByTestId('pdm-bom-new-revision-btn')).toBeVisible();
}

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe.each(['503', 'mismatch'] as const)('Latest view: a stored switch followed by a %s read', (failure) => {
  it('reports the new draft until a read succeeds, and Retry only reads', async () => {
    const fixture = setup();
    const { server, writes, latestReads, user } = fixture;
    await switchThenFail(fixture, failure);
    expect(status()).toHaveTextContent(SUCCESS);
    expect(status()).toHaveFocus();
    expect(screen.queryByTestId('mbom-switch-review')).toBeNull();

    // A second failed read changes nothing.
    let reads = latestReads.length;
    await user.click(screen.getByTestId(retryId[failure]));
    await waitFor(() => expect(latestReads.length).toBeGreaterThan(reads));
    expect(await screen.findByTestId(errorId[failure])).toBeVisible();
    expect(status()).toHaveTextContent(SUCCESS);
    expect(screen.queryByTestId('mbom-switch-review')).toBeNull();

    let resume = () => {};
    server.gate = new Promise<void>((resolve) => { resume = resolve; });
    server.failure = null;
    reads = latestReads.length;
    try {
      await user.click(screen.getByTestId(retryId[failure]));
      await waitFor(() => expect(latestReads.length).toBeGreaterThan(reads));
      expect(status()).toHaveTextContent(SUCCESS);
      expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
    } finally {
      await act(async () => { resume(); await server.gate; });
    }
    expect(await screen.findByTestId('pdm-bom-new-iteration-btn')).toBeVisible();
    expect(screen.queryByTestId('pdm-bom-new-revision-btn')).toBeNull();
    expect(screen.queryByTestId(errorId[failure])).toBeNull();
    expect(status()).toHaveTextContent(SUCCESS);
    expect(writes).toHaveLength(1);
  });

  it.each(['revision', 'BOM', 'workspace', 'session', 'access'])('drops the report when the %s changes', async (change) => {
    const fixture = setup();
    const { server, writes, user } = fixture;
    await switchThenFail(fixture, failure);
    expect(status()).toHaveTextContent(SUCCESS);

    if (change === 'revision') {
      server.failure = null;
      await user.selectOptions(screen.getByTestId('pdm-bom-revision-select'), 'm-a1');
      await waitFor(() => expect(screen.getByTestId('pdm-bom-revision-select')).toHaveValue('m-a1'));
      await waitFor(() => expect(status()).not.toHaveTextContent(SUCCESS));
      // Returning to Latest does not bring the old report back.
      await user.selectOptions(screen.getByTestId('pdm-bom-revision-select'), 'latest');
      expect(await screen.findByTestId('pdm-bom-new-iteration-btn')).toBeVisible();
    } else if (change === 'BOM') {
      await user.click(screen.getByTestId('pdm-bom-row-mbom-2'));
      await waitFor(() => expect(screen.getByTestId('pdm-bom-container')).toHaveTextContent('P-OTHER'));
    } else if (change === 'workspace') {
      await user.selectOptions(screen.getByTestId('pdm-scope-select'), 'scope-2');
      await waitFor(() => expect(screen.queryByTestId('pdm-bom-container')).toBeNull());
    } else if (change === 'session') {
      await user.click(screen.getByText('Switch account'));
      await waitFor(() => expect(screen.queryByTestId('pdm-bom-container')).toBeNull());
    } else {
      server.failure = '403';
      await user.click(screen.getByTestId(retryId[failure]));
      await waitFor(() => expect(screen.queryByTestId('pdm-bom-container')).toBeNull());
    }
    expect(screen.queryByText(SUCCESS)).toBeNull();
    expect(writes).toHaveLength(1);
  });
});

describe.each(['503', 'mismatch'] as const)('a later revision read after a stored switch and a %s read', (failure) => {
  it('ends the report in the Latest view instead of attributing the later revision to the switch', async () => {
    const fixture = setup();
    const { server, writes, user } = fixture;
    await switchThenFail(fixture, failure);
    expect(status()).toHaveTextContent(SUCCESS);
    server.mbom = later;
    server.version += 1;
    server.failure = null;
    await user.click(screen.getByTestId(retryId[failure]));
    await waitFor(() => expect(screen.getByTestId('pdm-bom-revision-select')).toHaveTextContent('C.1'));
    await waitFor(() => expect(screen.queryByTestId(errorId[failure])).toBeNull());
    await waitFor(() => expect(status()).not.toHaveTextContent(SUCCESS));
    expect(writes).toHaveLength(1);
  });
});

it('reports the new draft from a pinned revision when detail and tree do not match, until a read succeeds', async () => {
  const fixture = setup('&bomRev=m-a1');
  const { server, writes, user } = fixture;
  server.failure = 'mismatch';
  await confirmSwitch(fixture);
  const reload = await screen.findByTestId('bom-error-reload-btn');
  expect(status()).toHaveTextContent(SUCCESS);
  expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
  server.failure = null;
  reload.focus();
  await user.keyboard('{Enter}');
  expect(status()).toHaveFocus();
  expect(await screen.findByTestId('pdm-bom-new-iteration-btn')).toBeVisible();
  expect(screen.queryByTestId('bom-error-reload-btn')).toBeNull();
  expect(status()).toHaveTextContent(SUCCESS);
  expect(writes).toHaveLength(1);
});

describe('keyboard focus after retrying a failed BOM read', () => {
  it('goes to the switch status while a finished switch is reported', async () => {
    const fixture = setup();
    const { server, user } = fixture;
    await switchThenFail(fixture, '503');
    for (const failure of ['503', null] as const) {
      server.failure = failure;
      screen.getByTestId(retryId[503]).focus();
      await user.keyboard('{Enter}');
      expect(status()).toHaveFocus();
      if (failure) await screen.findByTestId(retryId[503]);
      else await screen.findByTestId('pdm-bom-new-iteration-btn');
      expect(status()).toHaveFocus();
    }
  });

  it.each([['the earlier revision stays on screen', false], ['nothing was read yet', true]])('goes to the BOM when there was no switch and %s', async (_name, first) => {
    const fixture = setup();
    const { server, user, latestReads } = fixture;
    server.down = first;
    if (!first) {
      await screen.findByTestId('pdm-bom-new-revision-btn');
      server.down = true;
      await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    }
    const retry = await screen.findByTestId(first ? 'bom-error-reload-btn' : retryId[503]);
    server.down = false;
    const reads = latestReads.length;
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(latestReads.length).toBe(reads + 1));
    await screen.findByTestId('pdm-bom-new-revision-btn');
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(screen.getByTestId('pdm-bom-container')).toHaveFocus();
  });
});

it('never reports a draft when the switch itself was refused and the next read fails', async () => {
  const fixture = setup();
  fixture.server.rejectSwitch = true;
  await switchThenFail(fixture, '503');
  expect(screen.getByTestId('mbom-switch-reload')).toBeVisible();
  expect(screen.queryByText(SUCCESS)).toBeNull();
});
