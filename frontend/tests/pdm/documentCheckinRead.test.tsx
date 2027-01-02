import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** A check-in whose user never leaves the document. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const SUBMIT = 'pdm-doc-checkin-submit';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const SENT = { path: 'checkin', ifMatch: '"5"', file: '첫째.txt' };

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

async function send() {
  const revision = makeRevision();
  let doc: PdmDocument = {
    id: 'doc-1', number: 'DOC-1', title: '도면', ownerId: 'u-engineer', revision, latestRevisionId: revision.revisionId, file: null,
    checkout: { userId: 'u-engineer', checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId },
  };
  const state = { version: 5, reject: false, fail: false, writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null };
  const writes: Array<{ path: string; ifMatch: string | null; file?: string }> = [];
  const reads = { detail: 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      const form = req.rawBody instanceof FormData ? req.rawBody : null;
      writes.push({ path: req.pathname.split('/').at(-1)!, ifMatch: req.ifMatch, ...(form && { file: (form.get('file') as File).name }) });
      await state.writeGate;
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '체크아웃 상태가 바뀌었습니다.');
      state.version += 1;
      doc = { ...doc, checkout: null, file: form && { fileName: '첫째.txt', sizeBytes: 5, sha256: 'a'.repeat(64), mimeType: 'text/plain' } };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: doc });
    }
    if (req.pathname === `${BASE}/documents`) return reply({ items: [doc] });
    if (req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    if (req.pathname === `${BASE}/documents/doc-1`) {
      reads.detail += 1;
      const answer = state.fail ? apiErrorResponse(503, 'UNAVAILABLE', '상세를 읽지 못했습니다.') : reply({ item: doc });
      await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<I18nProvider><PdmDocumentsPage /></I18nProvider>, {
    entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer',
  });
  await user.upload(await screen.findByTestId('pdm-doc-checkin-file'), new File(['hello'], '첫째.txt', { type: 'text/plain' }));
  await screen.findByTestId('pdm-doc-versions-list');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const release = gate('writeGate');
  const before = reads.detail;
  screen.getByTestId(SUBMIT).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(writes).toHaveLength(1));
  return { state, writes, user, gate, release, since: () => reads.detail - before };
}

it('sends no cancellation beside a check-in that is being sent', async () => {
  const { writes, user, release } = await send();
  await user.click(screen.getByTestId(CANCEL));
  expect(writes).toEqual([SENT]);
  await release();
});

it('offers no second check-in while the saved one is being read or cannot be read', async () => {
  const { state, writes, user, gate, release, since } = await send();
  const releaseRead = gate('detailGate');
  state.fail = true;
  await release();
  await waitFor(() => expect(since()).toBe(1));
  expect.soft(screen.queryByTestId('pdm-doc-checkin-file')).not.toBeInTheDocument();
  await releaseRead();
  const notice = await screen.findByTestId('pdm-doc-checkout-unconfirmed');
  expect(notice).toHaveTextContent('The file was checked in, but the latest status could not be loaded.');
  expect(screen.queryByTestId(SUBMIT)).not.toBeInTheDocument();
  await waitFor(() => expect(notice).toHaveFocus());
  state.fail = false;
  await user.tab();
  await user.keyboard('{Enter}');
  const status = screen.getByTestId('pdm-doc-detail');
  await waitFor(() => expect(status).toHaveTextContent('Not checked out'));
  await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveFocus());
  expect(since()).toBe(2);
  expect(writes).toEqual([SENT]);
});

it('keeps the file and the reason, and reads nothing, when the check-in is refused', async () => {
  const { state, writes, release, since } = await send();
  state.reject = true;
  await release();
  expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('체크아웃 상태가 바뀌었습니다.');
  expect(screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file').files).toHaveLength(1);
  expect(screen.getByTestId(SUBMIT)).toBeEnabled();
  expect(since()).toBe(0);
  expect(writes).toEqual([SENT]);
});

it('does not say that the revision has no file until the saved check-in has been read', async () => {
  const { state, user, gate, release } = await send();
  const releaseRead = gate('detailGate');
  state.fail = true;
  await release();
  const text = /This revision has no file yet/;
  await waitFor(() => expect(screen.queryByText(text)).not.toBeInTheDocument());
  expect(screen.queryByTestId('pdm-doc-missing-file')).not.toBeInTheDocument();
  await releaseRead();
  await screen.findByTestId('pdm-doc-checkout-unconfirmed');
  expect(screen.queryByText(text)).not.toBeInTheDocument();
  expect(screen.queryByTestId('pdm-doc-missing-file')).not.toBeInTheDocument();
  expect(screen.getByText('The checked-in file has not been loaded yet.')).toBeInTheDocument();
  state.fail = false;
  await user.click(screen.getByTestId('pdm-doc-checkout-retry'));
  expect(await screen.findByTestId('pdm-doc-current-file')).toHaveTextContent('첫째.txt');
  expect(screen.queryByText('The checked-in file has not been loaded yet.')).not.toBeInTheDocument();
});
