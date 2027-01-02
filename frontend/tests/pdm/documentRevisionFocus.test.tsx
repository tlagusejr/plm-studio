import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** R15: a refused new revision in a browser that takes focus away from the Create button once it is disabled. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const OPEN = 'pdm-doc-new-revision-btn';
const MODAL = 'pdm-doc-revision-modal';
const NOTE = 'pdm-doc-revision-note';
const CREATE = 'pdm-doc-revision-confirm';
const MEMO = '충돌 뒤에도 남을 메모';
const STALE = '다른 사용자가 먼저 변경했습니다.';
const REFUSED = '지금은 만들 수 없습니다.';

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

/** Opens the New revision dialog of doc-1 with a note. Another user has changed the scope since unless told otherwise. */
async function open({ stale = true, start = 'doc-1' }: { stale?: boolean; start?: 'doc-1' | 'doc-2' } = {}) {
  const revision = makeRevision({ state: 'RELEASED' });
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: 'u-pm', revision, latestRevisionId: revision.revisionId,
    file: null, checkout: null,
  }));
  const state = {
    version: 8,
    /** Refuses the next write for a reason other than the version. */
    refuse: false,
    /** Statuses for the next document reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const revise = (doc: PdmDocument) => {
    state.version += 1;
    doc.revision = makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B.1', sequenceNo: 2 });
    doc.latestRevisionId = 'rev-b1';
  };
  const writes: Array<{ ifMatch: string | null; note: unknown }> = [];
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    const id = /doc-[12]/.exec(req.pathname)?.[0];
    const doc = docs.find((item) => item.id === id);
    if (req.method !== 'GET') {
      writes.push({ ifMatch: req.ifMatch, note: (req.body as { note?: unknown }).note });
      await state.writeGate;
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', STALE);
      if (state.refuse) return apiErrorResponse(409, 'INVALID_TRANSITION', REFUSED);
      revise(doc!);
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((item) => ({ ...item })) });
    if (doc && req.pathname.endsWith('/revisions')) return reply({ items: [{ revision: doc.revision, file: null }] });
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
  window.history.pushState(null, '', `/pdm/documents?scope=scope-1&doc=${start}`);
  render(<BrowserRouter><SessionProvider initialLogin="pm"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await screen.findByRole('heading', { name: `도면 ${start}` });
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  if (start !== 'doc-1') {
    await user.click(screen.getByTestId('pdm-doc-row-doc-1'));
    await screen.findByRole('heading', { name: '도면 doc-1' });
  }
  await user.click(await screen.findByTestId(OPEN));
  await user.type(screen.getByTestId(NOTE), MEMO);
  if (stale) state.version = 9;
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  /** Presses Enter on Create and holds the answer. The button has lost focus when this returns. */
  const create = async () => {
    const count = writes.length;
    const release = gate('writeGate');
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeEnabled());
    screen.getByTestId(CREATE).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(count + 1));
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeDisabled());
    await waitFor(() => expect(document.body).toHaveFocus());
    return release;
  };
  return { docs, state, writes, reads, user, gate, create, revise };
}

const SENT = { ifMatch: '"8"', note: MEMO };
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const modal = () => screen.getByTestId(MODAL);
const conflict = () => within(modal()).findByTestId('stale-version-banner');
/** The focusable box around the error inside the dialog. */
const boxOf = (alert: HTMLElement) => alert.parentElement!;

it.each(['en', 'ko'] as const)('moves focus to the conflict after the new read and creates only on a second press (%s)', async (locale) => {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  const { writes, reads, user, gate, create } = await open();
  const answer = await create();
  const read = gate('detailGate');
  const before = reads.length;
  await answer();
  const alert = await conflict();
  await quiet();
  expect(screen.getByTestId(CREATE)).toBeDisabled();
  await read();
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  expect(modal()).toContainElement(document.activeElement as HTMLElement);
  expect(modal()).toHaveAttribute('lang', locale);
  expect(alert).toHaveAttribute('role', 'alert');
  expect(alert).toHaveTextContent(STALE);
  expect(boxOf(alert)).toHaveAttribute('lang', 'ko');
  expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
  expect(reads.slice(before).sort()).toEqual(['/documents', '/documents/doc-1', '/documents/doc-1/revisions']);

  // A repeated Enter lands on text. The user has to go to Create.
  await user.keyboard('{Enter}{Enter}');
  await quiet();
  expect(writes).toEqual([SENT]);
  await user.tab();
  expect(screen.getByTestId(NOTE)).toHaveFocus();
  await user.tab();
  await user.tab();
  expect(screen.getByTestId(CREATE)).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
  await quiet();
  expect(writes).toEqual([SENT, { ifMatch: '"9"', note: MEMO }]);
});

it('moves focus to the conflict when another revision now blocks Create', async () => {
  const { docs, writes, create, revise } = await open();
  revise(docs[0]);
  const answer = await create();
  await answer();
  expect(await screen.findByTestId('pdm-doc-revision-blocked')).toBeInTheDocument();
  const alert = await conflict();
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  expect(screen.getByTestId(CREATE)).toBeDisabled();
  expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
  expect(writes).toEqual([SENT]);
});

it('moves focus to the conflict when the new read fails', async () => {
  const { state, writes, create } = await open();
  const answer = await create();
  state.detail = [503];
  await answer();
  const alert = await conflict();
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  expect(screen.getByTestId(CREATE)).toBeEnabled();
  expect(writes).toEqual([SENT]);
});

it('moves focus to the reason of a refusal that needs no new read', async () => {
  const { state, writes, reads, create } = await open({ stale: false });
  state.refuse = true;
  const answer = await create();
  const before = reads.length;
  await answer();
  const alert = await within(modal()).findByTestId('api-error-banner');
  expect(alert).toHaveTextContent(REFUSED);
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  await quiet();
  expect(reads).toHaveLength(before);
  expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
  expect(writes).toEqual([SENT]);
});

describe('focus that is not the lost one', () => {
  it.each(['the answer', 'the new read'] as const)('stays in the note when the user moved there while waiting for %s', async (when) => {
    const { writes, gate, create } = await open();
    const answer = await create();
    const read = gate('detailGate');
    if (when === 'the answer') screen.getByTestId(NOTE).focus();
    await answer();
    await conflict();
    if (when === 'the new read') screen.getByTestId(NOTE).focus();
    await read();
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeEnabled());
    await quiet();
    expect(screen.getByTestId(NOTE)).toHaveFocus();
    expect(writes).toEqual([SENT]);
  });

  it('stays outside when the dialog was closed before the answer', async () => {
    const { writes, user, create } = await open();
    const answer = await create();
    await user.click(within(modal()).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId(OPEN)).toHaveFocus();
    await answer();
    await quiet();
    expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
    expect(screen.getByTestId(OPEN)).toHaveFocus();
    expect(writes).toEqual([SENT]);
  });

  it('is left alone in a dialog opened again before the answer', async () => {
    const { writes, user, create } = await open();
    const answer = await create();
    await user.click(within(modal()).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByTestId(OPEN));
    act(() => (document.activeElement as HTMLElement).blur());
    await answer();
    await conflict();
    await quiet();
    expect(document.body).toHaveFocus();
    expect(writes).toEqual([SENT]);
  });

  it.each(['demo user', 'document'] as const)('is left alone after the %s changed before the answer', async (change) => {
    const { writes, user, create } = await open({ start: 'doc-2' });
    const answer = await create();
    if (change === 'demo user') {
      await user.selectOptions(screen.getByTestId('demo-user-select'), 'engineer');
    } else {
      act(() => window.history.back());
      await screen.findByRole('heading', { name: '도면 doc-2' });
    }
    await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
    await quiet();
    const active = document.activeElement;
    await answer();
    await quiet();
    expect(document.activeElement).toBe(active);
    expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([SENT]);
  });
});

it('closes everything when the new read is denied', async () => {
  const { state, writes, create } = await open();
  const answer = await create();
  state.detail = [403, 403, 403];
  await answer();
  await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
  expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
  expect(writes).toEqual([SENT]);
});

it('creates once and closes the dialog when nothing changed in between', async () => {
  const { writes, create } = await open({ stale: false });
  const answer = await create();
  await answer();
  await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
  await quiet();
  expect(writes).toEqual([SENT]);
});
