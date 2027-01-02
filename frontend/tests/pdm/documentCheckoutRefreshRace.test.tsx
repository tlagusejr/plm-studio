import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** Reads that overlap the one confirming a saved checkout. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const SAVED = 'The document was checked out, but the latest status could not be loaded.';

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

async function open() {
  const revision = makeRevision();
  const doc: PdmDocument = {
    id: 'doc-1', number: 'DOC-1', title: '도면', ownerId: 'u-engineer', revision, latestRevisionId: revision.revisionId, file: null, checkout: null,
  };
  const state = { version: 5, fail: false, writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null };
  const posts: string[] = [];
  const reads = { detail: 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      posts.push(req.pathname.replace(`${BASE}/documents/`, ''));
      await state.writeGate;
      state.version += 1;
      doc.checkout = { userId: 'u-engineer', checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname === `${BASE}/documents`) return reply({ items: [{ ...doc }] });
    if (req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    if (req.pathname.startsWith(`${BASE}/documents/doc-1`)) {
      reads.detail += 1;
      const answer = state.fail ? apiErrorResponse(503, 'UNAVAILABLE', '상세를 읽지 못했습니다.') : reply({ item: { ...doc } });
      await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<I18nProvider><PdmDocumentsPage /></I18nProvider>, {
    entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer',
  });
  await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-btn')).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const press = async () => {
    screen.getByTestId('pdm-doc-checkout-btn').focus();
    await user.keyboard('{Enter}');
  };
  return { state, posts, reads, user, gate, press, revision };
}
const notice = () => screen.queryByTestId('pdm-doc-checkout-unconfirmed');
const status = () => screen.getByTestId('pdm-doc-checkout-status');

it('waits for the page Refresh that replaced the confirming read before it warns', async () => {
  const { state, posts, reads, user, gate, press } = await open();
  const before = reads.detail;
  const release = gate('detailGate');
  state.fail = true;
  await press();
  await waitFor(() => expect(reads.detail).toBe(before + 1));
  const refresh = screen.getByTestId('pdm-doc-refresh-btn');
  await user.click(refresh);
  expect(reads.detail).toBe(before + 2);
  expect(notice()).not.toBeInTheDocument();
  expect(screen.getByTestId('pdm-doc-checkout-btn')).toBeDisabled();
  await release();
  await waitFor(() => expect(notice()).toHaveTextContent(SAVED));
  expect(refresh).toHaveFocus();
  expect(posts).toEqual(['doc-1/checkout']);
});

it('moves focus to the true status when a page Refresh removes the focused Retry', async () => {
  const { state, posts, reads, user, gate, press } = await open();
  state.fail = true;
  await press();
  await waitFor(() => expect(notice()).toBeInTheDocument());
  state.fail = false;
  const before = reads.detail;
  const release = gate('detailGate');
  await user.click(screen.getByTestId('pdm-doc-refresh-btn'));
  const retry = screen.getByTestId('pdm-doc-checkout-retry');
  retry.focus();
  await user.keyboard('{Enter}');
  expect(reads.detail).toBe(before + 1);
  await release();
  await waitFor(() => expect(notice()).not.toBeInTheDocument());
  await waitFor(() => expect(status()).toHaveFocus());
  expect(status()).toHaveTextContent('Checked out by: 김설계 (engineer)');
  expect(posts).toEqual(['doc-1/checkout']);
});

it('warns on the fixed revision opened while the checkout was pending', async () => {
  const { state, posts, reads, user, gate, press, revision } = await open();
  const release = gate('writeGate');
  await press();
  await waitFor(() => expect(posts).toHaveLength(1));
  await user.click(screen.getByTestId(`pdm-doc-version-view-${revision.revisionId}`));
  await screen.findByTestId('pdm-doc-show-latest-btn');
  await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
  const before = reads.detail;
  state.fail = true;
  await release();
  await waitFor(() => expect(reads.detail).toBe(before + 1));
  await waitFor(() => expect(notice()).toHaveTextContent(SAVED));
  expect(screen.queryByText('Not checked out')).not.toBeInTheDocument();
  expect(screen.queryByTestId('pdm-doc-checkout-btn')).not.toBeInTheDocument();
  expect(posts).toEqual(['doc-1/checkout']);
});
