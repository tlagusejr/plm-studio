import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { LanguageToggle } from '../../src/components/LanguageToggle';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** A checkout or its cancellation is saved, but the read that should confirm it fails. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const TEXT = {
  ko: {
    none: '현재 체크아웃 없음', holder: '체크아웃 사용자: 김설계 (engineer)', badge: '체크아웃됨', retry: '최신 상태 다시 불러오기',
    checkout: '체크아웃했지만 최신 상태를 불러오지 못했습니다.', cancel: '체크아웃을 취소했지만 최신 상태를 불러오지 못했습니다.',
    unknown: '최신 체크아웃 상태를 불러오지 못했습니다.',
  },
  en: {
    none: 'Not checked out', holder: 'Checked out by: 김설계 (engineer)', badge: 'Checked out', retry: 'Reload the latest status',
    checkout: 'The document was checked out, but the latest status could not be loaded.',
    cancel: 'The checkout was cancelled, but the latest status could not be loaded.',
    unknown: 'The latest checkout status could not be loaded.',
  },
};
type Lang = keyof typeof TEXT;
type Action = 'checkout' | 'cancel';
const LANGS: Lang[] = ['ko', 'en'];
const CASES = LANGS.flatMap((lang) => (['checkout', 'cancel'] as const).map((action) => [lang, action] as const));
const BUTTON = { checkout: 'pdm-doc-checkout-btn', cancel: 'pdm-doc-cancel-checkout-btn' };
const PATH = { checkout: 'doc-1/checkout', cancel: 'doc-1/cancel-checkout' };
const other = (action: Action): Action => (action === 'checkout' ? 'cancel' : 'checkout');

async function open(lang: Lang, action: Action) {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, lang);
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' && action === 'cancel' ? held : null,
  }));
  const state = {
    version: 5, reject: false,
    /** Statuses for the next detail reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const posts: string[] = [];
  const reads = { detail: 0, history: 0, list: 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      posts.push(path);
      await state.writeGate;
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '체크아웃 상태가 바뀌었습니다.');
      const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
      state.version += 1;
      doc.checkout = path.endsWith('/checkout') ? held : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname === `${BASE}/documents`) {
      reads.list += 1;
      return reply({ items: docs.map((doc) => ({ ...doc })) });
    }
    const match = /\/documents\/(doc-\d)(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) {
      reads.history += 1;
      return reply({ items: [{ revision, file: null }] });
    }
    if (match) {
      reads.detail += 1;
      const failure = match[1] === 'doc-1' ? state.detail.shift() : undefined;
      // The answer describes the moment of the request, also when it is delivered late.
      const answer = failure ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === match[1])! } });
      await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<I18nProvider><LanguageToggle /><PdmDocumentsPage /></I18nProvider>, {
    entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer',
  });
  await waitFor(() => expect(screen.getByTestId(BUTTON[action])).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const before = { ...reads };
  const press = async () => {
    screen.getByTestId(BUTTON[action]).focus();
    await user.keyboard('{Enter}');
  };
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  /** Reads since the page settled. */
  const since = () => ({ detail: reads.detail - before.detail, history: reads.history - before.history, list: reads.list - before.list });
  /** The write is answered and every read that follows it has finished. */
  const settled = (detail = 1) => waitFor(() => expect(since()).toEqual({ detail, history: 1, list: 1 }));
  return { state, docs, held, posts, user, press, gate, since, settled };
}

const detail = () => within(screen.getByTestId('pdm-doc-detail'));
const warning = () => screen.findByTestId('pdm-doc-checkout-unconfirmed');
const retry = () => screen.getByTestId('pdm-doc-checkout-retry');

afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

describe.each(CASES)('saved write with a failed refresh, %s %s', (lang, action) => {
  const text = TEXT[lang];
  const before = action === 'checkout' ? text.none : text.holder;
  const after = action === 'checkout' ? text.holder : text.none;

  it('does not present or focus the old status and recovers with reads only', async () => {
    const { state, posts, press, settled, since, user } = await open(lang, action);
    state.detail = [503];
    await press();
    await settled();

    // What the operator gets now: no old status, no old command, and focus that is not on either.
    expect.soft(detail().queryByText(before)).not.toBeInTheDocument();
    expect.soft(detail().queryByText(text.badge)).not.toBeInTheDocument();
    for (const id of [...Object.values(BUTTON), 'pdm-doc-checkin-submit']) {
      const command = screen.queryByTestId(id);
      if (command) expect.soft(command, id).toBeDisabled();
    }
    expect.soft(document.activeElement?.textContent).not.toContain(before);

    const notice = await warning();
    expect(notice).toHaveTextContent(text[action]);
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice.closest('[lang]')).toHaveAttribute('lang', lang);
    expect(within(notice).getByRole('button', { name: text.retry })).toBe(retry());
    await waitFor(() => expect(notice).toHaveFocus());

    // A repeated Enter on the text does nothing. Retry is the next stop.
    await user.keyboard('{Enter}');
    expect(since()).toEqual({ detail: 1, history: 1, list: 1 });
    await user.tab();
    expect(retry()).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(after));
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveFocus());
    expect(screen.getByTestId(BUTTON[other(action)])).toBeEnabled();
    expect(since()).toEqual({ detail: 2, history: 1, list: 1 });
    expect(posts).toEqual([PATH[action]]);
  });

  it('stays on Retry while the read keeps failing and never repeats the write', async () => {
    const { state, posts, press, settled, since, user } = await open(lang, action);
    state.detail = [503, 503];
    await press();
    await settled();
    await warning();
    retry().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(since().detail).toBe(2));
    await waitFor(() => expect(retry()).not.toHaveAttribute('aria-disabled', 'true'));
    expect(await warning()).toHaveTextContent(text[action]);
    expect(retry()).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(after));
    expect(since()).toEqual({ detail: 3, history: 1, list: 1 });
    expect(posts).toEqual([PATH[action]]);
  });

  it('closes the workspace when the retry is denied', async () => {
    const { state, posts, press, settled, user } = await open(lang, action);
    state.detail = [503, 403];
    await press();
    await settled();
    await warning();
    await user.click(retry());
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(screen.queryByText(`도면 doc-1`)).not.toBeInTheDocument();
    expect(posts).toEqual([PATH[action]]);
  });
});

describe.each(['checkout', 'cancel'] as const)('focus and late answers after %s', (action) => {
  const text = TEXT.en;

  it('warns without taking focus from where the user moved it', async () => {
    const { state, posts, press, gate, settled } = await open('en', action);
    state.detail = [503];
    const release = gate('writeGate');
    await press();
    await waitFor(() => expect(posts).toHaveLength(1));
    const search = screen.getByTestId('pdm-doc-search-input');
    search.focus();
    await release();
    await settled();
    expect(await warning()).toHaveTextContent(text[action]);
    expect(search).toHaveFocus();
    expect(posts).toEqual([PATH[action]]);
  });

  it('does not take focus when the user leaves Retry before the answer', async () => {
    const { state, press, gate, settled, user } = await open('en', action);
    state.detail = [503];
    await press();
    await settled();
    await warning();
    const release = gate('detailGate');
    retry().focus();
    await user.keyboard('{Enter}');
    const search = screen.getByTestId('pdm-doc-search-input');
    search.focus();
    await release();
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument());
    expect(search).toHaveFocus();
  });

  it('shows nothing about the first document on another one selected before the failure', async () => {
    const { state, posts, press, gate, user } = await open('en', action);
    state.detail = [503];
    const release = gate('detailGate');
    await press();
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(state.detail).toEqual([]));
    const row = screen.getByTestId('pdm-doc-row-doc-2');
    await user.click(row);
    await release();
    await screen.findByRole('heading', { name: '도면 doc-2' });
    await waitFor(() => expect(screen.getByTestId(BUTTON.checkout)).toBeEnabled());
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(row).toHaveFocus();

    await user.click(screen.getByTestId('pdm-doc-row-doc-1'));
    await screen.findByRole('heading', { name: '도면 doc-1' });
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(action === 'checkout' ? text.holder : text.none));
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(posts).toEqual([PATH[action]]);
  });

  it('sends nothing when Enter repeats while the saved state is being read', async () => {
    const { posts, press, gate, since, user } = await open('en', action);
    const release = gate('detailGate');
    await press();
    await waitFor(() => expect(since().detail).toBe(1));
    await user.keyboard('{Enter}');
    for (const id of Object.values(BUTTON)) {
      const command = screen.queryByTestId(id);
      if (command) await user.click(command);
    }
    await release();
    await screen.findByTestId(BUTTON[other(action)]);
    expect(posts).toEqual([PATH[action]]);
  });

  it('clears the warning after the page Refresh button reads the state', async () => {
    const { state, posts, press, settled, user } = await open('en', action);
    state.detail = [503];
    await press();
    await settled();
    await warning();
    const refresh = screen.getByTestId('pdm-doc-refresh-btn');
    await user.click(refresh);
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument());
    expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(action === 'checkout' ? text.holder : text.none);
    expect(refresh).toHaveFocus();
    expect(posts).toEqual([PATH[action]]);
  });
});

it.each(LANGS)('does not claim success or show the old status after a rejected checkout with a failed refresh in %s', async (lang) => {
  const { state, docs, held, posts, press, since, user } = await open(lang, 'checkout');
  state.reject = true;
  state.detail = [503];
  docs[0].checkout = { ...held, userId: 'u-pm' };
  await press();
  await waitFor(() => expect(since()).toEqual({ detail: 1, history: 0, list: 1 }));
  expect.soft(detail().queryByText(TEXT[lang].none)).not.toBeInTheDocument();
  const notice = await warning();
  expect(notice).toHaveTextContent(TEXT[lang].unknown);
  expect(notice).not.toHaveTextContent(TEXT[lang].checkout);
  expect(screen.getByTestId('api-error-banner')).toHaveTextContent('체크아웃 상태가 바뀌었습니다.');
  await waitFor(() => expect(notice).toHaveFocus());
  await user.click(retry());
  expect(await screen.findByTestId('pdm-doc-other-checkout')).toHaveTextContent('박피엠 (pm)');
  expect(posts).toEqual([PATH.checkout]);
});

it('keeps the check-in note and file after a rejected cancellation with a failed refresh', async () => {
  const { state, posts, press, since, user } = await open('en', 'cancel');
  const note = screen.getByTestId('pdm-doc-checkin-note');
  const file = screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file');
  await user.type(note, '원문 메모');
  await user.upload(file, new File(['hello'], '도면.txt', { type: 'text/plain' }));
  state.reject = true;
  state.detail = [503];
  await press();
  await waitFor(() => expect(since()).toEqual({ detail: 1, history: 0, list: 1 }));
  expect(await warning()).toHaveTextContent(TEXT.en.unknown);
  await user.click(retry());
  await waitFor(() => expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument());
  expect(screen.getByTestId('pdm-doc-checkin-note')).toBe(note);
  expect(note).toHaveValue('원문 메모');
  expect(screen.getByTestId('pdm-doc-checkin-file')).toBe(file);
  expect(file.files).toHaveLength(1);
  expect(posts).toEqual([PATH.cancel]);
});

it('follows the language while the warning is shown and keeps the title draft', async () => {
  const { state, posts, press, settled, user } = await open('en', 'checkout');
  const title = screen.getByTestId('pdm-doc-edit-title');
  await user.type(title, ' 2');
  state.detail = [503];
  await press();
  await settled();
  expect(await warning()).toHaveTextContent(TEXT.en.checkout);
  await user.click(screen.getByTestId('lang-toggle-ko'));
  expect(await warning()).toHaveTextContent(TEXT.ko.checkout);
  expect(retry()).toHaveAccessibleName(TEXT.ko.retry);
  expect(screen.getByTestId('lang-toggle-ko')).toHaveFocus();
  expect(title).toHaveValue('도면 doc-1 2');
  expect(posts).toEqual([PATH.checkout]);
});
