import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { UnsavedChangesProvider } from '../../src/context/UnsavedChangesContext';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** A write is answered before the returned document has any detail, and the read that replaces the first one fails. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const CHECKOUT = 'pdm-doc-checkout-btn';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const REFUSAL = '이미 체크아웃된 문서입니다.';
const CASES = [
  {
    action: 'checkout', lang: 'en', button: CHECKOUT, path: 'doc-1/checkout', next: CANCEL, retry: 'Reload the latest status',
    saved: 'The document was checked out, but the latest status could not be loaded.',
    unknown: 'The latest checkout status could not be loaded.', now: 'Checked out by: 김설계 (engineer)',
  },
  {
    action: 'cancel', lang: 'ko', button: CANCEL, path: 'doc-1/cancel-checkout', next: CHECKOUT, retry: '최신 상태 다시 불러오기',
    saved: '체크아웃을 취소했지만 최신 상태를 불러오지 못했습니다.',
    unknown: '최신 체크아웃 상태를 불러오지 못했습니다.', now: '현재 체크아웃 없음',
  },
] as const;

afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

async function open({ action, lang, button }: (typeof CASES)[number]) {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, lang);
  const revision = makeRevision();
  const held = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs: PdmDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: id === 'doc-1' && action === 'cancel' ? held : null,
  }));
  const state = {
    version: 5, reject: false, detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: Array<{ path: string; ifMatch: string | null }> = [];
  const reads = { a: 0 };
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.method !== 'GET') {
      const path = req.pathname.replace(`${BASE}/documents/`, '');
      writes.push({ path, ifMatch: req.ifMatch });
      await state.writeGate;
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', REFUSAL);
      const doc = docs.find((item) => path.startsWith(`${item.id}/`))!;
      state.version += 1;
      doc.checkout = path.endsWith('/checkout') ? held : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((doc) => ({ ...doc })) });
    const match = /\/documents\/(doc-[12])(\/revisions)?$/.exec(req.pathname);
    if (match?.[2]) return reply({ items: [{ revision, file: null }] });
    if (match) {
      const first = match[1] === 'doc-1';
      if (first) reads.a += 1;
      const failure = first ? state.detail.shift() : undefined;
      const answer = failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...docs.find((item) => item.id === match[1])! } });
      if (first) await state.detailGate;
      return answer;
    }
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(
    <I18nProvider><UnsavedChangesProvider><PdmDocumentsPage /></UnsavedChangesProvider></I18nProvider>,
    { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer' },
  );
  await waitFor(() => expect(screen.getByTestId(button)).toBeEnabled());
  await screen.findByTestId('pdm-doc-versions-list');
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  /**
   * Sends the write for A, opens B, selects A and holds its first read. Then the write is answered, the read that
   * replaces the first one fails, and the obsolete first read succeeds last.
   */
  const fail = async () => {
    const answer = gate('writeGate');
    screen.getByTestId(button).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(1));
    await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    await screen.findByRole('heading', { name: '도면 doc-2' });
    const before = reads.a;
    const obsolete = gate('detailGate');
    await user.click(screen.getByTestId('pdm-doc-row-doc-1'));
    await waitFor(() => expect(reads.a).toBe(before + 1));
    expect(screen.queryByTestId('pdm-doc-checkout-status')).not.toBeInTheDocument();
    state.detailGate = null;
    state.detail = [503];
    await answer();
    await waitFor(() => expect(reads.a).toBe(before + 2));
    await obsolete();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  };
  return { state, writes, reads, user, gate, fail };
}

const notice = () => screen.findByTestId('pdm-doc-checkout-unconfirmed');
const retry = () => screen.getByTestId('pdm-doc-checkout-retry');
const status = () => screen.getByTestId('pdm-doc-checkout-status');

describe.each(CASES)('$action answered before the returned document was read, in $lang', (testCase) => {
  const sent = { path: testCase.path, ifMatch: '"5"' };

  it('confirms the write and recovers with one read, without taking focus', async () => {
    const { writes, reads, user, gate, fail } = await open(testCase);
    await fail();
    const warning = await notice();
    expect(warning).toHaveTextContent(testCase.saved);
    expect(warning).toHaveAttribute('role', 'alert');
    expect(warning.closest('[lang]')).toHaveAttribute('lang', testCase.lang);
    expect(retry()).toHaveAccessibleName(testCase.retry);
    expect(screen.getByTestId('pdm-doc-row-doc-1')).toHaveFocus();
    for (const id of [CHECKOUT, CANCEL, 'pdm-doc-checkin-submit', 'pdm-doc-checkout-status']) {
      expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
    }
    const before = reads.a;
    const release = gate('detailGate');
    retry().focus();
    await user.keyboard('{Enter}{Enter}');
    expect(reads.a).toBe(before + 1);
    expect(retry()).toHaveFocus();
    expect(retry()).toHaveAttribute('aria-disabled', 'true');
    await release();
    await waitFor(() => expect(status()).toHaveTextContent(testCase.now));
    await waitFor(() => expect(status()).toHaveFocus());
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(screen.getByTestId(testCase.next)).toBeEnabled();
    expect(reads.a).toBe(before + 1);
    expect(writes).toEqual([sent]);
  });

  it('stays on Retry while the read keeps failing, and closes when it is denied', async () => {
    const { state, writes, user, fail } = await open(testCase);
    await fail();
    await notice();
    state.detail = [503, 403];
    retry().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(state.detail).toEqual([403]));
    await waitFor(() => expect(retry()).not.toHaveAttribute('aria-disabled', 'true'));
    expect(await notice()).toHaveTextContent(testCase.saved);
    expect(retry()).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(writes).toEqual([sent]);
  });

  it('leaves no warning or draft for later visits', async () => {
    const { writes, user, fail } = await open(testCase);
    await fail();
    await notice();
    const unload = new Event('beforeunload', { cancelable: true });
    fireEvent(window, unload);
    expect(unload.defaultPrevented).toBe(false);
    await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    await screen.findByRole('heading', { name: '도면 doc-2' });
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('pdm-doc-row-doc-1'));
    await screen.findByRole('heading', { name: '도면 doc-1' });
    expect(status()).toHaveTextContent(testCase.now);
    expect(screen.queryByTestId('pdm-doc-checkout-unconfirmed')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-row-doc-1')).toHaveFocus();
    if (testCase.action === 'cancel') await user.click(screen.getByTestId(CHECKOUT));
    expect(await screen.findByTestId('pdm-doc-checkin-note')).toHaveValue('');
    expect(writes.slice(0, 1)).toEqual([sent]);
    expect(writes).toHaveLength(testCase.action === 'cancel' ? 2 : 1);
  });

  it('claims no success for a refused write and gives the reason after recovery', async () => {
    const { state, writes, user, fail } = await open(testCase);
    state.reject = true;
    await fail();
    const warning = await notice();
    expect(warning).toHaveTextContent(testCase.unknown);
    expect(warning).not.toHaveTextContent(testCase.saved);
    await user.click(retry());
    await waitFor(() => expect(screen.getByTestId(testCase.button)).toBeEnabled());
    expect(screen.getByTestId('api-error-banner')).toHaveTextContent(REFUSAL);
    expect(writes).toEqual([sent]);
  });
});
