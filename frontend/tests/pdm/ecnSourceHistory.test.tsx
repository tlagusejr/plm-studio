import { afterEach, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Suspense } from 'react';
import { PdmEcnPage } from '../../src/features/pdm/change/PdmEcnPage';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import { useSession } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, bomTreeOf, makePart, makeRevision, makeScope, renderWithProviders } from './testUtils';

const revision = (revisionId: string, revisionLabel: string) => ({ revisionId, revisionLabel, iteration: 1, state: 'RELEASED' });
const before = { revision: revision('m-a', 'A'), source: { ebomBomId: 'e', ebomRevisionId: 'e-d', revisionLabel: 'D', iteration: 1 } };
const after = { revision: revision('m-b', 'B'), source: { ...before.source, ebomRevisionId: 'e-e', revisionLabel: 'E' } };
const row = { mbomId: 'm', number: 'P-100', name: 'Motor', firstRelease: false, before, after };
const result = (items: unknown[]) => jsonResponse({ scopeVersion: 9, items });
const route = '/pdm/ecn?scope=s&ecn=one';
function delayedResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

function Switch() {
  const { switchUser } = useSession();
  return <><button onClick={() => switchUser('pm')}>Switch account</button><Link to="/pdm/ecn?scope=b&ecn=one">Other scope</Link></>;
}

function open(
  history: (id: string) => Response | Promise<Response>,
  locale = 'en',
  failRefresh = '',
  intercept?: (path: string) => Response | Promise<Response> | undefined,
  entry = route,
) {
  let requested = false;
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const calls: string[] = [];
  const notice = (id: string) => ({
    id, number: 'ECN-' + id, ecoId: 'eco', ecoNumber: 'ECO', title: 'Issued', issuedBy: 'qa', issuedAt: '2026-12-23T03:00:00Z',
    items: [{ entityType: 'BOM', entityId: 'm', usage: 'MBOM', number: row.number, name: row.name, from: before.revision, to: after.revision }],
  });
  installMockFetch((req) => {
    const base = '/api/v1/pdm/scopes';
    const response = intercept?.(req.pathname.slice(base.length));
    if (response) return response;
    if (failRefresh && req.pathname === base + failRefresh) {
      if (requested) return apiErrorResponse(403, 'FORBIDDEN', 'Access revoked');
      requested = true;
    }
    if (req.pathname === base) return jsonResponse({ items: [makeScope({ id: 's' }), makeScope({ id: 'b' })] });
    if (req.pathname === base + '/s/boms/e') {
      calls.push(req.method + ' EBOM ' + req.params.get('revisionId'));
      return apiErrorResponse(403, 'FORBIDDEN');
    }
    if (req.pathname === base + '/s/ecns') return result([notice('one'), notice('two')]);
    if (req.pathname === base + '/s/ecos/eco') return jsonResponse({ scopeVersion: 9, item: { lastApprovalId: null } });
    for (const id of ['one', 'two']) {
      const path = base + '/s/ecns/' + id;
      if (req.pathname === path) return jsonResponse({ scopeVersion: 9, item: notice(id) });
      if (req.pathname === path + '/source-history') {
        calls.push(req.method + ' ' + id);
        return history(id);
      }
    }
    return undefined;
  });
  renderWithProviders(<><Switch /><AppRoutes /></>, { entries: [entry], login: 'qa' });
  return calls;
}

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it('links both issued sides, distinguishes first, unchanged and unavailable and makes one batch request', async () => {
  const calls = open(() => result([
    row, { ...row, mbomId: 'm2', number: 'P-102', firstRelease: true, before: null },
    { ...row, mbomId: 'm3', number: 'P-103', before: { ...before, source: after.source } },
    { ...row, mbomId: 'm4', number: 'P-104', before: null }, { ...row, mbomId: 'm5', number: 'P-105', after: { ...after, source: null } },
  ]));
  const panel = within(await screen.findByRole('region', { name: 'Issued MBOM sources' }));
  const first = await panel.findByRole('link', { name: 'P-100, Before, MBOM A.1' });
  first.focus();
  await userEvent.tab();
  expect(panel.getByRole('link', { name: 'P-100, Before, EBOM D.1' })).toHaveFocus();
  for (const [id, rev] of [['m', 'm-a'], ['m', 'm-b'], ['e', 'e-d'], ['e', 'e-e']]) {
    expect(panel.getAllByRole('link').some((a) => a.getAttribute('href') === '/pdm/bom?scope=s&bom=' + id + '&bomRev=' + rev)).toBe(true);
  }
  expect(panel.getByText('Source changed')).toBeVisible();
  expect(panel.getByText('Source unchanged')).toBeVisible();
  expect(panel.getByText('First release')).toBeVisible();
  expect(panel.getAllByText('History unavailable')).toHaveLength(2);
  expect(calls).toEqual(['GET one']);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(calls).toEqual(['GET one', 'GET EBOM e-d']));
});

it('drops late responses when the notice changes', async () => {
  const deferred = delayedResponse();
  const calls = open((id) => id === 'one' ? deferred.promise : result([{ ...row, name: 'Second motor' }]));
  await waitFor(() => expect(calls).toEqual(['GET one']));
  await userEvent.click(screen.getByTestId('pdm-ecn-row-two'));
  await screen.findByText(/Second motor/);
  await act(async () => deferred.resolve(result([{ ...row, name: 'Stale motor' }])));
  expect(screen.queryByText(/Stale motor/)).toBeNull();
});

it.each(['Switch account', 'Other scope'])('clears previous pins on %s', async (name) => {
  open(() => result([row]), 'ko');
  await screen.findByText('원본 변경');
  await userEvent.click(screen.getByText(name));
  expect(screen.queryByText('원본 변경')).toBeNull();
});

it('hides retained data during refresh and on recoverable failure', async () => {
  const pending = delayedResponse();
  let reads = 0;
  open(() => ++reads === 1 ? result([row]) : pending.promise);
  await screen.findByText('Source changed');
  await userEvent.click(screen.getByTestId('pdm-ecn-detail-refresh'));
  expect(screen.queryByText('Source changed')).toBeNull();
  await act(async () => pending.resolve(apiErrorResponse(503, 'UNAVAILABLE')));
  await screen.findByText('Could not load issued MBOM sources.');
  expect(screen.getByTestId('pdm-ecn-list')).toBeVisible();
  expect(screen.queryByText('Source changed')).toBeNull();
});

it.each([
  ['pdm-ecn-detail-refresh', '/s/ecns/one'],
  ['pdm-ecn-refresh-btn', '/s/ecns'],
])('clears the panel after a failed parent refresh via %s', async (button, path) => {
  const calls = open(() => result([row]), 'en', path);
  await screen.findByText('Source changed');
  await userEvent.click(screen.getByTestId(button));
  await screen.findByText(/Access revoked/);
  expect(screen.queryByTestId('pdm-ecn-list')).toBeNull();
  expect(screen.queryByTestId('pdm-ecn-detail')).toBeNull();
  expect(screen.queryByText('Source changed')).toBeNull();
  expect(calls).toEqual(['GET one']);
});

it('keeps issued detail and history when only the list fails, without claiming an empty list', async () => {
  let failed = true;
  const calls = open(() => result([row]), 'en', '', (path) =>
    failed && path === '/s/ecns' ? apiErrorResponse(503, 'UNAVAILABLE', 'List failed') : undefined);
  expect(await screen.findByText('Source changed')).toBeVisible();
  expect(screen.getByTestId('pdm-ecn-detail')).toBeVisible();
  expect(screen.getByTestId('pdm-ecn-list-failed')).toBeVisible();
  expect(screen.queryByText('발행된 ECN이 없습니다.')).toBeNull();
  failed = false;
  await userEvent.click(screen.getByTestId('pdm-ecn-refresh-btn'));
  expect(await screen.findByTestId('pdm-ecn-list')).toBeVisible();
  expect(screen.queryByTestId('pdm-ecn-list-failed')).toBeNull();
  expect(await screen.findByText('Source changed')).toBeVisible();
  expect(calls.every((call) => call === 'GET one')).toBe(true);
});

it('still reports a genuinely empty list', async () => {
  open(() => result([row]), 'en', '', (path) => path === '/s/ecns' ? result([]) : undefined, '/pdm/ecn?scope=s');
  expect(await screen.findByText('발행된 ECN이 없습니다.')).toBeVisible();
  expect(screen.queryByTestId('pdm-ecn-list-failed')).toBeNull();
});

it('offers a retry at the history area after a failed scope check', async () => {
  let failed = false;
  open(() => result([row]), 'en', '', (path) => failed && !path ? apiErrorResponse(503, 'UNAVAILABLE') : undefined);
  await screen.findByText('Source changed');
  failed = true;
  await userEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
  const paused = await screen.findByTestId('ecn-source-paused');
  expect(screen.queryByText('Source changed')).toBeNull();
  failed = false;
  await userEvent.click(within(paused).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Source changed')).toBeVisible();
});

it('invalidates all notice data when evidence retry is denied and ignores late history', async () => {
  const pending = delayedResponse();
  let attempts = 0;
  const calls = open(() => pending.promise, 'en', '', (path) => {
    if (path === '/s/ecos/eco') return jsonResponse({ item: { lastApprovalId: 'approved' } });
    if (path.endsWith('/approved/impact')) return ++attempts === 1
      ? apiErrorResponse(500, 'SERVER_ERROR') : apiErrorResponse(403, 'FORBIDDEN', 'Denied evidence');
  });
  const retry = await screen.findByTestId('eco-impact-evidence-retry');
  await waitFor(() => expect(calls).toEqual(['GET one']));
  expect(screen.getByTestId('pdm-ecn-detail')).toBeVisible();
  await userEvent.click(retry);
  await screen.findByText('Denied evidence');
  await act(async () => pending.resolve(result([row])));
  expect(screen.queryByTestId('pdm-ecn-list')).toBeNull();
  expect(screen.queryByTestId('eco-impact-evidence')).toBeNull();
  expect(screen.queryByText('Source changed')).toBeNull();
});

it('invalidates the list, detail and evidence on history denial', async () => {
  open(() => apiErrorResponse(403, 'FORBIDDEN', 'Denied history'));
  await screen.findByText('Denied history');
  expect(screen.queryByTestId('pdm-ecn-list')).toBeNull();
  expect(screen.queryByTestId('pdm-ecn-detail')).toBeNull();
  expect(screen.queryByTestId('eco-impact-evidence')).toBeNull();
});

it.each([route, '/pdm/ecn?ecn=one'])('never forwards a removed scope selection from %s', async (entry) => {
  const pending = delayedResponse();
  const reads: string[] = [];
  let removed = false;
  const calls = open(() => pending.promise, 'en', '', (path) => {
    reads.push(path);
    if (!path && removed) return jsonResponse({ items: [makeScope({ id: 'b' })] });
    if (path === '/b/ecns') return result([]);
  }, entry);
  await waitFor(() => expect(calls).toEqual(['GET one']));
  removed = true;
  await userEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await waitFor(() => expect(reads).toContain('/b/ecns'));
  await act(async () => pending.resolve(result([row])));
  expect(reads.filter((path) => path.startsWith('/b/ecns/'))).toEqual([]);
  expect(screen.queryByTestId('pdm-ecn-detail')).toBeNull();
  expect(screen.queryByText('Source changed')).toBeNull();
});

it('follows the issued MBOM link without requesting an unavailable comparison', async () => {
  const detail = makeBomDetail({ id: 'm', usage: 'MBOM', revision: makeRevision({ revisionId: 'm-b', state: 'RELEASED' }), source: null, lineMappings: null });
  const reads: string[] = [];
  open(() => result([{ ...row, after: { ...after, source: null } }]), 'en', '', path => {
    if (path.startsWith('/s/boms/')) reads.push(path);
    if (path === '/s/boms') return result([detail]);
    if (path === '/s/boms/m') return jsonResponse({ scopeVersion: 9, item: detail });
    if (path === '/s/boms/m/revisions') return result([detail.revision]);
    if (path === '/s/boms/m/tree') return jsonResponse({ scopeVersion: 9, item: bomTreeOf(detail) });
    if (path === '/s/parts/part-root') return jsonResponse({ scopeVersion: 9, item: makePart({ id: 'part-root' }) });
    if (path.endsWith('/source-diff')) return apiErrorResponse(404, 'NOT_FOUND');
  });
  await userEvent.click(await screen.findByRole('link', { name: 'P-100, Issued, MBOM B.1' }));
  await screen.findByTestId('pdm-bom-reload-btn');
  await screen.findAllByText('P-ROOT', { exact: false });
  await waitFor(() => expect(reads).toContain('/s/boms/m/tree'));
  expect(reads).not.toContain('/s/boms/m/source-diff');
  expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).toBeNull();
});

it('binds a pending notice replace to the first scope and accepts a new navigation', async () => {
  const base = '/api/v1/pdm/scopes';
  const query = '?ecn=one&q=keep';
  const reads: string[] = [];
  let items = [makeScope({ id: 'A' }), makeScope({ id: 'B' })];
  installMockFetch(({ pathname }) => {
    if (pathname === base) return jsonResponse({ items });
    if (pathname.endsWith('/ecns')) return result([]);
    if (pathname.includes('/ecns/')) {
      reads.push(pathname.slice(base.length));
      return new Promise<Response>(() => {});
    }
  });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let hold = true;
  function Route() {
    const { search } = useLocation();
    const navigate = useNavigate();
    if (hold && search === query + '&scope=A') throw pending;
    return <><button data-testid="route" onClick={() => navigate('?ecn=two')}>{search}</button>
      <button onClick={() => navigate(-1)}>Back</button><button onClick={() => navigate(1)}>Forward</button></>;
  }
  renderWithProviders(<Suspense fallback={null}><Route /><PdmEcnPage /></Suspense>, { entries: ['/pdm/ecn' + query] });
  const route = () => screen.getByTestId('route').textContent;
  await waitFor(() => expect(screen.getByTestId('pdm-scope-select')).toHaveValue('A'));
  expect(route()).toBe(query);
  items = items.slice(1);
  await act(async () => { fireEvent.click(screen.getByTestId('pdm-scope-refresh-btn')); });
  expect(screen.getByTestId('pdm-scope-select')).toHaveValue('B');
  hold = false;
  await act(async () => release());
  expect(reads).toEqual([]);
  expect(route()).toBe('?q=keep&scope=B');
  fireEvent.click(screen.getByTestId('route'));
  await waitFor(() => expect(reads).toEqual(['/B/ecns/two']));
  await userEvent.click(screen.getByText('Back'));
  await waitFor(() => expect(route()).toBe('?q=keep&scope=B'));
  await userEvent.click(screen.getByText('Forward'));
  await waitFor(() => expect(route()).toBe('?ecn=two&scope=B'));
  expect(reads).not.toContain('/B/ecns/one');
});
