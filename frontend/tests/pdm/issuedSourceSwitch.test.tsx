import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { pdmApi } from '../../src/api/pdm';
import { MbomSourceDiffPanel } from '../../src/features/pdm/bom/MbomSourceDiffPanel';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makeLine, makePart, makeRevision,
  makeScope, makeTreeNode, renderWithProviders,
} from './testUtils';

const path = '/api/v1/pdm/scopes/s';
const source = { ebomBomId: 'e', ebomRevisionId: 'e1', revisionLabel: 'A', iteration: 1 };
const selected = { ...source, ebomRevisionId: 'e2', revisionLabel: 'B' };
const latest = { ...source, ebomRevisionId: 'e3', revisionLabel: 'C' };
const released = (revisionId: string, revisionLabel: string, sequenceNo: number) =>
  makeRevision({ revisionId, revisionLabel, sequenceNo, state: 'RELEASED' });
const engineering = [released('e1', 'A', 1), released('e2', 'B', 2), released('e3', 'C', 3)];
const manufacturing = [released('m1', 'C', 3), released('m2', 'D', 4), released('m3', 'E', 5)];
const diff = (target: typeof source) => ({
  bomId: 'm', mbomRevisionId: 'm1', source, target, status: 'NO_CHANGE', entries: [],
  sourceRootPartRevisionId: 'root', targetRootPartRevisionId: 'root',
});

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it.each(['valid', 'stale', 'wrong target'])('reviews nonlatest E2 with a %s comparison', async (mode) => {
  const comparisons: string[] = [];
  const writes: unknown[] = [];
  installMockFetch((req) => {
    if (req.method !== 'GET') writes.push([req.method, req.pathname, req.headers.get('If-Match'), req.body]);
    if (req.pathname === path + '/boms/m/source-diff') {
      const query = new URLSearchParams(req.params);
      query.sort();
      comparisons.push(req.method + ' ' + query.toString());
      if (query.toString() === 'mbomRevisionId=m1') return jsonResponse({ scopeVersion: 7, item: diff(latest) });
      if (query.toString() !== 'mbomRevisionId=m1&targetEbomRevisionId=e2') {
        return apiErrorResponse(400, 'BAD_REQUEST', 'Unexpected comparison');
      }
      // Keep the expected display label in the wrong-ID control so only identity can guard review.
      const target = mode === 'wrong target' ? { ...selected, ebomRevisionId: 'e3' } : selected;
      return jsonResponse({ scopeVersion: mode === 'stale' ? 8 : 7, item: diff(target) });
    }
    if (req.pathname === path + '/boms/e/revisions') return jsonResponse({ scopeVersion: 7, items: engineering });
    if (req.pathname === path + '/boms/m/source-revisions') {
      return jsonResponse({ scopeId: 's', scopeVersion: 8, result: { id: 'm', revision: makeRevision({ revisionId: 'm2' }) } });
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<MbomSourceDiffPanel scopeId="s" bomId="m" mbomRevisionId="m1"
    scopeVersion={7} lines={[]} review={{ sourceId: 'e1', rootId: 'root', submit: async (input, version) => {
      await pdmApi.createMbomSourceRevision('s', 'm', input, version, { demoUser: 'pm' });
    } }} />);
  const versions = 'pdm-mbom-source-diff-versions';
  expect(await screen.findByTestId(versions)).toHaveTextContent('C.1');
  const picker = screen.getByTestId('pdm-mbom-source-diff-target');
  expect(picker.querySelector('option[value="e3"]')).not.toBeNull();
  await user.selectOptions(picker, 'e2');
  await waitFor(() => expect(screen.getByTestId(versions)).toHaveTextContent('B.1'));
  expect(comparisons).toEqual(['GET mbomRevisionId=m1', 'GET mbomRevisionId=m1&targetEbomRevisionId=e2']);
  expect(writes).toEqual([]);
  if (mode !== 'valid') {
    expect(screen.queryByTestId('mbom-switch-review')).toBeNull();
    expect(screen.queryByTestId('mbom-switch-confirm')).toBeNull();
    return;
  }
  await user.click(screen.getByTestId('mbom-switch-review'));
  expect(writes).toEqual([]);
  await user.click(screen.getByTestId('mbom-switch-confirm'));
  await waitFor(() => expect(writes).toEqual([['POST', path + '/boms/m/source-revisions', '"7"', {
    mbomRevisionId: 'm1', sourceEbomRevisionId: 'e1', targetEbomRevisionId: 'e2', acknowledgeLostLinks: false,
  }]]));
});

it('keeps the E2 review and single write when the earlier explicit E3 response arrives last', async () => {
  const user = userEvent.setup();
  const events: string[] = [];
  const writes: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Call through to the client so we can await the actual request even if the hook cancels it.
  const comparisons = vi.spyOn(pdmApi, 'getMbomSourceDiff');
  installMockFetch(async (req) => {
    if (req.method !== 'GET') writes.push([req.method, req.pathname, req.headers.get('If-Match'), req.body]);
    if (req.pathname === path + '/boms/e/revisions') return jsonResponse({ scopeVersion: 7, items: engineering });
    if (req.pathname === path + '/boms/m/source-diff') {
      const query = new URLSearchParams(req.params);
      query.sort();
      const key = query.toString();
      if (key === 'mbomRevisionId=m1') return jsonResponse({ scopeVersion: 7, item: diff(latest) });
      if (key === 'mbomRevisionId=m1&targetEbomRevisionId=e3') {
        events.push('E3 started');
        // Model a transport that can deliver a response after the caller has aborted.
        await gate;
        events.push('E3 returned');
        return jsonResponse({ scopeVersion: 7, item: diff(latest) });
      }
      if (key === 'mbomRevisionId=m1&targetEbomRevisionId=e2') {
        events.push('E2 returned');
        return jsonResponse({ scopeVersion: 7, item: diff(selected) });
      }
      return apiErrorResponse(400, 'BAD_REQUEST', 'Unexpected comparison');
    }
    if (req.pathname === path + '/boms/m/source-revisions') {
      return jsonResponse({ scopeId: 's', scopeVersion: 8, result: { id: 'm', revision: makeRevision({ revisionId: 'm2' }) } });
    }
    return undefined;
  });
  renderWithProviders(<MbomSourceDiffPanel scopeId="s" bomId="m" mbomRevisionId="m1"
    scopeVersion={7} lines={[]} review={{ sourceId: 'e1', rootId: 'root', submit: async (input, version) => {
      await pdmApi.createMbomSourceRevision('s', 'm', input, version, { demoUser: 'pm' });
    } }} />);
  const picker = await screen.findByTestId('pdm-mbom-source-diff-target');
  const checkReview = () => {
    expect(screen.getByTestId('pdm-mbom-source-diff-target')).toHaveValue('e2');
    expect(screen.getByTestId('pdm-mbom-source-diff-versions')).toHaveTextContent('B.1');
    const summary = screen.getByTestId('mbom-switch-summary');
    expect(summary).toBeVisible();
    expect(summary).toHaveTextContent('EBOM A.1 (e1) → B.1 (e2)');
    expect(summary).not.toHaveTextContent('(e3)');
    expect(writes).toEqual([]);
  };
  try {
    await user.selectOptions(picker, 'e3');
    await waitFor(() => expect(events).toEqual(['E3 started']));
    expect(picker).toBeEnabled();
    const index = comparisons.mock.calls.findIndex((args) => args[3] === 'e3');
    const held = comparisons.mock.results[index];
    if (!held || held.type !== 'return') throw new Error('Missing explicit E3 request');
    const settled = Promise.allSettled([held.value]);
    await user.selectOptions(picker, 'e2');
    await user.click(await screen.findByTestId('mbom-switch-review'));
    expect(events).toEqual(['E3 started', 'E2 returned']);
    checkReview();
    await act(async () => {
      release();
      const [result] = await settled;
      if (result.status === 'fulfilled') {
        expect(result.value.item.target.ebomRevisionId).toBe('e3');
      } else {
        expect(comparisons.mock.calls[index][4].signal?.aborted).toBe(true);
        expect(result.reason).toMatchObject({ name: 'AbortError' });
      }
    });
    expect(events).toEqual(['E3 started', 'E2 returned', 'E3 returned']);
    checkReview();
    await user.click(screen.getByTestId('mbom-switch-confirm'));
    await waitFor(() => expect(writes).toEqual([['POST', path + '/boms/m/source-revisions', '"7"', {
      mbomRevisionId: 'm1', sourceEbomRevisionId: 'e1', targetEbomRevisionId: 'e2', acknowledgeLostLinks: false,
    }]]));
  } finally {
    release();
  }
});

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="actual-route">{pathname + search}</output>;
}

// Mock only transport. IssuedSourceSwitchHttpTest exercises the actual ECO and issuance chain.
it.each(['e', 'm'])('opens the historical %s detail and tree from the issued notice', async (id) => {
  const before = { revision: manufacturing[0], source };
  const after = { revision: manufacturing[1], source: selected };
  const notice = {
    id: 'issued', number: 'ECN-1', ecoId: 'eco', ecoNumber: 'ECO', title: 'Issued', issuedBy: 'qa',
    issuedAt: '2026-12-23T03:00:00Z',
    items: [{ entityType: 'BOM', entityId: 'm', usage: 'MBOM', number: 'P', name: 'Assembly',
      from: before.revision, to: after.revision }],
  };
  const revisions = (bom: string) => bom === 'm' ? manufacturing : engineering;
  // The direct row also comes from detail. Only the tree supplies the nested component.
  const branch = (bom: string, index: number) => makeLine({
    lineKey: bom + '-module', childPartId: 'module', childPartNumber: 'MOD-100',
    childPartName: 'Drive module', childPartRevisionId: 'module-r' + (index + 1),
    childPartRevisionLabel: engineering[index].revisionLabel,
    childBomId: bom + '-sub', childBomRevisionId: bom + '-sub-r' + (index + 1),
    childBomUsage: bom === 'm' ? 'MBOM' : 'EBOM',
    childBomRevisionLabel: engineering[index].revisionLabel, childBomIteration: 1,
  });
  const treeAt = (bom: string, index: number) => {
    const parent = branch(bom, index);
    const marker = 'COMP-' + revisions(bom)[index].revisionId.toUpperCase();
    const leaf = makeLine({
      lineKey: bom + '-component', childPartId: marker, childPartNumber: marker,
      childPartName: 'Insert ' + marker, childPartRevisionId: marker + '-r1',
    });
    return makeBomTree({
      bomId: bom, bomRevisionId: revisions(bom)[index].revisionId,
      nodes: [
        makeTreeNode({ path: [parent.lineKey], line: parent }),
        makeTreeNode({ path: [parent.lineKey, leaf.lineKey], depth: 2, line: leaf }),
      ],
    });
  };
  const detail = (bom: string, index: number) => makeBomDetail({
    id: bom, usage: bom === 'm' ? 'MBOM' : 'EBOM', lines: [branch(bom, index)],
    revision: revisions(bom)[index], latestRevisionId: bom + '3',
    rootPartName: 'Assembly at ' + revisions(bom)[index].revisionId,
    source: bom === 'm' ? [source, selected, latest][index] : null,
    lineMappings: bom === 'm' ? [{ lineKey: 'm-module', sourceLineKey: 'e-module' }] : null,
  });
  const reads: string[] = [];
  const item = (value: unknown) => jsonResponse({ scopeVersion: 15, item: value });
  const items = (values: unknown[]) => jsonResponse({ scopeVersion: 15, items: values });
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return items([makeScope({ id: 's', scopeVersion: 15 })]);
    if (req.pathname === path + '/ecns') return items([notice]);
    if (req.pathname === path + '/ecns/issued') return item(notice);
    if (req.pathname === path + '/ecos/eco') return item({ lastApprovalId: null });
    if (req.pathname === path + '/ecns/issued/source-history') {
      return items([{ mbomId: 'm', number: 'P', name: 'Assembly', firstRelease: false, before, after }]);
    }
    if (req.pathname === path + '/parts/part-root') {
      return item(makePart({ id: 'part-root', revision: released('rev-root-a1', 'A', 1) }));
    }
    // The list and revision selectors legitimately include latest metadata.
    if (req.pathname === path + '/boms') {
      const usage = req.params.get('usage') ?? 'EBOM';
      return items([detail('e', 2), detail('m', 2)].filter((b) => usage === 'ALL' || usage === b.usage));
    }
    if (req.pathname === path + '/boms/m/source-diff' && req.params.toString() === 'mbomRevisionId=m1') {
      return item({
        ...diff(latest), status: 'CHANGES', sourceRootPartRevisionId: 'rev-root-a1', targetRootPartRevisionId: 'rev-root-a1',
        entries: [{ sourceLineKey: 'e-module', kinds: ['REVISION_CHANGED'], lineKeys: ['m-module'],
          before: branch('e', 0), after: branch('e', 2) }],
      });
    }
    for (const bom of ['e', 'm']) {
      const base = path + '/boms/' + bom;
      if (req.pathname === base + '/revisions') return items(revisions(bom));
      if (req.pathname !== base && req.pathname !== base + '/tree') continue;
      const rev = req.params.get('revisionId');
      const tree = req.pathname.endsWith('/tree');
      reads.push(req.method + ' ' + bom + (tree ? '/tree ' : ' ') + (rev ?? 'latest'));
      const index = rev === null ? 2 : revisions(bom).findIndex((r) => r.revisionId === rev);
      if (index < 0) return apiErrorResponse(404, 'NOT_FOUND');
      return tree ? item(treeAt(bom, index))
        : item(detail(bom, index));
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<><LocationProbe /><AppRoutes /></>, { entries: ['/pdm/ecn?scope=s&ecn=issued'], login: 'qa' });
  const panel = within(await screen.findByRole('region', { name: 'Issued MBOM sources' }));
  expect(await panel.findByText('Source changed')).toBeVisible();
  for (const [label, bom, rev] of [
    ['Before, MBOM C.1', 'm', 'm1'], ['Before, EBOM A.1', 'e', 'e1'],
    ['Issued, MBOM D.1', 'm', 'm2'], ['Issued, EBOM B.1', 'e', 'e2'],
  ]) {
    expect(panel.getByRole('link', { name: 'P, ' + label }))
      .toHaveAttribute('href', '/pdm/bom?scope=s&bom=' + bom + '&bomRev=' + rev);
  }
  const name = id === 'm' ? 'P, Before, MBOM C.1' : 'P, Before, EBOM A.1';
  await user.click(panel.getByRole('link', { name }));
  const pin = id + '1';
  expect(await screen.findByRole('heading', { name: 'Assembly at ' + pin }, { timeout: 3000 })).toBeVisible();
  expect(screen.getByTestId('actual-route').textContent).toBe('/pdm/bom?scope=s&bom=' + id + '&bomRev=' + pin);
  await waitFor(() => expect(screen.getByTestId('pdm-bom-revision-select')).toHaveValue(pin));
  const tree = within(await screen.findByTestId('bom-tree'));
  const historical = id === 'e' ? 'COMP-E1' : 'COMP-M1';
  const newest = id === 'e' ? 'COMP-E3' : 'COMP-M3';
  const component = await tree.findByText(historical);
  expect(component).toBeVisible();
  expect(component.closest('[role="treeitem"]')).toHaveAttribute('aria-level', '2');
  expect(tree.queryAllByText(newest, { exact: false })).toHaveLength(0);
  expect(reads).toContain('GET ' + id + ' ' + pin);
  expect(reads).toContain('GET ' + id + '/tree ' + pin);
  // M1 can also fetch its pinned E1 for the line map.
  const allowed = ['GET ' + id + ' ' + pin, 'GET ' + id + '/tree ' + pin, 'GET e e1'];
  expect(reads.filter((read) => !allowed.includes(read))).toEqual([]);
  expect(screen.queryByRole('heading', { name: 'Assembly at ' + id + '3' })).toBeNull();
});

it('keeps focus and reloads only the new linked draft after a 201 switch and a 503 read', async () => {
  const user = userEvent.setup();
  const writes: unknown[] = [];
  const reads: string[] = [];
  const compared: string[] = [];
  const pinnedReads: string[] = [];
  let recover!: () => void;
  const retry = new Promise<void>((resolve) => { recover = resolve; });
  let version = 7;
  const m1 = makeBomDetail({ id: 'm', usage: 'MBOM', revision: manufacturing[0], source, lines: [], lineMappings: [] });
  const m2 = makeBomDetail({ ...m1, revision: makeRevision({ revisionId: 'm2', revisionLabel: 'D', sequenceNo: 4 }),
    latestRevisionId: 'm2', source: selected });
  const item = (value: unknown) => jsonResponse({ scopeVersion: version, item: value });
  const items = (values: unknown[]) => jsonResponse({ scopeVersion: version, items: values });
  installMockFetch(async (req) => {
    if (req.method !== 'GET') writes.push([req.method, req.pathname, req.headers.get('If-Match'), req.body]);
    if (req.pathname === '/api/v1/pdm/scopes') return items([makeScope({ id: 's', scopeVersion: version })]);
    if (req.pathname === path + '/boms') {
      const usage = req.params.get('usage') ?? 'EBOM';
      return items(usage === 'EBOM' ? [] : [version === 7 ? m1 : m2]);
    }
    if (req.pathname === path + '/boms/m/source-revisions' && req.method === 'POST') {
      version = 8;
      return jsonResponse({ scopeId: 's', scopeVersion: version, result: m2 }, 201);
    }
    if (req.pathname === path + '/boms/m') {
      const pin = req.params.get('revisionId');
      if (!pin) reads.push('latest');
      if (pin === 'm1') { pinnedReads.push(pin); return item(m1); }
      if (pin || version !== 8) return apiErrorResponse(400, 'BAD_REQUEST');
      if (reads.length === 1) return apiErrorResponse(503, 'SERVICE_UNAVAILABLE');
      await retry;
      return item(m2);
    }
    if (req.pathname === path + '/boms/m/revisions') return items(version === 7 ? [m1.revision] : [m1.revision, m2.revision]);
    if (req.pathname === path + '/boms/m/tree') {
      return item(makeBomTree({ bomId: 'm', bomRevisionId: req.params.get('revisionId') ?? 'm2', nodes: [] }));
    }
    if (req.pathname === path + '/parts/part-root') return item(makePart({ id: 'part-root' }));
    if (req.pathname === path + '/boms/e/revisions') return items(engineering);
    if (req.pathname === path + '/boms/e') {
      const revision = engineering.find((rev) => rev.revisionId === req.params.get('revisionId'));
      return revision ? item(makeBomDetail({ id: 'e', revision, latestRevisionId: 'e3', lines: [] })) : apiErrorResponse(404, 'NOT_FOUND');
    }
    if (req.pathname === path + '/boms/m/source-diff') {
      const pin = req.params.get('mbomRevisionId');
      const target = req.params.get('targetEbomRevisionId');
      compared.push(pin + '/' + (target ?? 'latest'));
      if (pin === 'm1' && (!target || target === 'e2')) return item(diff(target ? selected : latest));
      if (pin === 'm2' && !target) return item({ ...diff(latest), mbomRevisionId: 'm2', source: selected });
      return apiErrorResponse(400, 'BAD_REQUEST');
    }
    return undefined;
  });
  renderWithProviders(<><button>Other action</button><PdmBomPage /></>, { entries: ['/pdm/bom?scope=s&bom=m&bomRev=m1'] });
  try {
    await user.selectOptions(await screen.findByTestId('pdm-mbom-source-diff-target'), 'e2');
    await user.click(await screen.findByTestId('mbom-switch-review'));
    const status = screen.getByTestId('mbom-switch-status');
    await user.click(screen.getByTestId('mbom-switch-confirm'));
    const reload = await screen.findByTestId('bom-error-reload-btn');
    expect(status).toHaveFocus();
    expect(status).toHaveTextContent('New manufacturing draft created.');
    expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).toBeNull();
    expect(pinnedReads).toContain('m1');
    expect(reads).toEqual(['latest']);
    await user.click(reload);
    await waitFor(() => expect(reads).toEqual(['latest', 'latest']));
    expect(status).toHaveFocus();
    expect(reload).not.toBeInTheDocument();
    const other = screen.getByText('Other action');
    await user.click(other);
    await act(async () => { recover(); await retry; });
    expect(await screen.findByTestId('pdm-mbom-source-diff-versions')).toHaveTextContent('B.1');
    expect(compared).toContain('m2/latest');
    expect(other).toHaveFocus();
    expect(status).toHaveTextContent('New manufacturing draft created.');
    expect(reads).toEqual(['latest', 'latest']);
    expect(writes).toEqual([['POST', path + '/boms/m/source-revisions', '"7"', {
      mbomRevisionId: 'm1', sourceEbomRevisionId: 'e1', targetEbomRevisionId: 'e2', acknowledgeLostLinks: false,
    }]]);
  } finally {
    recover();
  }
});
