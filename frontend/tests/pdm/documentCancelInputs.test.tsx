import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { UnsavedChangesProvider } from '../../src/context/UnsavedChangesContext';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** Check-in fields between a saved cancellation and the read that confirms it. The user stays on one document. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const TEXT = {
  ko: { none: '현재 체크아웃 없음', warning: '체크아웃을 취소했지만 최신 상태를 불러오지 못했습니다.' },
  en: { none: 'Not checked out', warning: 'The checkout was cancelled, but the latest status could not be loaded.' },
};
const NOTE = 'pdm-doc-checkin-note';
const FILE = 'pdm-doc-checkin-file';
const SUBMIT = 'pdm-doc-checkin-submit';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const late = () => new File(['late'], '늦은.txt', { type: 'text/plain' });

afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

async function open(lang: keyof typeof TEXT = 'en') {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, lang);
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' ? held : null,
  }));
  const state = {
    version: 5, reject: false, detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: Array<{ path: string; ifMatch: string | null; note?: unknown; file?: string }> = [];
  const reads = { detail: 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      const form = req.rawBody instanceof FormData ? req.rawBody : null;
      writes.push({ path, ifMatch: req.ifMatch, ...(form && { note: form.get('note'), file: (form.get('file') as File).name }) });
      await state.writeGate;
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '체크아웃 상태가 바뀌었습니다.');
      const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
      state.version += 1;
      doc.checkout = path.endsWith('/checkout') ? held : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((doc) => ({ ...doc })) });
    const match = /\/documents\/(doc-[12])(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: null }] });
    if (match) {
      reads.detail += 1;
      const failure = state.detail.shift();
      const answer = failure ? apiErrorResponse(failure, 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === match[1])! } });
      await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(
    <I18nProvider><UnsavedChangesProvider><PdmDocumentsPage /></UnsavedChangesProvider></I18nProvider>,
    { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer' },
  );
  await waitFor(() => expect(screen.getByTestId(CANCEL)).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  /** Presses Cancel by keyboard and stops while the following detail read is held. */
  const cancel = async () => {
    const release = gate('detailGate');
    const before = reads.detail;
    screen.getByTestId(CANCEL).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads.detail).toBe(before + 1));
    return release;
  };
  /** Everything a user can still do to the fields, with the keyboard and the file picker. */
  const edit = async () => {
    const note = screen.queryByTestId<HTMLTextAreaElement>(NOTE);
    if (note && !note.disabled) {
      note.focus();
      await user.keyboard('늦은 메모');
    }
    const file = screen.queryByTestId<HTMLInputElement>(FILE);
    if (file && !file.disabled) await user.upload(file, late());
  };
  return { state, writes, reads, user, gate, cancel, edit };
}

const status = () => screen.getByTestId('pdm-doc-checkout-status');
const warning = () => screen.findByTestId('pdm-doc-checkout-unconfirmed');
const CANCELLED = { path: 'doc-1/cancel-checkout', ifMatch: '"5"' };

/** A new checkout starts with an empty form and cannot send what was entered before. */
async function expectCleanCheckout(user: ReturnType<typeof userEvent.setup>, writes: unknown[]) {
  const checkout = await screen.findByTestId('pdm-doc-checkout-btn');
  await waitFor(() => expect(checkout).toBeEnabled());
  checkout.focus();
  await user.keyboard('{Enter}');
  const note = await screen.findByTestId(NOTE);
  await waitFor(() => expect(screen.getByTestId(SUBMIT)).toBeEnabled());
  expect.soft(note).toHaveValue('');
  expect.soft(screen.getByTestId<HTMLInputElement>(FILE).files).toHaveLength(0);
  expect.soft(screen.queryByText(/늦은\.txt/)).not.toBeInTheDocument();
  await user.click(screen.getByTestId(SUBMIT));
  expect.soft(await screen.findByTestId('pdm-doc-validation-error')).toBeInTheDocument();
  expect(writes).toEqual([CANCELLED, { path: 'doc-1/checkout', ifMatch: '"6"' }]);
}

it.each(['ko', 'en'] as const)('offers no check-in fields after a saved cancellation whose read is held and then fails, in %s', async (lang) => {
  const { state, writes, user, cancel, edit } = await open(lang);
  await user.type(screen.getByTestId(NOTE), '먼저 쓴 메모');
  state.detail = [503];
  const release = await cancel();
  expect.soft(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
  expect.soft(screen.queryByTestId(FILE)).not.toBeInTheDocument();
  expect.soft(screen.getByTestId(CANCEL)).toBeDisabled();
  await edit();
  await release();
  const notice = await warning();
  expect(notice).toHaveTextContent(TEXT[lang].warning);
  await waitFor(() => expect(notice).toHaveFocus());
  await user.tab();
  expect(screen.getByTestId('pdm-doc-checkout-retry')).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(status()).toHaveTextContent(TEXT[lang].none));
  await waitFor(() => expect(status()).toHaveFocus());
  expect(writes).toEqual([CANCELLED]);
  await expectCleanCheckout(user, writes);
});

it('offers no check-in fields while the read after a saved cancellation is held and then succeeds', async () => {
  const { writes, user, cancel, edit } = await open();
  const release = await cancel();
  expect.soft(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
  await edit();
  await release();
  await waitFor(() => expect(status()).toHaveTextContent(TEXT.en.none));
  await expectCleanCheckout(user, writes);
});

it('asks about no hidden check-in when the user leaves from the warning', async () => {
  const { state, writes, user, cancel, edit } = await open();
  state.detail = [503];
  const release = await cancel();
  await edit();
  await release();
  await warning();
  const unload = new Event('beforeunload', { cancelable: true });
  fireEvent(window, unload);
  expect.soft(unload.defaultPrevented).toBe(false);
  await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
  expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
  await screen.findByRole('heading', { name: '도면 doc-2' });
  expect(writes).toEqual([CANCELLED]);
});

it('moves focus to the warning when the note had it as the saved cancellation removed the form', async () => {
  const { state, writes, user, gate } = await open();
  state.detail = [503];
  const release = gate('writeGate');
  screen.getByTestId(CANCEL).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(writes).toHaveLength(1));
  screen.getByTestId(NOTE).focus();
  await release();
  const notice = await warning();
  await waitFor(() => expect(notice).toHaveFocus());
  expect(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
});

it('does not take focus from the search field while the form disappears', async () => {
  const { state, cancel } = await open();
  state.detail = [503];
  const release = await cancel();
  const search = screen.getByTestId('pdm-doc-search-input');
  search.focus();
  await release();
  await warning();
  expect(search).toHaveFocus();
});

it('keeps the fields editable after a rejected cancellation and checks in what they hold', async () => {
  const { state, writes, user, cancel } = await open();
  state.reject = true;
  state.detail = [503];
  const note = screen.getByTestId(NOTE);
  const file = screen.getByTestId<HTMLInputElement>(FILE);
  await user.type(note, '처음');
  await user.upload(file, new File(['hello'], '도면.txt', { type: 'text/plain' }));
  const release = await cancel();
  expect(screen.getByTestId(NOTE)).toBe(note);
  note.focus();
  await user.keyboard(' 추가');
  await release();
  await warning();
  await waitFor(() => expect(note).toHaveFocus());
  await user.keyboard(' 계속');
  await user.click(screen.getByTestId('pdm-doc-checkout-retry'));
  await waitFor(() => expect(screen.getByTestId(SUBMIT)).toBeEnabled());
  expect(screen.getByTestId(NOTE)).toBe(note);
  expect(note).toHaveValue('처음 추가 계속');
  expect(screen.getByTestId(FILE)).toBe(file);
  expect(file.files).toHaveLength(1);
  state.reject = false;
  await user.click(screen.getByTestId(SUBMIT));
  await waitFor(() => expect(writes).toEqual([
    CANCELLED, { path: 'doc-1/checkin', ifMatch: '"5"', note: '처음 추가 계속', file: '도면.txt' },
  ]));
});

it('keeps an unsaved note, and asks before leaving it, when nothing was cancelled', async () => {
  const { writes, user } = await open();
  await user.type(screen.getByTestId(NOTE), '원문 메모');
  await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
  expect(await screen.findByTestId('unsaved-changes-modal')).toBeInTheDocument();
  await user.click(screen.getByTestId('unsaved-stay-btn'));
  expect(screen.getByTestId(NOTE)).toHaveValue('원문 메모');
  expect(writes).toEqual([]);
});
