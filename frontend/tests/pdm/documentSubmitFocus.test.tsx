import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** Keyboard check-in in a browser that takes focus away from the submit button once it is disabled. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const SUBMIT = 'pdm-doc-checkin-submit';
const NOTE = 'pdm-doc-checkin-note';
const SEARCH = 'pdm-doc-search-input';
const RETRY = 'pdm-doc-checkout-retry';
const TOO_LARGE = '파일이 너무 큽니다.';
const MEMO = '내 메모';

/**
 * Chromium moves focus to the body when the focused button becomes disabled. jsdom keeps it there and also ignores
 * blur() on a disabled button, so this enables the button for the blur() call only. Nothing else moves focus here.
 */
const nativeFocusLoss = new MutationObserver(() => {
  const active = document.activeElement;
  if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
  active.disabled = false;
  active.blur();
  active.disabled = true;
});

beforeEach(() => {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
  nativeFocusLoss.observe(document.body, { attributes: true, attributeFilter: ['disabled'], subtree: true });
});
afterEach(() => {
  nativeFocusLoss.disconnect();
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('lang');
});

async function open() {
  const revision = makeRevision();
  const checkout = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' ? checkout : null,
  }));
  const state = {
    version: 5,
    /** Refuses the next write as too large. */
    refuse: false,
    /** Statuses for the next document reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: string[] = [];
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    const id = /doc-[12]/.exec(req.pathname)?.[0];
    const doc = docs.find((item) => item.id === id);
    if (req.method !== 'GET') {
      writes.push(`${req.pathname.split('/').at(-1)} ${req.ifMatch}`);
      await state.writeGate;
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.refuse) {
        state.refuse = false;
        return apiErrorResponse(413, 'FILE_TOO_LARGE', TOO_LARGE);
      }
      state.version += 1;
      doc!.checkout = null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((item) => ({ ...item })) });
    if (doc && req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    if (doc && req.pathname.endsWith(`/documents/${id}`)) {
      const failure = state.detail.shift();
      const answer = failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...doc } });
      await state.detailGate;
      return answer;
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', '/pdm/documents?scope=scope-1&doc=doc-1');
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await screen.findByTestId(SUBMIT);
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const enter = async (testId: string, key = '{Enter}') => {
    await waitFor(() => expect(screen.getByTestId(testId)).toBeEnabled());
    screen.getByTestId(testId).focus();
    await user.keyboard(key);
  };
  const fill = async () => {
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), new File(['hello'], '도면.txt', { type: 'text/plain' }));
    await user.type(screen.getByTestId(NOTE), MEMO);
  };
  /** Sends the check-in with the keyboard and holds its answer. The button has lost focus when this returns. */
  const submit = async (key?: string) => {
    const count = writes.length;
    const release = gate('writeGate');
    await enter(SUBMIT, key);
    await waitFor(() => expect(writes).toHaveLength(count + 1));
    await waitFor(() => expect(screen.getByTestId(SUBMIT)).toBeDisabled());
    await waitFor(() => expect(document.body).toHaveFocus());
    return release;
  };
  return { state, writes, reads, user, gate, enter, fill, submit };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const status = () => screen.getByTestId('pdm-doc-checkout-status');
const saved = () => waitFor(() => expect(status()).toHaveTextContent('Not checked out'));

it('moves focus to the document status after a check-in that follows a stale cancellation', async () => {
  const { state, writes, reads, user, enter, fill, submit } = await open();
  state.version = 6;
  await enter(CANCEL);
  expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId(CANCEL)).toHaveFocus());
  await fill();
  const release = await submit();
  const before = reads.length;
  await release();
  await saved();
  await waitFor(() => expect(status()).toHaveFocus());
  expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  await user.keyboard('{Enter}');
  await quiet();
  expect(status()).toHaveFocus();
  expect(writes).toEqual(['cancel-checkout "5"', 'checkin "6"']);
  expect(reads.slice(before).sort()).toEqual(['/documents', '/documents/doc-1', '/documents/doc-1/revisions']);
});

it('moves focus to the document status after a check-in sent with the Space key', async () => {
  const { writes, fill, submit } = await open();
  await fill();
  const release = await submit(' ');
  await release();
  await saved();
  await waitFor(() => expect(status()).toHaveFocus());
  expect(writes).toEqual(['checkin "5"']);
});

describe('focus that the user moved', () => {
  it.each(['the answer', 'the confirming read'] as const)('stays in the search field while waiting for %s', async (when) => {
    const { writes, gate, fill, submit } = await open();
    await fill();
    const release = await submit();
    const search = screen.getByTestId(SEARCH);
    if (when === 'the answer') {
      search.focus();
      await release();
    } else {
      const read = gate('detailGate');
      await release();
      search.focus();
      await read();
    }
    await saved();
    await quiet();
    expect(search).toHaveFocus();
    expect(writes).toEqual(['checkin "5"']);
  });

  it('goes to the status when it was in the note that the saved check-in removes', async () => {
    const { fill, submit } = await open();
    await fill();
    const release = await submit();
    screen.getByTestId(NOTE).focus();
    await release();
    await saved();
    await waitFor(() => expect(status()).toHaveFocus());
  });

  it('stays where it is when another document was opened before the answer', async () => {
    const { writes, user, fill, submit } = await open();
    await fill();
    const release = await submit();
    await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    const discard = screen.queryByTestId('unsaved-leave-btn');
    if (discard) await user.click(discard);
    await screen.findByRole('heading', { name: '도면 doc-2' });
    await quiet();
    const active = document.activeElement;
    await release();
    await quiet();
    expect(document.activeElement).toBe(active);
    expect(status()).not.toHaveFocus();
    expect(writes).toEqual(['checkin "5"']);
  });
});

it('moves focus to the warning when the saved check-in cannot be read, and to the status after Retry', async () => {
  const { state, writes, enter, fill, submit } = await open();
  await fill();
  const release = await submit();
  state.detail = [503];
  await release();
  await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-unconfirmed')).toHaveFocus());
  await enter(RETRY);
  await saved();
  await waitFor(() => expect(status()).toHaveFocus());
  expect(writes).toEqual(['checkin "5"']);
});

it('shows nothing of the document when the read after the check-in is denied', async () => {
  const { state, writes, fill, submit } = await open();
  await fill();
  const release = await submit();
  state.detail = [403, 403, 403];
  await release();
  await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
  expect(writes).toEqual(['checkin "5"']);
});

describe('a refused check-in', () => {
  const refused = async (moveTo?: string) => {
    const app = await open();
    await app.fill();
    app.state.refuse = true;
    const release = await app.submit();
    const before = app.reads.length;
    if (moveTo) screen.getByTestId(moveTo).focus();
    await release();
    await waitFor(() => expect(within(screen.getByTestId('pdm-doc-detail')).getByTestId('api-error-banner')).toHaveTextContent(TOO_LARGE));
    await quiet();
    expect(app.reads).toHaveLength(before);
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    expect(app.writes).toEqual(['checkin "5"']);
    return app;
  };

  it('returns focus to its button and is sent again only when the user presses it again', async () => {
    const { writes, submit } = await refused();
    expect(screen.getByTestId(SUBMIT)).toHaveFocus();
    const release = await submit();
    await release();
    await saved();
    await waitFor(() => expect(status()).toHaveFocus());
    expect(writes).toEqual(['checkin "5"', 'checkin "5"']);
  });

  it('leaves focus in the note that the user moved to', async () => {
    await refused(NOTE);
    expect(screen.getByTestId(NOTE)).toHaveFocus();
  });
});

it('keeps focus on the button and sends nothing when no file was chosen', async () => {
  const { writes, enter } = await open();
  await enter(SUBMIT);
  expect(await screen.findByTestId('pdm-doc-validation-error')).toBeInTheDocument();
  await quiet();
  expect(screen.getByTestId(SUBMIT)).toHaveFocus();
  expect(writes).toEqual([]);
});

it('still moves focus to the status after a keyboard cancellation', async () => {
  const { writes, enter } = await open();
  await enter(CANCEL);
  await saved();
  await waitFor(() => expect(status()).toHaveFocus());
  expect(writes).toEqual(['cancel-checkout "5"']);
});

describe('K02: the read that confirms a saved check-in fails once', () => {
  it('moves focus to the alert and sends one read for a deliberate Retry, without a second check-in', async () => {
    const { state, writes, reads, user, gate, enter, fill, submit } = await open();
    const count = () => reads.filter((read) => read === '/documents/doc-1').length;
    await fill();
    const release = await submit();
    const before = count();
    state.detail = [503];
    await release();
    const alert = await screen.findByTestId('pdm-doc-checkout-unconfirmed');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('The file was checked in, but the latest status could not be loaded.');
    expect(within(alert).getByRole('button', { name: 'Reload the latest status' })).toBe(screen.getByTestId(RETRY));
    // Enter on the alert itself is not a Retry.
    await user.keyboard('{Enter}');
    await quiet();
    expect(count()).toBe(before + 1);
    const read = gate('detailGate');
    await enter(RETRY, '{Enter}{Enter}');
    expect(count()).toBe(before + 2);
    await read();
    await saved();
    await waitFor(() => expect(status()).toHaveFocus());
    await quiet();
    expect(count()).toBe(before + 2);
    expect(writes).toEqual(['checkin "5"']);
  });

  it('shows the alert but leaves focus in the search field that the user moved to', async () => {
    const { state, writes, fill, submit } = await open();
    await fill();
    const release = await submit();
    const search = screen.getByTestId(SEARCH);
    search.focus();
    state.detail = [503];
    await release();
    expect(await screen.findByTestId('pdm-doc-checkout-unconfirmed')).toHaveAttribute('role', 'alert');
    await quiet();
    expect(search).toHaveFocus();
    expect(writes).toEqual(['checkin "5"']);
  });
});
