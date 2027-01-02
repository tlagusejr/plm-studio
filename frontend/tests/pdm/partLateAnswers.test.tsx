import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PartAttachment } from '../../src/api/types';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** 품목의 쓰기와 그 뒤의 조회. 늦은 답과 실패한 조회가 화면에 옛 상태를 최신처럼 남기지 않아야 한다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const FILE = { fileName: 'a.pdf', sizeBytes: 9, sha256: 'a'.repeat(64), mimeType: 'application/pdf' };
const attachment = (n: number): PartAttachment => ({
  id: `att-${n}`, partRevisionId: 'rev-1', documentId: `doc-${n}`, documentNumber: `DOC-00${n}`, documentTitle: `도면 ${n}`,
  documentRevision: makeRevision({ revisionId: `doc-rev-${n}` }), file: FILE, linkedBy: 'u-pm', linkedAt: '2026-12-23T00:00:00Z',
});

async function open(count = 2) {
  const state = {
    version: 5,
    attachments: Array.from({ length: count }, (_, i) => attachment(i + 1)),
    /** 첨부 목록 조회의 실패 상태. 0이면 성공한다. */
    listFailure: 0,
    detailFailure: 0,
    write: null as Promise<void> | null,
  };
  const calls = { writes: [] as string[], lists: 0, details: [] as string[] };
  const parts = [1, 2].map((n) => makePart({
    id: `part-${n}`, number: `P-100${n}`, name: `품목 ${n}`, revision: makeRevision({ revisionId: `rev-${n}` }),
  }));
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.method !== 'GET') {
      calls.writes.push(`${req.method} ${req.pathname.slice(BASE.length)} ${req.ifMatch}`);
      await state.write;
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      state.version += 1;
      if (req.method === 'DELETE') state.attachments = state.attachments.filter((item) => !req.pathname.endsWith(item.id));
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: req.method === 'DELETE' ? { id: 'att-1' } : parts[0] });
    }
    if (req.pathname === `${BASE}/parts`) return reply({ items: parts });
    const part = parts.find((item) => req.pathname.startsWith(`${BASE}/parts/${item.id}`));
    if (part && req.pathname.endsWith(part.id)) {
      calls.details.push(part.id);
      return state.detailFailure ? apiErrorResponse(state.detailFailure, 'UNAVAILABLE', '상세 조회 실패') : reply({ item: part });
    }
    if (part && req.pathname.endsWith('/attachments')) {
      calls.lists += 1;
      return state.listFailure
        ? apiErrorResponse(state.listFailure, 'UNAVAILABLE', '첨부 조회 실패')
        : reply({ items: part.id === 'part-1' ? state.attachments : [] });
    }
    if (part && req.pathname.endsWith('/revisions')) return reply({ items: [part.revision] });
    if (req.pathname === `${BASE}/documents`) {
      return reply({ items: [{
        id: 'doc-9', number: 'DOC-009', title: '새 도면', ownerId: 'u-pm', revision: makeRevision({ revisionId: 'doc-rev-9' }),
        latestRevisionId: 'doc-rev-9', file: FILE, checkout: null,
      }] });
    }
    if (req.pathname === `${BASE}/documents/doc-9/revisions`) {
      return reply({ items: [{ revision: makeRevision({ revisionId: 'doc-rev-9' }), file: FILE }] });
    }
    return undefined;
  });
  renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1&part=part-1'] });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-part-attachments-open'));
  await screen.findByTestId(count ? 'pdm-part-attachment-att-1' : 'pdm-part-attachment-link-form');
  const hold = () => {
    let release!: () => void;
    state.write = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state.write = null; release(); });
  };
  return { state, calls, user, hold };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

describe('다른 품목으로 옮긴 뒤 늦게 저장된 쓰기', () => {
  const send = {
    '새 반복': async ({ user }: Awaited<ReturnType<typeof open>>) => {
      await user.click(screen.getByTestId('pdm-part-new-iteration-btn'));
      await user.click(screen.getByTestId('pdm-part-revision-confirm'));
      await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    },
    '첨부 해제': async ({ user }: Awaited<ReturnType<typeof open>>) => {
      await user.click(screen.getByTestId('pdm-part-attachment-unlink-att-1'));
    },
    '첨부 연결': async ({ user }: Awaited<ReturnType<typeof open>>) => {
      const form = within(screen.getByTestId('pdm-part-attachment-link-form'));
      await form.findByRole('option', { name: /DOC-009/ });
      await user.selectOptions(form.getByTestId('pdm-part-attachment-document'), 'doc-9');
      await form.findByRole('option', { name: /a\.pdf/ });
      await user.selectOptions(form.getByTestId('pdm-part-attachment-revision'), 'doc-rev-9');
      await user.click(form.getByTestId('pdm-part-attachment-link-btn'));
    },
  };

  it.each(Object.keys(send) as (keyof typeof send)[])('%s 뒤에도 지금 품목을 새 버전으로 저장할 수 있다', async (kind) => {
    const page = await open();
    const { state, calls, user, hold } = page;
    const release = hold();
    await send[kind](page);
    await waitFor(() => expect(calls.writes).toHaveLength(1));
    await user.click(screen.getByTestId('pdm-part-row-part-2'));
    await waitFor(() => expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('품목 2'));
    await quiet();
    const before = calls.details.length;
    await release();
    await waitFor(() => expect(calls.details.slice(before)).toEqual(['part-2']));
    await waitFor(() => expect(screen.getByTestId('pdm-part-edit-form')).toHaveTextContent('기준 v6'));
    await user.type(screen.getByTestId('pdm-part-edit-name'), ' 수정');
    await user.click(screen.getByTestId('pdm-part-save-btn'));
    await waitFor(() => expect(state.version).toBe(7));
    expect(calls.writes[1]).toBe('PUT /parts/part-2 "6"');
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  });
});

describe('첨부를 해제한 뒤 목록을 읽지 못하면', () => {
  it.each([2, 1])('첨부 %i건 중 하나를 해제했다고 알리고 다시 읽을 때까지 지운 첨부를 보이지 않는다', async (count) => {
    const { state, calls, user } = await open(count);
    state.listFailure = 503;
    screen.getByTestId('pdm-part-attachment-unlink-att-1').focus();
    await user.keyboard('{Enter}');
    const notice = await screen.findByTestId('pdm-part-attachment-removed-unread');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('첨부 연결을 해제했지만 최신 첨부 목록을 불러오지 못했습니다.');
    expect(screen.queryByTestId('pdm-part-attachment-att-1')).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('pdm-part-attachment-att-2')).toHaveLength(count - 1);
    // 읽기 전에는 첨부가 없다고도 하지 않는다.
    expect(screen.queryByText('첨부한 PDF가 없습니다.')).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    await user.keyboard('{Enter}');
    await quiet();

    // 다시 실패해도 안내와 단추의 초점이 남는다.
    const retry = within(notice).getByRole('button', { name: '첨부 다시 불러오기' });
    retry.focus();
    let lists = calls.lists;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(calls.lists).toBe(lists + 1));
    await quiet();
    expect(screen.getByTestId('pdm-part-attachment-removed-unread')).toBeInTheDocument();
    expect(retry).toHaveFocus();
    expect(screen.queryByTestId('pdm-part-attachment-att-1')).not.toBeInTheDocument();

    state.listFailure = 0;
    lists = calls.lists;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('pdm-part-attachment-removed-unread')).not.toBeInTheDocument());
    expect(calls.lists).toBe(lists + 1);
    expect(screen.getByTestId('pdm-part-attachments')).toHaveFocus();
    if (count === 1) expect(screen.getByText('첨부한 PDF가 없습니다.')).toBeInTheDocument();
    else expect(screen.getByTestId('pdm-part-attachment-unlink-att-2')).toBeEnabled();
    expect(calls.writes).toEqual(['DELETE /parts/part-1/revisions/rev-1/attachments/att-1 "5"']);
  });

  it('다시 불러오기 단추에서 누른 채인 Enter는 다시 읽지 않는다', async () => {
    const { state, user } = await open();
    state.listFailure = 503;
    await user.click(screen.getByTestId('pdm-part-attachment-unlink-att-1'));
    const retry = await screen.findByTestId('pdm-part-attachment-removed-retry');
    expect(fireEvent.keyDown(retry, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(retry, { key: 'Enter' })).toBe(true);
  });

  it('해제가 거절되면 첨부를 그대로 두고 해제했다고 하지 않는다', async () => {
    const { state, user } = await open();
    state.version = 6;
    state.listFailure = 503;
    await user.click(screen.getByTestId('pdm-part-attachment-unlink-att-1'));
    expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
    await quiet();
    expect(screen.getByTestId('pdm-part-attachment-att-1')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-part-attachment-removed-unread')).not.toBeInTheDocument();
  });
});

describe('문서를 연결한 뒤 목록을 읽지 못하면', () => {
  it.each([1, 0])('첨부 %i건이 있던 목록에서 연결했다고 알리고 다시 읽게 한다', async (count) => {
    const { state, calls, user } = await open(count);
    const form = within(screen.getByTestId('pdm-part-attachment-link-form'));
    await form.findByRole('option', { name: /DOC-009/ });
    await user.selectOptions(form.getByTestId('pdm-part-attachment-document'), 'doc-9');
    await form.findByRole('option', { name: /a\.pdf/ });
    await user.selectOptions(form.getByTestId('pdm-part-attachment-revision'), 'doc-rev-9');
    state.listFailure = 503;
    await user.click(form.getByTestId('pdm-part-attachment-link-btn'));
    const notice = await screen.findByTestId('pdm-part-attachment-linked-unread');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('문서를 연결했지만 최신 첨부 목록을 불러오지 못했습니다.');
    expect(screen.queryAllByTestId('pdm-part-attachment-att-1')).toHaveLength(count);
    // 방금 연결한 것이 있으므로 첨부가 없다고 하지 않는다.
    expect(screen.queryByText('첨부한 PDF가 없습니다.')).not.toBeInTheDocument();
    expect(form.getByTestId('pdm-part-attachment-link-btn')).toBeDisabled();

    state.listFailure = 0;
    state.attachments = [...state.attachments, attachment(9)];
    await user.click(within(notice).getByRole('button', { name: '첨부 다시 불러오기' }));
    expect(await screen.findByTestId('pdm-part-attachment-att-9')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-part-attachment-linked-unread')).not.toBeInTheDocument();
    expect(calls.writes).toEqual(['POST /parts/part-1/revisions/rev-1/attachments "5"']);
  });

  it('연결이 거절되면 연결했다고 하지 않는다', async () => {
    const { state, user } = await open(1);
    const form = within(screen.getByTestId('pdm-part-attachment-link-form'));
    await form.findByRole('option', { name: /DOC-009/ });
    await user.selectOptions(form.getByTestId('pdm-part-attachment-document'), 'doc-9');
    await form.findByRole('option', { name: /a\.pdf/ });
    await user.selectOptions(form.getByTestId('pdm-part-attachment-revision'), 'doc-rev-9');
    state.version = 6;
    state.listFailure = 503;
    await user.click(form.getByTestId('pdm-part-attachment-link-btn'));
    expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
    await quiet();
    expect(screen.queryByTestId('pdm-part-attachment-linked-unread')).not.toBeInTheDocument();
  });
});
