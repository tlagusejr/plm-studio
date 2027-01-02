import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { Part, PdmRevisionView } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope } from './testUtils';

/**
 * A new revision or iteration that fails for a reason other than the version, in a browser that takes focus away from the
 * Create button once it is disabled. The 503 is modelled: the request fails before anything is stored.
 */

const BASE = '/api/v1/pdm/scopes/scope-1';
const MODAL = 'pdm-part-revision-modal';
const NOTE = 'pdm-part-revision-note';
const CREATE = 'pdm-part-revision-confirm';
const MEMO = '충돌 뒤에도 남을 메모';
const STALE = '다른 사용자가 먼저 변경했습니다.';
const DOWN = '잠시 뒤 다시 시도하세요.';
const DENIED = '이 품목을 개정할 권한이 없습니다.';

const REVISION = {
  change: 'NEW_REVISION',
  openButton: 'pdm-part-new-revision-btn',
  current: makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', state: 'RELEASED' }),
  next: makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B', sequenceNo: 2 }),
};
const ITERATION = {
  change: 'NEW_ITERATION',
  openButton: 'pdm-part-new-iteration-btn',
  current: makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A' }),
  next: makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 }),
};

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
  window.localStorage.setItem(LOCALE_STORAGE_KEY, 'ko');
  nativeFocusLoss.observe(document.body, { attributes: true, attributeFilter: ['disabled'], subtree: true });
});
afterEach(() => {
  nativeFocusLoss.disconnect();
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('lang');
});

/** The whole application with a server that answers the next write with [fail], if set. The dialog is open with a note. */
async function open({ kind = REVISION, start = 'part-1', fail = 503 as 403 | 503 | null } = {}) {
  const parts: Part[] = ['part-1', 'part-2'].map((id) =>
    makePart({ id, number: id.toUpperCase(), name: `품목 ${id}`, revision: kind.current }),
  );
  const history: PdmRevisionView[] = [kind.current];
  const state = {
    version: 6,
    fail,
    writeGate: null as Promise<void> | null,
  };
  const revise = (part: Part) => {
    state.version += 1;
    part.revision = kind.next;
    part.latestRevisionId = kind.next.revisionId;
    history.unshift(kind.next);
  };
  const writes: Array<{ ifMatch: string | null; body: unknown }> = [];
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    const id = /part-[12]/.exec(req.pathname)?.[0];
    const part = parts.find((item) => item.id === id);
    if (req.method !== 'GET') {
      writes.push({ ifMatch: req.ifMatch, body: req.body });
      const status = state.fail;
      state.fail = null;
      await state.writeGate;
      if (status === 503) return apiErrorResponse(503, 'UNAVAILABLE', DOWN);
      if (status === 403) return apiErrorResponse(403, 'FORBIDDEN', DENIED);
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', STALE);
      revise(part!);
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...part } });
    }
    if (req.pathname.startsWith(`${BASE}/parts`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/parts`) return reply({ items: parts.map((item) => ({ ...item })) });
    if (part && req.pathname.endsWith('/revisions')) return reply({ items: [...history] });
    if (part && req.pathname.endsWith(`/parts/${id}`)) return reply({ item: { ...part } });
    return reply({ items: [] });
  });
  window.history.pushState(null, '', `/pdm/parts?scope=scope-1&part=${start}`);
  render(<BrowserRouter><SessionProvider initialLogin="pm"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  await screen.findByRole('heading', { name: `품목 ${start}` });
  await screen.findByTestId('pdm-part-revisions-list');
  await screen.findByTestId('pdm-part-row-part-2');
  if (start !== 'part-1') {
    await user.click(screen.getByTestId('pdm-part-row-part-1'));
    await screen.findByRole('heading', { name: '품목 part-1' });
  }
  await user.click(await screen.findByTestId(kind.openButton));
  await user.type(screen.getByTestId(NOTE), MEMO);
  /** Tabs to Create, presses Enter and holds the answer. The button has lost focus when this returns. */
  const create = async () => {
    const count = writes.length;
    let open!: () => void;
    state.writeGate = new Promise<void>((resolve) => { open = resolve; });
    const release = () => act(async () => { state.writeGate = null; open(); });
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeEnabled());
    screen.getByTestId(NOTE).focus();
    await user.tab();
    await user.tab();
    expect(screen.getByTestId(CREATE)).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(count + 1));
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeDisabled());
    await waitFor(() => expect(document.body).toHaveFocus());
    return release;
  };
  const sent = (version: number) => ({ ifMatch: `"${version}"`, body: { change: kind.change, note: MEMO } });
  return { state, writes, reads, user, create, sent, openButton: kind.openButton };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const modal = () => screen.getByTestId(MODAL);
const failure = () => within(modal()).findByTestId('api-error-banner');
const cancel = () => within(modal()).getByRole('button', { name: '취소' });
/** The focusable box around the error inside the dialog. */
const boxOf = (alert: HTMLElement) => alert.parentElement!;

it.each([REVISION, ITERATION])('moves focus to the reason of a failed $change and creates only on a second press', async (kind) => {
  const { writes, reads, user, create, sent } = await open({ kind });
  const answer = await create();
  const before = reads.length;
  await answer();
  const alert = await failure();
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  await quiet();
  expect(boxOf(alert)).toHaveFocus();
  expect(modal()).toContainElement(document.activeElement as HTMLElement);
  expect(alert).toHaveAttribute('role', 'alert');
  expect(alert).toHaveTextContent(DOWN);
  expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  expect(screen.queryByTestId('pdm-part-revision-blocked')).not.toBeInTheDocument();
  expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
  expect(screen.getByTestId(CREATE)).toBeEnabled();
  expect(reads).toHaveLength(before);

  // A repeated Enter lands on text. The user has to go to Create.
  await user.keyboard('{Enter}{Enter}');
  await quiet();
  expect(writes).toEqual([sent(6)]);
  await user.tab();
  expect(screen.getByTestId(NOTE)).toHaveFocus();
  await user.tab();
  await user.tab();
  expect(screen.getByTestId(CREATE)).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
  await quiet();
  expect(writes).toEqual([sent(6), sent(6)]);
});

describe('controls', () => {
  it('leaves focus in the note when the user moved there while waiting', async () => {
    const { writes, reads, create, sent } = await open();
    const answer = await create();
    const before = reads.length;
    screen.getByTestId(NOTE).focus();
    await answer();
    expect(await failure()).toHaveTextContent(DOWN);
    await quiet();
    expect(screen.getByTestId(NOTE)).toHaveFocus();
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    expect(reads).toHaveLength(before);
    expect(writes).toEqual([sent(6)]);
  });

  it('leaves focus outside when the dialog was closed before the answer', async () => {
    const { writes, user, create, sent, openButton } = await open();
    const answer = await create();
    await user.click(cancel());
    await quiet();
    const active = document.activeElement;
    await answer();
    await waitFor(() => expect(screen.getByTestId(openButton)).toBeEnabled());
    await quiet();
    expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
    expect(document.activeElement).toBe(active);
    expect(writes).toEqual([sent(6)]);
  });

  it.each(['demo user', 'part'] as const)('leaves focus alone after the %s changed before the answer', async (change) => {
    const { writes, user, create, sent } = await open({ start: 'part-2' });
    const answer = await create();
    if (change === 'demo user') {
      await user.selectOptions(screen.getByTestId('demo-user-select'), 'engineer');
    } else {
      act(() => window.history.back());
      await screen.findByRole('heading', { name: '품목 part-2' });
    }
    await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
    await quiet();
    const active = document.activeElement;
    await answer();
    await quiet();
    expect(document.activeElement).toBe(active);
    expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
    expect(screen.queryByText(DOWN)).not.toBeInTheDocument();
    expect(writes).toEqual([sent(6)]);
  });

  it('shows a refused permission as it is and sends nothing again', async () => {
    const { writes, reads, user, create, sent } = await open({ fail: 403 });
    const answer = await create();
    const before = reads.length;
    await answer();
    expect(await failure()).toHaveTextContent(DENIED);
    await user.keyboard('{Enter}{Enter}');
    await quiet();
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(reads).toHaveLength(before);
    expect(writes).toEqual([sent(6)]);
  });

  it('still reads again and names the conflict when the next press is stale', async () => {
    const { state, writes, reads, create, sent } = await open();
    await (await create())();
    await failure();
    state.version = 7;
    const answer = await create();
    const before = reads.length;
    await answer();
    const alert = await within(modal()).findByTestId('stale-version-banner');
    expect(alert).toHaveTextContent(STALE);
    await waitFor(() => expect(boxOf(alert)).toHaveFocus());
    await waitFor(() => expect(reads.slice(before)).toEqual(['/parts/part-1', '/parts/part-1/revisions', '/parts']));
    expect(screen.queryByText(DOWN)).not.toBeInTheDocument();
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    expect(writes).toEqual([sent(6), sent(6)]);
  });

  it('creates once and closes the dialog when nothing fails', async () => {
    const { writes, create, sent } = await open({ fail: null });
    await (await create())();
    await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
    await quiet();
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([sent(6)]);
  });
});
