import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { Part, PdmRevisionView } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope } from './testUtils';

/** X09: a stale new revision or iteration in a browser that takes focus away from the Create button once it is disabled. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const MODAL = 'pdm-part-revision-modal';
const NOTE = 'pdm-part-revision-note';
const CREATE = 'pdm-part-revision-confirm';
const MEMO = '충돌 뒤에도 남을 메모';
const STALE = '다른 사용자가 먼저 변경했습니다.';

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

/** The whole application with a server that refuses any If-Match other than its own version. The dialog is open with a note. */
async function open({ kind = REVISION, start = 'part-1', stale = true } = {}) {
  const parts: Part[] = ['part-1', 'part-2'].map((id) =>
    makePart({ id, number: id.toUpperCase(), name: `품목 ${id}`, revision: kind.current }),
  );
  const history: PdmRevisionView[] = [kind.current];
  const state = {
    version: 6,
    /** Statuses for the next part reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null,
    detailGate: null as Promise<void> | null,
  };
  /** Another person, or this dialog, creates the next revision. */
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
      await state.writeGate;
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', STALE);
      revise(part!);
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...part } });
    }
    if (req.pathname.startsWith(`${BASE}/parts`)) reads.push(req.pathname.slice(BASE.length));
    if (req.pathname === `${BASE}/parts`) return reply({ items: parts.map((item) => ({ ...item })) });
    if (part && req.pathname.endsWith('/revisions')) return reply({ items: [...history] });
    if (part && req.pathname.endsWith(`/parts/${id}`)) {
      const failure = state.detail.shift();
      const answer = failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...part } });
      await state.detailGate;
      return answer;
    }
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
  if (stale) state.version = 7;
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  /** Tabs to Create, presses Enter and holds the answer. The button has lost focus when this returns. */
  const create = async () => {
    const count = writes.length;
    const release = gate('writeGate');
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
  return { parts, state, writes, reads, user, gate, create, revise, sent, openButton: kind.openButton };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const modal = () => screen.getByTestId(MODAL);
const conflict = () => within(modal()).findByTestId('stale-version-banner');
const cancel = () => within(modal()).getByRole('button', { name: '취소' });
/** The focusable box around the error inside the dialog. */
const boxOf = (alert: HTMLElement) => alert.parentElement!;

describe.each([REVISION, ITERATION])('a stale $change', (kind) => {
  it('moves focus to the conflict after the new read and creates only on a second press', async () => {
    const { writes, reads, user, gate, create, sent } = await open({ kind });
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
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent(STALE);
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    await waitFor(() => expect(reads.slice(before)).toEqual(['/parts/part-1', '/parts/part-1/revisions', '/parts']));
    await quiet();
    expect(boxOf(alert)).toHaveFocus();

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
    expect(writes).toEqual([sent(6), sent(7)]);
  });

  it('moves focus to the conflict when another revision now blocks Create', async () => {
    const { parts, writes, create, revise, sent } = await open({ kind });
    revise(parts[0]);
    const answer = await create();
    await answer();
    expect(await screen.findByTestId('pdm-part-revision-blocked')).toBeInTheDocument();
    const alert = await conflict();
    await waitFor(() => expect(boxOf(alert)).toHaveFocus());
    expect(screen.getByTestId(CREATE)).toBeDisabled();
    expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
    expect(writes).toEqual([sent(6)]);
  });
});

it('moves focus to the conflict when the new read fails', async () => {
  const { state, writes, create, sent } = await open();
  const answer = await create();
  state.detail = [503];
  await answer();
  const alert = await conflict();
  await waitFor(() => expect(boxOf(alert)).toHaveFocus());
  expect(screen.getByTestId(CREATE)).toBeEnabled();
  expect(screen.getByTestId(NOTE)).toHaveValue(MEMO);
  expect(writes).toEqual([sent(6)]);
});

describe('focus that is not the lost one', () => {
  it.each(['the answer', 'the new read'] as const)('stays in the note when the user moved there while waiting for %s', async (when) => {
    const { writes, gate, create, sent } = await open();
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
    expect(writes).toEqual([sent(6)]);
  });

  it.each(['the answer', 'the new read'] as const)('stays outside when the dialog was closed before %s', async (when) => {
    const { writes, user, gate, create, sent, openButton } = await open();
    const answer = await create();
    const read = gate('detailGate');
    if (when === 'the new read') {
      await answer();
      await conflict();
    }
    await user.click(cancel());
    await quiet();
    const active = document.activeElement;
    if (when === 'the answer') await answer();
    await read();
    await waitFor(() => expect(screen.getByTestId(openButton)).toBeEnabled());
    await quiet();
    expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
    expect(document.activeElement).toBe(active);
    expect(writes).toEqual([sent(6)]);
  });

  it('is left alone in a dialog opened again before the new read', async () => {
    const { writes, user, gate, create, sent, openButton } = await open();
    const answer = await create();
    const read = gate('detailGate');
    await answer();
    await conflict();
    await user.click(cancel());
    await user.click(screen.getByTestId(openButton));
    act(() => (document.activeElement as HTMLElement).blur());
    await read();
    await waitFor(() => expect(screen.getByTestId(CREATE)).toBeEnabled());
    await quiet();
    expect(document.body).toHaveFocus();
    expect(within(modal()).queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId(NOTE)).toHaveValue('');
    expect(writes).toEqual([sent(6)]);
  });

  it.each(['demo user', 'part'] as const)('is left alone after the %s changed before the answer', async (change) => {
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
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(writes).toEqual([sent(6)]);
  });
});

it('closes everything when the new read is denied', async () => {
  const { state, writes, create, sent } = await open();
  const answer = await create();
  state.detail = [403, 403, 403];
  await answer();
  await waitFor(() => expect(screen.queryByTestId('pdm-part-detail')).not.toBeInTheDocument());
  await quiet();
  expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument();
  expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  expect(writes).toEqual([sent(6)]);
});

it('creates once and closes the dialog when nothing changed in between', async () => {
  const { writes, create, sent } = await open({ stale: false });
  const answer = await create();
  await answer();
  await waitFor(() => expect(screen.queryByTestId(MODAL)).not.toBeInTheDocument());
  await quiet();
  expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  expect(writes).toEqual([sent(6)]);
});
