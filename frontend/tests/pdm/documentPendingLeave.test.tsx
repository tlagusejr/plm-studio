import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** The whole app. The user leaves while a checkout, cancellation or check-in is unanswered, and comes back. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
type Action = 'checkout' | 'cancel';
const ACTIONS: Action[] = ['checkout', 'cancel'];
const CHECKOUT = 'pdm-doc-checkout-btn';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const SUBMIT = 'pdm-doc-checkin-submit';
const BUTTON = { checkout: CHECKOUT, cancel: CANCEL };
const NONE = 'Not checked out';
const HELD = 'Checked out by: 김설계 (engineer)';
const OLD = { checkout: NONE, cancel: HELD };
const NEW = { checkout: HELD, cancel: NONE };
const SENT = {
  checkout: { path: 'doc-1/checkout', ifMatch: '"5"' },
  cancel: { path: 'doc-1/cancel-checkout', ifMatch: '"5"' },
  checkin: { path: 'doc-1/checkin', ifMatch: '"5"', file: '첫째.txt', note: '첫 메모' },
};
const REFUSAL = '이미 체크아웃된 문서입니다.';
const other = (action: Action): Action => (action === 'checkout' ? 'cancel' : 'checkout');

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('lang');
});

async function open(start: 'free' | 'held') {
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' && start === 'held' ? held : null,
  }));
  const state = {
    version: 5, reject: false, denied: false, detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: Array<{ path: string; ifMatch: string | null; file?: string; note?: unknown }> = [];
  const reads = { 'doc-1': 0, 'doc-2': 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: state.denied ? [] : [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    }
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      const form = req.rawBody instanceof FormData ? req.rawBody : null;
      const file = form?.get('file') as File | undefined;
      writes.push({ path, ifMatch: req.ifMatch, ...(form && { file: file!.name, note: form.get('note') }) });
      await state.writeGate;
      // As on the server: the version is checked first, then the checkout.
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', REFUSAL);
      const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
      state.version += 1;
      doc.checkout = path.endsWith('/checkout') ? held : null;
      if (file) doc.file = { fileName: file.name, sizeBytes: file.size, sha256: 'a'.repeat(64), mimeType: 'text/plain' } as PdmDocument['file'];
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (state.denied && req.pathname.startsWith(BASE)) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((doc) => ({ ...doc })) });
    const match = /\/documents\/(doc-[12])(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: docs.find((item) => item.id === match[1])!.file }] });
    if (match) {
      const id = match[1] as keyof typeof reads;
      reads[id] += 1;
      const failure = id === 'doc-1' ? state.detail.shift() : undefined;
      const answer = failure ? apiErrorResponse(failure, 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === id)! } });
      await state.detailGate;
      return answer;
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', '/pdm/documents?scope=scope-1&doc=doc-1');
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await waitFor(() => expect(screen.getByTestId(start === 'free' ? CHECKOUT : CANCEL)).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const fill = async (name: string, text: string) => {
    await user.type(screen.getByTestId('pdm-doc-checkin-note'), text);
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), new File(['hello'], name, { type: 'text/plain' }));
  };
  /** Sends the write by keyboard and keeps its answer back. */
  const send = async (id: string) => {
    const release = gate('writeGate');
    screen.getByTestId(id).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(1));
    return release;
  };
  const sendCheckin = async () => {
    await fill('첫째.txt', '첫 메모');
    return send(SUBMIT);
  };
  const menu = () => user.click(screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/pdm/parts')!);
  const gone = () => waitFor(() => expect(screen.queryByTestId('pdm-documents-page')).not.toBeInTheDocument());
  const back = async () => {
    act(() => window.history.back());
    await screen.findByRole('heading', { name: '도면 doc-1' });
    await screen.findByTestId('pdm-doc-versions-list');
  };
  const select = async (id: string) => {
    await user.click(screen.getByTestId(`pdm-doc-row-${id}`));
    await screen.findByRole('heading', { name: `도면 ${id}` });
  };
  /** Leaves the page by the menu and returns with Back. Nothing may ask, because nothing is unsaved. */
  const leaveAndReturn = async () => {
    await menu();
    expect(prompt()).not.toBeInTheDocument();
    await gone();
    await back();
  };
  return { state, writes, reads, user, gate, fill, send, sendCheckin, menu, gone, back, select, leaveAndReturn };
}

const prompt = () => screen.queryByTestId('unsaved-changes-modal');
const status = () => screen.getByTestId('pdm-doc-checkout-status');
const warning = () => screen.queryByTestId('pdm-doc-checkout-unconfirmed');
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

describe.each(ACTIONS)('leaving the Documents page while the %s is unanswered', (action) => {
  const start = action === 'checkout' ? 'free' : 'held';

  it('does not offer or send the same write again after Back', async () => {
    const { writes, user, send, leaveAndReturn } = await open(start);
    const release = await send(BUTTON[action]);
    await leaveAndReturn();
    expect(status()).toHaveTextContent(OLD[action]);
    const command = screen.getByTestId(BUTTON[action]);
    expect.soft(command).toBeDisabled();
    command.focus();
    await user.keyboard('{Enter}');
    await user.click(command);
    expect.soft(writes).toEqual([SENT[action]]);
    await release();
    await quiet();
    expect.soft(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action]]);
  });

  it('shows the saved status by one read of its own after Back', async () => {
    const { writes, reads, user, send, leaveAndReturn } = await open(start);
    const release = await send(BUTTON[action]);
    await leaveAndReturn();
    const search = screen.getByTestId('pdm-doc-search-input');
    await user.click(search);
    const before = reads['doc-1'];
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    await waitFor(() => expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled());
    await quiet();
    expect(reads['doc-1']).toBe(before + 1);
    expect(search).toHaveFocus();
    expect(writes).toEqual([SENT[action]]);
  });

  it('warns after Back when the write is saved but its read fails', async () => {
    const { state, writes, user, send, leaveAndReturn } = await open(start);
    const release = await send(BUTTON[action]);
    await leaveAndReturn();
    state.detail = [503];
    await release();
    await waitFor(() => expect(warning()).toBeInTheDocument());
    expect(screen.queryByText(OLD[action])).not.toBeInTheDocument();
    await user.click(screen.getByTestId('pdm-doc-checkout-retry'));
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(writes).toEqual([SENT[action]]);
  });

  it('says so when the write is refused after Back, and allows one deliberate retry', async () => {
    const { state, writes, user, send, leaveAndReturn } = await open(start);
    state.reject = true;
    const release = await send(BUTTON[action]);
    await leaveAndReturn();
    await release();
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    await waitFor(() => expect(screen.getByTestId(BUTTON[action])).toBeEnabled());
    expect(status()).toHaveTextContent(OLD[action]);
    await quiet();
    expect(writes).toEqual([SENT[action]]);
    state.reject = false;
    await user.click(screen.getByTestId(BUTTON[action]));
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action], SENT[action]]);
  });

  it('says once that the write was refused while another page was open', async () => {
    const { state, writes, reads, user, send, menu, gone, back } = await open(start);
    state.reject = true;
    const release = await send(BUTTON[action]);
    await menu();
    await gone();
    const before = reads['doc-1'];
    await release();
    await quiet();
    expect(reads['doc-1']).toBe(before);
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    await back();
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    expect(reads['doc-1']).toBe(before + 1);
    expect(screen.getByTestId(BUTTON[action])).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    await menu();
    await gone();
    await back();
    await quiet();
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action]]);
  });

  it('says so when the write is refused after returning from another document', async () => {
    const { state, writes, send, select } = await open(start);
    state.reject = true;
    const release = await send(BUTTON[action]);
    await select('doc-2');
    await select('doc-1');
    await release();
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    expect(screen.getByTestId('pdm-doc-row-doc-1')).toHaveFocus();
    await select('doc-2');
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action]]);
  });

  it('reads the saved status once when the answer came while another page was open', async () => {
    const { writes, reads, send, menu, gone, back } = await open(start);
    const release = await send(BUTTON[action]);
    await menu();
    await gone();
    const before = reads['doc-1'];
    await release();
    await quiet();
    expect(reads['doc-1']).toBe(before);
    await back();
    expect(status()).toHaveTextContent(NEW[action]);
    await waitFor(() => expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled());
    await quiet();
    expect(reads['doc-1']).toBe(before + 1);
    expect(warning()).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action]]);
  });

  it('shows nothing after Back when reading is no longer allowed', async () => {
    const { state, writes, reads, send, menu, gone } = await open(start);
    state.reject = true;
    const release = await send(BUTTON[action]);
    await menu();
    await gone();
    state.denied = true;
    act(() => window.history.back());
    await screen.findByTestId('pdm-documents-page');
    await quiet();
    const before = { ...reads };
    await release();
    await quiet();
    expect(reads).toEqual(before);
    expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument();
    expect(screen.queryByText(REFUSAL)).not.toBeInTheDocument();
    expect(writes).toEqual([SENT[action]]);
  });
});

/** Leaving a check-in that is being sent asks first, because its file and note are still in the form. */
describe.each(['page', 'document'] as const)('leaving the %s while a check-in is unanswered', (from) => {
  const leave = async (app: Awaited<ReturnType<typeof open>>) => {
    if (from === 'page') await app.menu();
    else await app.user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    await waitFor(() => expect(prompt()).toBeInTheDocument());
    expect(prompt()).toHaveTextContent('If you leave now, your unsaved changes will be lost.');
  };
  const discard = async (app: Awaited<ReturnType<typeof open>>) => {
    await app.user.click(screen.getByTestId('unsaved-leave-btn'));
    if (from === 'page') await app.gone();
    else await screen.findByRole('heading', { name: '도면 doc-2' });
  };
  const comeBack = (app: Awaited<ReturnType<typeof open>>) => (from === 'page' ? app.back() : app.select('doc-1'));

  it('keeps the file and note when the user stays', async () => {
    const app = await open('held');
    const release = await app.sendCheckin();
    await leave(app);
    await app.user.click(screen.getByTestId('unsaved-stay-btn'));
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue('첫 메모');
    expect(screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file').files).toHaveLength(1);
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(NONE));
    expect(app.writes).toEqual([SENT.checkin]);
  });

  it('sends no second check-in or cancellation after the return', async () => {
    const app = await open('held');
    const release = await app.sendCheckin();
    await leave(app);
    await discard(app);
    await comeBack(app);
    expect(status()).toHaveTextContent(HELD);
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue('');
    await app.fill('둘째.txt', '둘째 메모');
    expect.soft(screen.getByTestId(SUBMIT)).toBeDisabled();
    await app.user.click(screen.getByTestId(SUBMIT));
    await app.user.click(screen.getByTestId(CANCEL));
    expect(app.writes).toEqual([SENT.checkin]);
    await release();
  });

  it('shows the saved check-in by itself and keeps nothing for the next checkout', async () => {
    const app = await open('held');
    const release = await app.sendCheckin();
    await leave(app);
    await discard(app);
    await comeBack(app);
    await app.fill('둘째.txt', '둘째 메모');
    screen.getByTestId('pdm-doc-checkin-note').focus();
    const before = app.reads['doc-1'];
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(NONE));
    await waitFor(() => expect(status()).toHaveFocus());
    expect(await screen.findByTestId('pdm-doc-current-file')).toHaveTextContent('첫째.txt');
    expect(app.reads['doc-1']).toBe(before + 1);
    await app.user.click(screen.getByTestId(CHECKOUT));
    expect(await screen.findByTestId('pdm-doc-checkin-note')).toHaveValue('');
    expect(screen.queryByText(/둘째\.txt/)).not.toBeInTheDocument();
    expect(app.writes).toEqual([SENT.checkin, { path: 'doc-1/checkout', ifMatch: '"6"' }]);
  });

  it('says so when the check-in is refused after the return and keeps what was entered since', async () => {
    const app = await open('held');
    app.state.reject = true;
    const release = await app.sendCheckin();
    await leave(app);
    await discard(app);
    await comeBack(app);
    await app.fill('둘째.txt', '둘째 메모');
    const note = screen.getByTestId('pdm-doc-checkin-note');
    note.focus();
    await release();
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    await waitFor(() => expect(screen.getByTestId(SUBMIT)).toBeEnabled());
    expect(screen.getByTestId('pdm-doc-checkin-note')).toBe(note);
    expect(note).toHaveValue('둘째 메모');
    expect(note).toHaveFocus();
    expect(app.writes).toEqual([SENT.checkin]);
    app.state.reject = false;
    await app.user.click(screen.getByTestId(SUBMIT));
    await waitFor(() => expect(status()).toHaveTextContent(NONE));
    expect(app.writes).toEqual([SENT.checkin, { ...SENT.checkin, file: '둘째.txt', note: '둘째 메모' }]);
  });

  it('leaves without an answer to the prompt once the check-in is saved', async () => {
    const app = await open('held');
    const release = await app.sendCheckin();
    await leave(app);
    // The answer and the read after it arrive apart, as on a network.
    const releaseRead = app.gate('detailGate');
    await release();
    await waitFor(() => expect(prompt()).not.toBeInTheDocument());
    if (from === 'page') await app.gone();
    await releaseRead();
    if (from === 'document') await screen.findByRole('heading', { name: '도면 doc-2' });
    await comeBack(app);
    expect(status()).toHaveTextContent(NONE);
    expect(app.writes).toEqual([SENT.checkin]);
  });

  it('keeps the file, the note and the reason when the check-in is refused at the prompt', async () => {
    const app = await open('held');
    app.state.reject = true;
    const release = await app.sendCheckin();
    await leave(app);
    await release();
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    await app.user.click(screen.getByTestId('unsaved-stay-btn'));
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue('첫 메모');
    expect(screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file').files).toHaveLength(1);
    expect(app.writes).toEqual([SENT.checkin]);
  });
});
