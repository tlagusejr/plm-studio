import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** X-F1: a check-in is refused while its Enter key is still held, and focus returns to the button under the key. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const SUBMIT = 'pdm-doc-checkin-submit';
const FILE = 'pdm-doc-checkin-file';
const NOTE = 'pdm-doc-checkin-note';
const UNAVAILABLE = '잠시 사용할 수 없습니다.';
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

/**
 * One auto-repeat of a held Enter. userEvent can only repeat within a single call, so this spells out what Chromium does:
 * keydown and, unless that was prevented, keypress go to whatever has focus now, and an unprevented keypress presses an
 * enabled button. Returns the element that received the key.
 */
const repeatEnter = async () => {
  const key = { key: 'Enter', code: 'Enter', keyCode: 13, repeat: true };
  const focused = () => document.activeElement ?? document.body;
  const target = focused();
  if (fireEvent.keyDown(target, key) && fireEvent.keyPress(focused(), { ...key, charCode: 13 })) {
    const pressed = focused();
    if (pressed instanceof HTMLButtonElement && !pressed.disabled) fireEvent.click(pressed);
  }
  await quiet();
  return target;
};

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

/** Opens doc-1, checked out by the user, with a chosen file and a note. */
async function open() {
  const revision = makeRevision();
  const checkout = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' ? checkout : null,
  }));
  const state = {
    version: 2,
    /** Refuses every write with 503 until it is set to false. */
    refuse: true,
    /** Statuses for the next document reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null,
  };
  const writes: Array<{ action: string; ifMatch: string | null; file: string; size: number; note: unknown }> = [];
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    const id = /doc-[12]/.exec(req.pathname)?.[0];
    const doc = docs.find((item) => item.id === id);
    if (req.method !== 'GET') {
      const form = req.rawBody as FormData;
      const file = form.get('file') as File;
      writes.push({ action: `${id} ${req.pathname.split('/').at(-1)}`, ifMatch: req.ifMatch, file: file.name, size: file.size, note: form.get('note') });
      await state.writeGate;
      if (state.refuse) return apiErrorResponse(503, 'UNAVAILABLE', UNAVAILABLE);
      state.version += 1;
      doc!.checkout = null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((item) => ({ ...item })) });
    if (doc && req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    if (doc && req.pathname.endsWith(`/documents/${id}`)) {
      const failure = state.detail.shift();
      return failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...doc } });
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', '/pdm/documents?scope=scope-1&doc=doc-1');
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await screen.findByTestId(SUBMIT);
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  await user.upload(screen.getByTestId(FILE), new File(['hello'], '도면.txt', { type: 'text/plain' }));
  await user.type(screen.getByTestId(NOTE), MEMO);
  /**
   * Presses Enter on Check-in, keeps it down and holds the answer. Returns the function that lets the answer arrive.
   * By then the button has lost focus.
   */
  const hold = async () => {
    const count = writes.length;
    let release!: () => void;
    state.writeGate = new Promise<void>((resolve) => { release = resolve; });
    await waitFor(() => expect(submit()).toBeEnabled());
    submit().focus();
    await user.keyboard('{Enter>}');
    await waitFor(() => expect(writes).toHaveLength(count + 1));
    await waitFor(() => expect(submit()).toBeDisabled());
    await waitFor(() => expect(document.body).toHaveFocus());
    return () => act(async () => { state.writeGate = null; release(); });
  };
  const letGo = () => user.keyboard('{/Enter}');
  return { state, writes, reads, user, hold, letGo };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const submit = () => screen.getByTestId(SUBMIT);
const status = () => screen.getByTestId('pdm-doc-checkout-status');
const refused = () =>
  waitFor(() => expect(within(screen.getByTestId('pdm-doc-detail')).getByTestId('api-error-banner')).toHaveTextContent(UNAVAILABLE));
const SENT = { action: 'doc-1 checkin', ifMatch: '"2"', file: '도면.txt', size: 5, note: MEMO };

it.each([['en', 'Not checked out'], ['ko', '현재 체크아웃 없음']])(
  'sends one check-in for one held Enter and another for a fresh Enter (%s)',
  async (locale, none) => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    const { state, writes, reads, user, hold, letGo } = await open();
    const answer = await hold();
    expect(await repeatEnter()).toBe(document.body);
    const before = reads.length;
    await answer();
    await refused();
    await waitFor(() => expect(submit()).toHaveFocus());
    expect(submit()).toBeEnabled();

    for (let count = 0; count < 3; count += 1) {
      expect(await repeatEnter()).toBe(submit());
      expect(writes).toEqual([SENT]);
    }
    await letGo();
    await quiet();
    expect(writes).toEqual([SENT]);
    expect(reads).toHaveLength(before);
    await refused();
    expect(submit()).toBeEnabled();
    expect(submit()).toHaveFocus();
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    expect(screen.getByTestId<HTMLInputElement>(FILE).files).toHaveLength(1);

    state.refuse = false;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent(none));
    await waitFor(() => expect(status()).toHaveFocus());
    await quiet();
    expect(writes).toEqual([SENT, SENT]);
  },
);

it('sends once for each new press when every one is refused while held', async () => {
  const { state, writes, hold, letGo } = await open();
  for (let press = 1; press <= 3; press += 1) {
    const answer = await hold();
    if (press === 3) state.refuse = false;
    await answer();
    if (press < 3) await waitFor(() => expect(submit()).toHaveFocus());
    else await waitFor(() => expect(status()).toHaveFocus());
    await repeatEnter();
    await repeatEnter();
    expect(writes).toHaveLength(press);
    await letGo();
  }
  expect(writes).toEqual([SENT, SENT, SENT]);
});

describe('a deliberate second try after the key was released', () => {
  it.each([['Enter', '{Enter}'], ['Space', ' '], ['a held Space', '[Space>4/]'], ['the mouse', null]])('is sent once with %s', async (_how, keys) => {
    const { state, writes, user, hold, letGo } = await open();
    const answer = await hold();
    await answer();
    await waitFor(() => expect(submit()).toHaveFocus());
    await letGo();
    expect(writes).toEqual([SENT]);
    state.refuse = false;
    if (keys === null) await user.click(submit());
    else await user.keyboard(keys);
    await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
    await quiet();
    expect(writes).toEqual([SENT, SENT]);
  });

  it('is sent once when the key was released before the refusal arrived', async () => {
    const { state, writes, user, hold, letGo } = await open();
    const answer = await hold();
    await letGo();
    await answer();
    await waitFor(() => expect(submit()).toHaveFocus());
    state.refuse = false;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
    expect(writes).toEqual([SENT, SENT]);
  });
});

describe('a held Enter when focus does not return to the button', () => {
  it('leaves the user in the note they moved to, and the next press still works', async () => {
    const { state, writes, user, hold, letGo } = await open();
    const answer = await hold();
    await user.click(screen.getByTestId(NOTE));
    await answer();
    await refused();
    expect(await repeatEnter()).toBe(screen.getByTestId(NOTE));
    expect(screen.getByTestId(NOTE)).toHaveFocus();
    expect(writes).toEqual([SENT]);
    await letGo();
    state.refuse = false;
    submit().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
    expect(writes).toEqual([SENT, SENT]);
  });

  it('presses nothing after a saved check-in moved focus to the status', async () => {
    const { state, writes, hold, letGo } = await open();
    state.refuse = false;
    const answer = await hold();
    await answer();
    await waitFor(() => expect(status()).toHaveFocus());
    expect(await repeatEnter()).toBe(status());
    await letGo();
    await quiet();
    expect(status()).toHaveTextContent('Not checked out');
    expect(status()).toHaveFocus();
    expect(writes).toEqual([SENT]);
  });

  it('does not press Retry when the saved check-in cannot be read', async () => {
    const { state, writes, reads, user, hold, letGo } = await open();
    state.refuse = false;
    const answer = await hold();
    state.detail = [503];
    await answer();
    const notice = await screen.findByTestId('pdm-doc-checkout-unconfirmed');
    await waitFor(() => expect(notice).toHaveFocus());
    const count = () => reads.filter((read) => read === '/documents/doc-1').length;
    const before = count();
    expect(await repeatEnter()).toBe(notice);
    await letGo();
    expect(count()).toBe(before);
    screen.getByTestId('pdm-doc-checkout-retry').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveFocus());
    expect(count()).toBe(before + 1);
    expect(writes).toEqual([SENT]);
  });

  it('sends nothing more after the read of the saved check-in was denied', async () => {
    const { state, writes, hold, letGo } = await open();
    state.refuse = false;
    const answer = await hold();
    state.detail = [403, 403, 403];
    await answer();
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    await repeatEnter();
    await letGo();
    expect(writes).toEqual([SENT]);
  });

  it('sends nothing more after another document was opened before the refusal', async () => {
    const { writes, user, hold, letGo } = await open();
    const answer = await hold();
    await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    const discard = screen.queryByTestId('unsaved-leave-btn');
    if (discard) await user.click(discard);
    await screen.findByRole('heading', { name: '도면 doc-2' });
    await answer();
    await quiet();
    await repeatEnter();
    await letGo();
    expect(screen.getByRole('heading', { name: '도면 doc-2' })).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE)).not.toBeInTheDocument();
    expect(writes).toEqual([SENT]);
  });
});

it('models a repeat that does press a button, shown on the history Refresh button', async () => {
  const { writes, reads } = await open();
  const count = () => reads.filter((read) => read === '/documents/doc-1/revisions').length;
  const before = count();
  const refresh = screen.getByTestId('pdm-doc-versions-refresh');
  refresh.focus();
  expect(await repeatEnter()).toBe(refresh);
  expect(await repeatEnter()).toBe(refresh);
  expect(count()).toBe(before + 2);
  expect(writes).toEqual([]);
});
