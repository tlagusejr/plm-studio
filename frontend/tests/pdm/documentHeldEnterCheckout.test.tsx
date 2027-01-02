import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** Checkout and its cancellation, refused while their Enter key is still held. documentHeldEnter covers Check-in. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const ACTIONS = ['checkout', 'cancel'] as const;
type Action = (typeof ACTIONS)[number];
const BUTTON = { checkout: 'pdm-doc-checkout-btn', cancel: 'pdm-doc-cancel-checkout-btn' };
const PATH = { checkout: 'checkout', cancel: 'cancel-checkout' };
const NONE = 'Not checked out';
const HELD = 'Checked out by: 김설계 (engineer)';
const OLD = { checkout: NONE, cancel: HELD };
const NEW = { checkout: HELD, cancel: NONE };
const UNAVAILABLE = '잠시 사용할 수 없습니다.';

/** Chromium moves focus to the body when the focused button becomes disabled. See documentSubmitFocus. */
const nativeFocusLoss = new MutationObserver(() => {
  const active = document.activeElement;
  if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
  active.disabled = false;
  active.blur();
  active.disabled = true;
});

/** One auto-repeat of a held Enter, as Chromium does it. Returns the element that received the key. See documentHeldEnter. */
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

async function open(action: Action) {
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const doc: PdmDocument = {
    id: 'doc-1', number: 'DOC-1', title: '도면', ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: action === 'cancel' ? held : null,
  };
  const state = {
    version: 2,
    /** Refuses every write of the current version with 503 until it is set to false. */
    refuse: true,
    /** Statuses for the next document reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null,
  };
  const writes: string[] = [];
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      writes.push(`${req.pathname.split('/').at(-1)} ${req.ifMatch}`);
      await state.writeGate;
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.refuse) return apiErrorResponse(503, 'UNAVAILABLE', UNAVAILABLE);
      state.version += 1;
      doc.checkout = req.pathname.endsWith('/checkout') ? held : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/documents`) return reply({ items: [{ ...doc }] });
    if (req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    if (req.pathname === `${BASE}/documents/doc-1`) {
      const failure = state.detail.shift();
      return failure ? apiErrorResponse(failure, 'UNAVAILABLE', '상세를 읽지 못했습니다.') : reply({ item: { ...doc } });
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', '/pdm/documents?scope=scope-1&doc=doc-1');
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await screen.findByTestId(BUTTON[action]);
  await screen.findByTestId('pdm-doc-versions-list');
  const button = () => screen.getByTestId(BUTTON[action]);
  /** Presses Enter, keeps it down and holds the answer. The button has lost focus when this returns. */
  const hold = async () => {
    const count = writes.length;
    let release!: () => void;
    state.writeGate = new Promise<void>((resolve) => { release = resolve; });
    await waitFor(() => expect(button()).toBeEnabled());
    button().focus();
    await user.keyboard('{Enter>}');
    await waitFor(() => expect(writes).toHaveLength(count + 1));
    await waitFor(() => expect(button()).toBeDisabled());
    await waitFor(() => expect(document.body).toHaveFocus());
    return () => act(async () => { state.writeGate = null; release(); });
  };
  const letGo = () => user.keyboard('{/Enter}');
  const count = () => reads.filter((read) => read === '/documents/doc-1').length;
  return { state, writes, user, button, hold, letGo, count };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const status = () => screen.getByTestId('pdm-doc-checkout-status');

describe.each(ACTIONS)('a held Enter on %s', (action) => {
  const sent = (version: number) => `${PATH[action]} "${version}"`;

  it('is sent once when refused, and again only by a fresh Enter', async () => {
    const { state, writes, user, button, hold, letGo, count } = await open(action);
    const answer = await hold();
    expect(await repeatEnter()).toBe(document.body);
    const before = count();
    await answer();
    await waitFor(() => expect(button()).toHaveFocus());
    expect(button()).toBeEnabled();
    for (let round = 0; round < 3; round += 1) {
      expect(await repeatEnter()).toBe(button());
      expect(writes).toEqual([sent(2)]);
    }
    await letGo();
    await quiet();
    expect(writes).toEqual([sent(2)]);
    expect(count()).toBe(before + 1);
    expect(within(screen.getByTestId('pdm-doc-detail')).getByTestId('api-error-banner')).toHaveTextContent(UNAVAILABLE);
    expect(status()).toHaveTextContent(OLD[action]);
    expect(button()).toHaveFocus();

    state.refuse = false;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    await waitFor(() => expect(status()).toHaveFocus());
    await quiet();
    expect(writes).toEqual([sent(2), sent(2)]);
  });

  it('does not save over a version conflict that the user has not seen', async () => {
    const { state, writes, user, button, hold, letGo } = await open(action);
    state.refuse = false;
    state.version = 3;
    const answer = await hold();
    await answer();
    await waitFor(() => expect(button()).toHaveFocus());
    expect(await repeatEnter()).toBe(button());
    expect(writes).toEqual([sent(2)]);
    expect(screen.getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(status()).toHaveTextContent(OLD[action]);
    await letGo();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    expect(writes).toEqual([sent(2), sent(3)]);
  });

  it.each([['Space', ' '], ['the mouse', null]])('leaves a deliberate second try with %s alone', async (_how, keys) => {
    const { state, writes, user, button, hold, letGo } = await open(action);
    const answer = await hold();
    await answer();
    await waitFor(() => expect(button()).toHaveFocus());
    await letGo();
    state.refuse = false;
    if (keys === null) await user.click(button());
    else await user.keyboard(keys);
    await waitFor(() => expect(status()).toHaveTextContent(NEW[action]));
    await quiet();
    expect(writes).toEqual([sent(2), sent(2)]);
  });

  it('presses nothing after it was saved', async () => {
    const { state, writes, hold, letGo } = await open(action);
    state.refuse = false;
    const answer = await hold();
    await answer();
    await waitFor(() => expect(status()).toHaveFocus());
    expect(await repeatEnter()).toBe(status());
    await letGo();
    await quiet();
    expect(status()).toHaveTextContent(NEW[action]);
    expect(writes).toEqual([sent(2)]);
  });

  it('does not press Retry when it was saved but cannot be read, and Tab and Enter then read once', async () => {
    const { state, writes, user, hold, letGo, count } = await open(action);
    state.refuse = false;
    const answer = await hold();
    state.detail = [503];
    await answer();
    const notice = await screen.findByTestId('pdm-doc-checkout-unconfirmed');
    await waitFor(() => expect(notice).toHaveFocus());
    const before = count();
    expect(await repeatEnter()).toBe(notice);
    await letGo();
    expect(count()).toBe(before);
    await user.tab();
    expect(screen.getByTestId('pdm-doc-checkout-retry')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveFocus());
    expect(status()).toHaveTextContent(NEW[action]);
    expect(count()).toBe(before + 1);
    expect(writes).toEqual([sent(2)]);
  });

  it('leaves focus in the search field that the user moved to', async () => {
    const { writes, user, hold, button, letGo } = await open(action);
    const answer = await hold();
    const search = screen.getByTestId('pdm-doc-search-input');
    await user.click(search);
    await answer();
    await waitFor(() => expect(button()).toBeEnabled());
    await quiet();
    expect(await repeatEnter()).toBe(search);
    await letGo();
    expect(search).toHaveFocus();
    expect(writes).toEqual([sent(2)]);
  });
});
