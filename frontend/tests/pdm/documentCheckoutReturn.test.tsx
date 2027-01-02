import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { useSession } from '../../src/context/SessionContext';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** Document A is left and selected again before its checkout, or the cancellation of it, is answered. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
type Action = 'checkout' | 'cancel';
const ACTIONS: Action[] = ['checkout', 'cancel'];
const BUTTON = { checkout: 'pdm-doc-checkout-btn', cancel: 'pdm-doc-cancel-checkout-btn' };
const NONE = 'Not checked out';
const HELD = 'Checked out by: 김설계 (engineer)';
const OLD = { checkout: NONE, cancel: HELD };
const NEW = { checkout: HELD, cancel: NONE };
const WARNING = {
  checkout: 'The document was checked out, but the latest status could not be loaded.',
  cancel: 'The checkout was cancelled, but the latest status could not be loaded.',
};
const POST = {
  checkout: { path: 'doc-1/checkout', ifMatch: '"5"', body: null },
  cancel: { path: 'doc-1/cancel-checkout', ifMatch: '"5"', body: null },
};
const other = (action: Action): Action => (action === 'checkout' ? 'cancel' : 'checkout');

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.sessionStorage.clear();
  document.documentElement.removeAttribute('lang');
});

const SwitchUser = () => {
  const { switchUser } = useSession();
  return <button type="button" onClick={() => switchUser('pm')}>switch user</button>;
};

async function open(action: Action) {
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' && action === 'cancel' ? held : null,
  }));
  const state = {
    version: 5, reject: false, denied: false,
    /** The server saves at once and only its answer is late. Otherwise it also saves late. */
    savedFirst: false,
    /** Statuses for the next reads of doc-1; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: Array<{ path: string; ifMatch: string | null; body: unknown }> = [];
  const reads = { 'doc-1': 0, 'doc-2': 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: state.denied ? [] : [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    }
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      writes.push({ path, ifMatch: req.ifMatch, body: req.rawBody ?? null });
      const save = () => {
        if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '체크아웃 상태가 바뀌었습니다.');
        if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '충돌');
        const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
        state.version += 1;
        doc.checkout = path.endsWith('/checkout') ? held : null;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
      };
      const early = state.savedFirst ? save() : null;
      await state.writeGate;
      return early ?? save();
    }
    if (state.denied) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((doc) => ({ ...doc })) });
    const match = /\/documents\/(doc-[12])(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: null }] });
    if (match) {
      const id = match[1] as keyof typeof reads;
      reads[id] += 1;
      const failure = id === 'doc-1' ? state.detail.shift() : undefined;
      // The answer describes the moment of the request, also when it is delivered late.
      const answer = failure ? apiErrorResponse(failure, 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === id)! } });
      await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<I18nProvider><SwitchUser /><PdmDocumentsPage /></I18nProvider>, {
    entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer',
  });
  await waitFor(() => expect(screen.getByTestId(BUTTON[action])).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const select = async (id: 'doc-1' | 'doc-2') => {
    await user.click(screen.getByTestId(`pdm-doc-row-${id}`));
    await screen.findByRole('heading', { name: `도면 ${id}` });
  };
  /** Sends the write for A by keyboard, opens B, and selects A again unless told otherwise. */
  const leave = async (back = true) => {
    const release = gate('writeGate');
    screen.getByTestId(BUTTON[action]).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(1));
    await select('doc-2');
    if (back) await select('doc-1');
    return release;
  };
  return { state, docs, held, writes, reads, user, gate, select, leave };
}

const status = () => screen.getByTestId('pdm-doc-checkout-status');
const warning = () => screen.queryByTestId('pdm-doc-checkout-unconfirmed');
const row = (id: string) => screen.getByTestId(`pdm-doc-row-${id}`);
/** Lets any request that is going to follow start and be answered. */
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

describe.each(ACTIONS)('returning before the %s is answered', (action) => {
  it('does not send the same write twice', async () => {
    const { writes, user, leave } = await open(action);
    const release = await leave();
    expect(status()).toHaveTextContent(OLD[action]);
    const command = screen.getByTestId(BUTTON[action]);
    expect.soft(command).toBeDisabled();
    await user.click(command);
    command.focus();
    await user.keyboard('{Enter}');
    expect.soft(writes).toEqual([POST[action]]);
    await release();
    await quiet();
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([POST[action]]);
  });

  it('reads the saved status once by itself and leaves focus alone', async () => {
    const { writes, reads, leave } = await open(action);
    const release = await leave();
    const before = { ...reads };
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled();
    await quiet();
    expect(reads).toEqual({ 'doc-1': before['doc-1'] + 1, 'doc-2': before['doc-2'] });
    expect(row('doc-1')).toHaveFocus();
    expect(writes).toEqual([POST[action]]);
  });

  it('replaces a read that started before the write was saved', async () => {
    const { writes, gate, user, leave } = await open(action);
    const release = await leave(false);
    const releaseRead = gate('detailGate');
    await user.click(row('doc-1'));
    await release();
    await releaseRead();
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(writes).toEqual([POST[action]]);
  });

  it('locks the opposite command until a write that is already saved is answered', async () => {
    const { state, writes, user, leave } = await open(action);
    state.savedFirst = true;
    const release = await leave();
    expect(status()).toHaveTextContent(NEW[action]);
    const command = screen.getByTestId(BUTTON[other(action)]);
    expect.soft(command).toBeDisabled();
    await user.click(command);
    expect.soft(writes).toEqual([POST[action]]);
    await release();
    await waitFor(() => expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled());
    expect(status()).toHaveTextContent(NEW[action]);
  });

  it('warns without the old status or a new write when the following read fails', async () => {
    const { state, writes, reads, user, leave } = await open(action);
    const release = await leave();
    state.detail = [503];
    const before = reads['doc-1'];
    await release();
    await waitFor(() => expect(warning()).toHaveTextContent(WARNING[action]));
    expect(screen.queryByText(OLD[action])).not.toBeInTheDocument();
    expect(row('doc-1')).toHaveFocus();
    await user.click(screen.getByTestId('pdm-doc-checkout-retry'));
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    await waitFor(() => expect(status()).toHaveFocus());
    expect(reads['doc-1']).toBe(before + 2);
    expect(writes).toEqual([POST[action]]);
  });

  it('reads again and allows one deliberate retry after a rejection', async () => {
    const { state, writes, reads, user, leave } = await open(action);
    state.reject = true;
    const release = await leave();
    const before = reads['doc-1'];
    await release();
    await waitFor(() => expect(reads['doc-1']).toBe(before + 1));
    await waitFor(() => expect(screen.getByTestId(BUTTON[action])).toBeEnabled());
    expect(status()).toHaveTextContent(OLD[action]);
    await quiet();
    expect(writes).toEqual([POST[action]]);
    state.reject = false;
    await user.click(screen.getByTestId(BUTTON[action]));
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(writes).toEqual([POST[action], POST[action]]);
  });

  it('claims nothing about the write when it is rejected and the following read fails', async () => {
    const { state, writes, leave } = await open(action);
    state.reject = true;
    const release = await leave();
    state.detail = [503];
    await release();
    await waitFor(() => expect(warning()).toHaveTextContent('The latest checkout status could not be loaded.'));
    expect(screen.queryByText(OLD[action])).not.toBeInTheDocument();
    expect(writes).toEqual([POST[action]]);
  });

  it('leaves the other document alone when the answer arrives there', async () => {
    const { writes, reads, leave, select } = await open(action);
    const release = await leave(false);
    await waitFor(() => expect(screen.getByTestId(BUTTON.checkout)).toBeEnabled());
    const before = { ...reads };
    await release();
    await quiet();
    expect(reads).toEqual({ ...before, 'doc-2': before['doc-2'] + 1 });
    expect(warning()).not.toBeInTheDocument();
    expect(row('doc-2')).toHaveFocus();
    expect(screen.getByTestId(BUTTON.checkout)).toBeEnabled();
    await select('doc-1');
    expect(status()).toHaveTextContent(NEW[action]);
    expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled();
    expect(writes).toEqual([POST[action]]);
  });

  it('reads nothing when access was lost before the answer', async () => {
    const { state, writes, reads, user, leave } = await open(action);
    const release = await leave();
    state.denied = true;
    await user.click(screen.getByTestId('pdm-doc-refresh-btn'));
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    const before = { ...reads };
    await release();
    await quiet();
    expect(reads).toEqual(before);
    expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument();
    expect(writes).toEqual([POST[action]]);
  });

  it('leaves a later session of another user alone', async () => {
    const { writes, reads, user, leave, select } = await open(action);
    const release = await leave();
    await user.click(screen.getByRole('button', { name: 'switch user' }));
    // Another user starts without a selected document.
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    await screen.findByTestId('pdm-doc-row-doc-1');
    await select('doc-1');
    await screen.findByTestId(action === 'checkout' ? BUTTON.checkout : 'pdm-doc-other-checkout');
    if (action === 'checkout') await waitFor(() => expect(screen.getByTestId(BUTTON.checkout)).toBeEnabled());
    const before = { ...reads };
    await release();
    await quiet();
    expect(reads).toEqual(before);
    expect(warning()).not.toBeInTheDocument();
    expect(writes).toEqual([POST[action]]);
  });
});

describe('check-in form of the returned document while its cancellation is pending', () => {
  const fill = async (user: ReturnType<typeof userEvent.setup>) => {
    const note = screen.getByTestId<HTMLTextAreaElement>('pdm-doc-checkin-note');
    await user.type(note, '원문 메모');
    const file = screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file');
    await user.upload(file, new File(['hello'], '도면.txt', { type: 'text/plain' }));
    return { note, file };
  };

  it('does not send a check-in beside the cancellation', async () => {
    const { writes, user, leave } = await open('cancel');
    const release = await leave();
    await fill(user);
    await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
    expect(writes).toEqual([POST.cancel]);
    await release();
  });

  it('drops the note and file once the cancellation is saved', async () => {
    const { user, leave } = await open('cancel');
    const release = await leave();
    await fill(user);
    await release();
    await user.click(await screen.findByTestId(BUTTON.checkout));
    expect(await screen.findByTestId('pdm-doc-checkin-note')).toHaveValue('');
    expect(screen.queryByText(/도면\.txt/)).not.toBeInTheDocument();
  });

  it('keeps the note and file when the cancellation is rejected', async () => {
    const { state, reads, user, leave } = await open('cancel');
    state.reject = true;
    const release = await leave();
    const { note, file } = await fill(user);
    const before = reads['doc-1'];
    await release();
    await waitFor(() => expect(reads['doc-1']).toBe(before + 1));
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkin-submit')).toBeEnabled());
    expect(screen.getByTestId('pdm-doc-checkin-note')).toBe(note);
    expect(note).toHaveValue('원문 메모');
    expect(file.files).toHaveLength(1);
    expect(note).not.toHaveFocus();
  });
});
