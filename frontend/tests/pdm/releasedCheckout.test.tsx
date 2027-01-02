import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** 관리자가 다른 사용자의 체크아웃을 푼 뒤의 화면. 정책을 켠 범위에서만 쓸 수 있다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const TEXT = {
  ko: { done: '체크아웃을 풀었습니다.', unread: '체크아웃을 풀었지만 최신 상태를 불러오지 못했습니다.', none: '현재 체크아웃 없음', holder: /체크아웃 사용자|님이 체크아웃했습니다/ },
  en: { done: 'The checkout was released.', unread: 'The checkout was released, but the latest status could not be loaded.', none: 'Not checked out', holder: /Checked out by|has checked out this document/ },
};
const makeDocument = (n: number): PdmDocument => {
  const revision = makeRevision({ revisionId: `rev-${n}` });
  return {
    id: `doc-${n}`, number: `DOC-${n}`, title: `도면 ${n}`, ownerId: 'u-pm', revision, latestRevisionId: revision.revisionId, file: null,
    checkout: { userId: 'u-engineer', checkedOutAt: '2026-12-23T01:02:03.456789Z', baseRevisionId: revision.revisionId },
  };
};

async function open() {
  const state = { version: 5, docs: [makeDocument(1), makeDocument(2)], fail: false, write: null as Promise<void> | null, detail: null as Promise<void> | null };
  const calls = { writes: [] as string[], details: [] as string[], lists: 0 };
  installMockFetch(async (req) => {
    const path = req.pathname.replace(BASE, '');
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ policies: { documentFileRequired: false, checkoutRecovery: true, ecoCancellation: false } })] });
    }
    const item = state.docs.find((doc) => path.startsWith(`/documents/${doc.id}`));
    if (req.method !== 'GET') {
      calls.writes.push(`${path} ${req.ifMatch}`);
      await state.write;
      state.version += 1;
      if (item) item.checkout = path.endsWith('/checkout') ? { userId: 'u-pm', checkedOutAt: '2026-12-24T00:00:00Z', baseRevisionId: item.revision.revisionId } : null;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: item });
    }
    if (path === '/documents') {
      calls.lists += 1;
      return reply({ items: state.docs });
    }
    if (!item) return undefined;
    if (path.endsWith('/revisions')) return reply({ items: [{ revision: item.revision, file: null }] });
    calls.details.push(item.id);
    await state.detail;
    return state.fail ? apiErrorResponse(503, 'SERVICE_UNAVAILABLE', '상세 조회 실패') : reply({ item: { ...item } });
  });
  renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'] });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-doc-recover-checkout-btn'));
  await user.type(screen.getByTestId('pdm-doc-recover-checkout-reason'), '퇴사자 정리');
  await user.type(screen.getByTestId('pdm-doc-recover-checkout-confirm'), 'DOC-1');
  const hold = (name: 'write' | 'detail') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const send = () => user.click(screen.getByTestId('pdm-doc-recover-checkout-submit'));
  return { state, calls, user, hold, send };
}

const detail = () => screen.getByTestId('pdm-doc-detail');
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

beforeEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

describe.each(['ko', 'en'] as const)('체크아웃을 푼 뒤 (%s)', (locale) => {
  const text = TEXT[locale];
  beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, locale));

  it('풀었다고 알리고 초점을 체크아웃 상태로 옮기며, 다음 작업에서 알림을 지운다', async () => {
    const { calls, user, send } = await open();
    await send();
    expect(await screen.findByText(text.done)).toHaveAttribute('role', 'status');
    const status = await screen.findByTestId('pdm-doc-checkout-status');
    await waitFor(() => expect(status).toHaveTextContent(text.none));
    await waitFor(() => expect(status).toHaveFocus());
    expect(within(detail()).queryByText(text.holder)).not.toBeInTheDocument();
    expect(calls.writes).toEqual(['/documents/doc-1/recover-checkout "5"']);

    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    await screen.findByTestId('pdm-doc-checkin-form');
    expect(screen.queryByText(text.done)).not.toBeInTheDocument();
  });

  it('새로 읽는 동안에도 이전 사용자를 지금 체크아웃한 사람으로 보이지 않는다', async () => {
    const { hold, send } = await open();
    const release = hold('detail');
    await send();
    expect(await screen.findByText(text.done)).toBeInTheDocument();
    expect(within(detail()).queryByText(text.holder)).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-doc-recover-checkout-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-doc-checkout-btn')).not.toBeInTheDocument();
    await release();
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(text.none));
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveFocus());
  });

  it('새로 읽지 못하면 풀었다고 말하고 다시 읽기만 하게 한다', async () => {
    const { state, calls, user, send } = await open();
    state.fail = true;
    await send();
    const message = await screen.findByText(text.unread);
    expect(within(detail()).queryByText(text.holder)).not.toBeInTheDocument();
    expect(screen.queryByText(text.done)).not.toBeInTheDocument();
    await waitFor(() => expect(message.closest('[tabindex]')).toHaveFocus());
    state.fail = false;
    await user.click(screen.getByTestId('pdm-doc-checkout-retry'));
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-status')).toHaveTextContent(text.none));
    expect(screen.getByText(text.done)).toBeInTheDocument();
    expect(screen.queryByText(text.unread)).not.toBeInTheDocument();
    expect(calls.writes).toHaveLength(1);
  });
});

it('다른 문서로 옮기면 알림이 따라가지 않는다', async () => {
  const { user, send } = await open();
  await send();
  await screen.findByText(TEXT.ko.done);
  await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
  await screen.findByTestId('pdm-doc-recover-checkout-btn');
  expect(screen.queryByText(TEXT.ko.done)).not.toBeInTheDocument();
});

it('답을 받기 전에 다른 문서로 옮겼으면 저장된 뒤 그 문서를 한 번만 새로 읽는다', async () => {
  const { calls, user, hold, send } = await open();
  const release = hold('write');
  await send();
  await waitFor(() => expect(calls.writes).toHaveLength(1));
  await user.click(screen.getByTestId('pdm-doc-row-doc-2'));
  await waitFor(() => expect(calls.details).toContain('doc-2'));
  await screen.findByTestId('pdm-doc-recover-checkout-btn');
  await quiet();
  const before = calls.details.length;
  const lists = calls.lists;
  await release();
  await waitFor(() => expect(calls.details.length).toBeGreaterThan(before));
  await quiet();
  expect(calls.details.slice(before)).toEqual(['doc-2']);
  expect(calls.lists).toBe(lists + 1);
  await waitFor(() => expect(screen.getByTestId('pdm-doc-edit-form')).toHaveTextContent('v6'));
  expect(screen.queryByText(TEXT.ko.done)).not.toBeInTheDocument();
});
