import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** Keyboard checkout of a document from page two while the list shows page one again. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';

async function open() {
  const revision = makeRevision();
  const docs: PdmDocument[] = Array.from({ length: 60 }, (_, i) => ({
    ...makePart({ id: `doc-${i}`, number: `D-${i}`, revision }), title: `도면 ${i}`, file: null, checkout: null,
  }));
  const state = { version: 5, reject: false, denied: false, gate: null as Promise<void> | null };
  const posts: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR' })] });
    if (req.method === 'POST') {
      posts.push(req.pathname.replace(`${BASE}/documents/`, ''));
      await state.gate;
      if (state.reject) return apiErrorResponse(409, 'STALE_VERSION', '충돌');
      const [id, action] = posts.at(-1)!.split('/');
      const doc = docs.find((item) => item.id === id)!;
      state.version += 1;
      doc.checkout = action === 'checkout' ? { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId } : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (state.denied) return apiErrorResponse(403, 'FORBIDDEN', '읽기 거절');
    if (req.pathname === `${BASE}/documents`) {
      const page = Number(req.params.get('page'));
      return reply({ items: docs.slice(page * 50, (page + 1) * 50), page, size: 50, totalItems: 60, totalPages: 2 });
    }
    const match = /\/documents\/(doc-\d+)(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: null }] });
    if (match) return reply({ item: { ...docs.find((item) => item.id === match[1])! } });
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1'], login: 'engineer' });
  const move = async (id: string) => user.click(await waitFor(() => {
    const button = screen.getByTestId(id);
    expect(button).not.toHaveAttribute('aria-disabled');
    return button;
  }));
  await screen.findByTestId('pdm-doc-row-doc-0');
  await move('pdm-list-next');
  await user.click(await screen.findByTestId('pdm-doc-row-doc-55'));
  await screen.findByTestId('pdm-doc-checkout-btn');
  await move('pdm-list-previous');
  await screen.findByTestId('pdm-doc-row-doc-0');
  const enter = async (id: string) => {
    const button = screen.getByTestId(id);
    await waitFor(() => expect(button).toBeEnabled());
    button.focus();
    await user.keyboard('{Enter}');
  };
  const hold = () => {
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state.gate = null; release(); });
  };
  return { state, posts, user, enter, hold };
}
const status = () => screen.getByTestId('pdm-doc-checkout-status');

it('moves lost focus to the checkout status of the same document after checkout and cancel', async () => {
  const { posts, user, enter } = await open();
  await enter('pdm-doc-checkout-btn');
  await screen.findByTestId('pdm-doc-cancel-checkout-btn');
  expect(document.body).not.toHaveFocus();
  expect(status()).toHaveFocus();
  expect(status()).toHaveTextContent('체크아웃 사용자');
  // A repeated Enter lands on text, not on the new Cancel button.
  await user.keyboard('{Enter}');
  expect(posts).toEqual(['doc-55/checkout']);
  await user.tab();
  expect(screen.getByTestId('pdm-doc-cancel-checkout-btn')).toHaveFocus();
  await enter('pdm-doc-cancel-checkout-btn');
  await screen.findByTestId('pdm-doc-checkout-btn');
  expect(status()).toHaveFocus();
  expect(status()).toHaveTextContent('현재 체크아웃 없음');
  expect(posts).toEqual(['doc-55/checkout', 'doc-55/cancel-checkout']);
});

it('leaves focus where the user moved it while the checkout was pending', async () => {
  const { posts, enter, hold } = await open();
  const release = hold();
  await enter('pdm-doc-checkout-btn');
  const search = screen.getByTestId('pdm-doc-search-input');
  search.focus();
  await release();
  await screen.findByTestId('pdm-doc-cancel-checkout-btn');
  expect(search).toHaveFocus();
  expect(posts).toEqual(['doc-55/checkout']);
});

it('does not move focus into another document selected before the answer', async () => {
  const { posts, user, enter, hold } = await open();
  const release = hold();
  await enter('pdm-doc-checkout-btn');
  const other = screen.getByTestId('pdm-doc-row-doc-3');
  await user.click(other);
  await screen.findByRole('heading', { name: '도면 3' });
  await release();
  await screen.findByRole('heading', { name: '도면 3' });
  expect(other).toHaveFocus();
  expect(screen.getByTestId('pdm-doc-checkout-btn')).toBeInTheDocument();
  expect(posts).toEqual(['doc-55/checkout']);
});

it('does not restore focus or content when the read after the checkout is denied', async () => {
  const { state, posts, enter, hold } = await open();
  const release = hold();
  await enter('pdm-doc-checkout-btn');
  state.denied = true;
  await release();
  await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).toBeNull());
  expect(screen.queryByTestId('pdm-doc-checkout-status')).toBeNull();
  expect(posts).toEqual(['doc-55/checkout']);
});

it('keeps the keyboard on the same document after a rejected checkout without sending it again', async () => {
  const { state, posts, enter } = await open();
  state.reject = true;
  await enter('pdm-doc-checkout-btn');
  await screen.findByTestId('stale-version-banner');
  await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-btn')).toBeEnabled());
  expect(screen.getByTestId('pdm-doc-checkout-btn')).toHaveFocus();
  expect(posts).toEqual(['doc-55/checkout']);
});
