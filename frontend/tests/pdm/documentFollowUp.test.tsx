import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** The whole app, after a document write was answered: refusals seen late, reads after the answer, and older errors. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const CHECKOUT = 'pdm-doc-checkout-btn';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const SUBMIT = 'pdm-doc-checkin-submit';
const BUTTON = { checkout: CHECKOUT, cancel: CANCEL, checkin: SUBMIT };
const PATH = { checkout: 'doc-1/checkout', cancel: 'doc-1/cancel-checkout', checkin: 'doc-1/checkin' };
type Action = keyof typeof BUTTON;
const ACTIONS: Action[] = ['checkout', 'cancel', 'checkin'];
const NONE = 'Not checked out';
const HELD = 'Checked out by: 김설계 (engineer)';
const OLD = { checkout: NONE, cancel: HELD, checkin: HELD };
const NEW = { checkout: HELD, cancel: NONE, checkin: NONE };
const UNKNOWN = 'The latest checkout status could not be loaded.';
const REFUSAL = '이미 체크아웃된 문서입니다.';
const TOO_LARGE = '파일이 너무 큽니다.';

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('lang');
});

async function open(action: Action) {
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' && action !== 'checkout' ? held : null,
  }));
  const state = {
    version: 5,
    /** Refuses the next writes with these reasons. */
    refuse: [] as Array<[status: number, code: string, message: string]>,
    /** Statuses for the next reads of doc-1; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: Array<{ path: string; ifMatch: string | null }> = [];
  /** Every read of documents, with the user it was sent for. */
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      writes.push({ path, ifMatch: req.ifMatch });
      await state.writeGate;
      // As on the server: the version is checked before the rest.
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      const refusal = state.refuse.shift();
      if (refusal) return apiErrorResponse(...refusal);
      const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
      state.version += 1;
      doc.checkout = path.endsWith('/checkout') ? held : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(`${req.demoUser} ${req.pathname.slice(BASE.length)}`);
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((doc) => ({ ...doc })) });
    const match = /\/documents\/(doc-[12])(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: null }] });
    if (match) {
      const first = match[1] === 'doc-1';
      const failure = first ? state.detail.shift() : undefined;
      const answer = failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === match[1])! } });
      if (first) await state.detailGate;
      return answer;
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', '/pdm/documents?scope=scope-1&doc=doc-1');
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await waitFor(() => expect(screen.getByTestId(action === 'checkout' ? CHECKOUT : CANCEL)).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const pick = () => user.upload(screen.getByTestId('pdm-doc-checkin-file'), new File(['hello'], '도면.txt', { type: 'text/plain' }));
  /** Starts a write with the keyboard. */
  const press = async (which: Action = action) => {
    const count = writes.length;
    if (which === 'checkin') await pick();
    await waitFor(() => expect(screen.getByTestId(BUTTON[which])).toBeEnabled());
    screen.getByTestId(BUTTON[which]).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(count + 1));
  };
  /** Leaves for the Parts page or for doc-2, discarding a check-in when the app asks. */
  const leave = async (to: 'page' | 'document') => {
    if (to === 'page') await user.click(screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/pdm/parts')!);
    else await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    const discard = screen.queryByTestId('unsaved-leave-btn');
    if (discard) await user.click(discard);
    if (to === 'page') await waitFor(() => expect(screen.queryByTestId('pdm-documents-page')).not.toBeInTheDocument());
    else await screen.findByRole('heading', { name: '도면 doc-2' });
  };
  const comeBack = async (from: 'page' | 'document') => {
    if (from === 'page') act(() => window.history.back());
    else await user.click(screen.getByTestId('pdm-doc-row-doc-1'));
  };
  const count = (path: string) => reads.filter((read) => read === `engineer ${path}`).length;
  return { state, writes, reads, user, gate, press, leave, comeBack, count };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const notice = () => screen.queryByTestId('pdm-doc-checkout-unconfirmed');
const retry = () => screen.getByTestId('pdm-doc-checkout-retry');
const status = () => screen.getByTestId('pdm-doc-checkout-status');
const banner = () => screen.queryByTestId('api-error-banner');

describe.each(['page', 'document'] as const)('a refusal received on another %s, then a failed first read', (away) => {
  it.each(ACTIONS)('offers Retry and then gives the reason of the refused %s', async (action) => {
    const { state, writes, user, gate, press, leave, comeBack, count } = await open(action);
    state.refuse = [[409, 'CHECKOUT_CONFLICT', REFUSAL]];
    const answer = gate('writeGate');
    await press();
    await leave(away);
    await answer();
    await quiet();
    state.detail = [503];
    await comeBack(away);
    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(notice()).toHaveTextContent(UNKNOWN);
    expect(notice()).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('pdm-doc-checkout-status')).not.toBeInTheDocument();

    const before = count('/documents/doc-1');
    const release = gate('detailGate');
    retry().focus();
    await user.keyboard('{Enter}{Enter}');
    expect(count('/documents/doc-1')).toBe(before + 1);
    expect(retry()).toHaveFocus();
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(OLD[action]));
    await waitFor(() => expect(status()).toHaveFocus());
    expect(notice()).not.toBeInTheDocument();
    expect(banner()).toHaveTextContent(REFUSAL);
    expect(count('/documents/doc-1')).toBe(before + 1);

    await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
    await leave(away);
    await comeBack(away);
    await screen.findByRole('heading', { name: '도면 doc-1' });
    await quiet();
    expect(banner()).not.toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    expect(writes).toEqual([{ path: PATH[action], ifMatch: '"5"' }]);
  });
});

it('closes the workspace without the refusal when the retried read is denied', async () => {
  const { state, writes, user, gate, press, leave, comeBack } = await open('checkout');
  state.refuse = [[409, 'CHECKOUT_CONFLICT', REFUSAL]];
  const answer = gate('writeGate');
  await press();
  await leave('page');
  await answer();
  state.detail = [503, 503, 403];
  await comeBack('page');
  await waitFor(() => expect(notice()).toBeInTheDocument());
  await user.click(retry());
  await waitFor(() => expect(state.detail).toEqual([403]));
  await waitFor(() => expect(retry()).not.toHaveAttribute('aria-disabled', 'true'));
  expect(retry()).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
  expect(screen.queryByText(REFUSAL)).not.toBeInTheDocument();
  expect(writes).toHaveLength(1);
});

it('offers no Retry notice for a first read that fails without any refused write', async () => {
  const { state, leave, comeBack } = await open('checkout');
  await leave('document');
  state.detail = [503];
  await comeBack('document');
  await waitFor(() => expect(banner()).toHaveTextContent('상세를 읽지 못했습니다.'));
  expect(notice()).not.toBeInTheDocument();
});

describe.each(ACTIONS)('leaving while the saved %s is being read', (action) => {
  const save = async (app: Awaited<ReturnType<typeof open>>) => {
    const release = app.gate('detailGate');
    const before = app.count('/documents/doc-1');
    await app.press();
    await waitFor(() => expect(app.count('/documents/doc-1')).toBe(before + 1));
    return release;
  };

  it('sends no further read for another demo user', async () => {
    const app = await open(action);
    const release = await save(app);
    await app.user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await waitFor(() => expect(app.reads.some((read) => read.startsWith('pm '))).toBe(true));
    await screen.findByTestId('pdm-doc-row-doc-1');
    await quiet();
    const before = [...app.reads];
    await release();
    await quiet();
    expect(app.reads).toEqual(before);
    expect(app.reads.filter((read) => read.startsWith('pm /documents/'))).toEqual([]);
    expect(notice()).not.toBeInTheDocument();
    expect(app.writes).toHaveLength(1);
  });

  it('sends no further read after the user left the page', async () => {
    const app = await open(action);
    const release = await save(app);
    await app.leave('page');
    await quiet();
    const before = [...app.reads];
    await release();
    await quiet();
    expect(app.reads).toEqual(before);
    expect(app.writes).toHaveLength(1);
  });

  it('updates the list but reads the history of another document only once', async () => {
    const app = await open(action);
    const release = await save(app);
    await app.leave('document');
    await release();
    await quiet();
    expect(app.count('/documents/doc-2')).toBe(1);
    expect(app.count('/documents/doc-2/revisions')).toBe(1);
    const row = within(screen.getByTestId('pdm-doc-row-doc-1'));
    if (action === 'checkout') expect(row.getByText(/checked out by/i)).toBeInTheDocument();
    else expect(row.getByText(/not checked out/i)).toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-row-doc-2')).toHaveFocus();
    expect(notice()).not.toBeInTheDocument();
  });

  it('still reads the detail, history and list once when the user stays', async () => {
    const app = await open(action);
    const before = { detail: app.count('/documents/doc-1'), history: app.count('/documents/doc-1/revisions'), list: app.count('/documents') };
    await app.press();
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    await quiet();
    expect(app.count('/documents/doc-1')).toBe(before.detail + 1);
    expect(app.count('/documents/doc-1/revisions')).toBe(before.history + 1);
    expect(app.count('/documents')).toBe(before.list + 1);
    expect(status()).toHaveFocus();
  });
});

describe('an older refusal and a different later action', () => {
  /** Another user changed the scope, so the first action is refused as stale and the page reads the new version. */
  const staleCancel = async () => {
    const app = await open('cancel');
    app.state.version = 6;
    await app.press('cancel');
    await screen.findByTestId('stale-version-banner');
    await waitFor(() => expect(screen.getByTestId(CANCEL)).toBeEnabled());
    expect(status()).toHaveTextContent(HELD);
    return app;
  };

  it('removes the refused cancellation once a check-in is sent and saved', async () => {
    const { writes, press } = await staleCancel();
    await press('checkin');
    await waitFor(() => expect(status()).toHaveTextContent(NONE));
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(banner()).not.toBeInTheDocument();
    expect(writes).toEqual([{ path: PATH.cancel, ifMatch: '"5"' }, { path: PATH.checkin, ifMatch: '"6"' }]);
  });

  it('removes the refused check-in once a cancellation is sent and saved', async () => {
    const { state, writes, press } = await open('checkin');
    state.refuse = [[413, 'FILE_TOO_LARGE', TOO_LARGE]];
    await press('checkin');
    await waitFor(() => expect(banner()).toHaveTextContent(TOO_LARGE));
    await press('cancel');
    await waitFor(() => expect(status()).toHaveTextContent(NONE));
    expect(banner()).not.toBeInTheDocument();
    expect(writes.map(({ path }) => path)).toEqual([PATH.checkin, PATH.cancel]);
  });

  it('shows the reason of the later action when that one is refused too', async () => {
    const { state, writes, press } = await staleCancel();
    state.refuse = [[413, 'FILE_TOO_LARGE', TOO_LARGE]];
    await press('checkin');
    await waitFor(() => expect(banner()).toHaveTextContent(TOO_LARGE));
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(writes).toHaveLength(2);
  });

  it('keeps a current refusal through a page Refresh and a check-in that was not sent', async () => {
    const { writes, user } = await staleCancel();
    await user.click(screen.getByTestId('pdm-doc-refresh-btn'));
    await user.click(screen.getByTestId(SUBMIT));
    expect(await screen.findByTestId('pdm-doc-validation-error')).toBeInTheDocument();
    await quiet();
    expect(screen.getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(writes).toHaveLength(1);
  });
});
