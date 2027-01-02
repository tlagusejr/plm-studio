import React from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { PdmPageResponse } from '../../src/api/types';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { usePdmPagedList } from '../../src/features/pdm/common/usePdmPagedList';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { Controlled, renderScoped } from '../hooks/hookHarness';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makePart, makeRevision, makeScope,
  makeTreeNode, renderWithProviders, type MockRequest,
} from './testUtils';

/** Exact-page retry after a transient failure, and pager state that always belongs to the rows on screen. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const SIZE = 50;
afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

const entity = (index: number) => ({
  ...makePart({ id: `item-${index}`, number: `N-${index}`, name: `이름 ${index}`, revision: makeRevision() }),
  title: `이름 ${index}`, file: null, checkout: null,
});
const bom = (index: number) => makeBomDetail({ id: `item-${index}`, rootPartNumber: `N-${index}`, rootPartName: `이름 ${index}` });
const LISTS = [
  { kind: 'parts', Page: PdmPartsPage, row: 'pdm-part-row-', field: 'pdm-part-edit-name', param: 'part', list: '품목 목록' },
  { kind: 'documents', Page: PdmDocumentsPage, row: 'pdm-doc-row-', field: 'pdm-doc-edit-title', param: 'doc', list: '문서 목록' },
  { kind: 'boms', Page: PdmBomPage, row: 'pdm-bom-row-', field: null, param: 'bom', list: 'BOM 목록' },
];

function open({ kind, Page }: (typeof LISTS)[number], query = '', onCommit?: () => void) {
  const state = { total: 120, version: 5, fail: 0, gate: null as Promise<void> | null };
  const lists: URLSearchParams[] = [];
  const writes: MockRequest[] = [];
  installMockFetch(async (req) => {
    if (req.method !== 'GET') writes.push(req);
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/${kind}`) {
      lists.push(req.params);
      await state.gate;
      if (state.fail) return apiErrorResponse(state.fail, state.fail === 400 ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR', '목록 실패');
      const page = Number(req.params.get('page'));
      const all = Array.from({ length: state.total }, (_, i) => (kind === 'boms' ? bom(i) : entity(i)));
      return reply({ items: all.slice(page * SIZE, (page + 1) * SIZE), page, size: SIZE, totalItems: state.total, totalPages: Math.ceil(state.total / SIZE) });
    }
    const match = new RegExp(`^${BASE}/${kind}/item-(\\d+)(/.*)?$`).exec(req.pathname);
    if (match?.[2] === '/tree') return reply({ item: makeBomTree({ bomId: `item-${match[1]}`, nodes: [makeTreeNode()] }) });
    if (match?.[2]) return reply({ items: [] });
    if (match) return reply({ item: kind === 'boms' ? bom(Number(match[1])) : entity(Number(match[1])) });
    if (req.pathname === `${BASE}/parts/part-root`) return reply({ item: makePart({ id: 'part-root' }) });
    return undefined;
  });
  const entries = [`/pdm/${kind}?scope=scope-1${query}`];
  renderWithProviders(
    onCommit ? <React.Profiler id="page" onRender={onCommit}><Page /></React.Profiler> : <Page />, { entries, login: 'pm' },
  );
  return { state, lists, writes, user: userEvent.setup() };
}

const readyNext = () => waitFor(() => {
  const next = screen.getByTestId('pdm-list-next');
  expect(next).not.toHaveAttribute('aria-disabled');
  return next;
});

describe.each(LISTS)('$kind page retry', (target) => {
  const { row, field, param, list, kind } = target;
  const first = kind === 'boms' ? '' : `&${param}=item-0`;

  it.each([['ko', '이 쪽 다시 시도'], ['en', 'Retry this page']])('reads the same page again in %s', async (locale, label) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    const { state, lists, writes, user } = open(target, first);
    await screen.findByTestId(`${row}item-0`);
    if (field) await user.type(await screen.findByTestId(field), ' 수정');
    const next = await readyNext();
    state.fail = 500;
    await user.click(next);
    await screen.findByText('목록 실패');

    const retry = await screen.findByRole('button', { name: label });
    expect(retry.closest('[lang]')).toHaveAttribute('lang', locale);
    const before = lists.length;
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(lists).toHaveLength(before + 1));
    expect(lists.at(-1)!.toString()).toBe(lists.at(-2)!.toString());
    expect(lists.at(-1)!.get('page')).toBe('1');
    await screen.findByText('목록 실패');
    expect(screen.getByRole('button', { name: label })).toHaveFocus();

    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    state.fail = 0;
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(lists).toHaveLength(before + 2));
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'true');
    state.gate = null;
    await act(async () => release());
    expect(await screen.findByTestId(`${row}item-50`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${row}item-0`)).toBeNull();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(screen.getByRole('region', { name: list })).toHaveFocus();
    expect(lists.at(-1)!.get('page')).toBe('1');
    if (field) expect(screen.getByTestId(field)).toHaveValue('이름 0 수정');
    expect(writes).toEqual([]);
  });

  it('retries a failed first page and leaves focus where the user moved it', async () => {
    const { state, lists, user } = open(target);
    state.fail = 503;
    await user.click(await screen.findByTestId('pdm-scope-refresh-btn'));
    const retry = await screen.findByTestId('pdm-list-retry');
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    state.fail = 0;
    await user.click(retry);
    const refresh = screen.getByTestId('pdm-scope-refresh-btn');
    refresh.focus();
    state.gate = null;
    await act(async () => release());
    await screen.findByTestId(`${row}item-0`);
    expect(refresh).toHaveFocus();
    expect(lists.every((params) => params.get('page') === '0')).toBe(true);
  });

  it('does not offer the retry for a rejected request', async () => {
    const { state, user } = open(target);
    await screen.findByTestId(`${row}item-0`);
    const next = await readyNext();
    state.fail = 400;
    await user.click(next);
    await screen.findByText('목록 실패');
    expect(screen.queryByTestId('pdm-list-retry')).toBeNull();
  });

  it.each([
    [60, '총 60건 중 51–60 · 2 / 2쪽', true],
    [170, '총 170건 중 51–100 · 2 / 4쪽', false],
  ])('commits the new rows only with their own count when the total becomes %d', async (total, summary, atEnd) => {
    const commits: Array<{ count: string | null; atEnd: boolean }> = [];
    const { state, lists, user } = open(target, '', () => {
      if (!screen.queryByTestId(`${row}item-50`)) return;
      commits.push({
        count: screen.queryByTestId('pdm-list-count')?.textContent ?? null,
        atEnd: screen.queryByTestId('pdm-list-next')?.getAttribute('aria-disabled') === 'true',
      });
    });
    await screen.findByTestId(`${row}item-0`);
    const next = await readyNext();
    state.total = total;
    state.version = 6;
    await user.click(next);
    await screen.findByTestId(`${row}item-50`);
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.filter((commit) => commit.count !== summary || commit.atEnd !== atEnd)).toEqual([]);
    expect(screen.getByTestId('pdm-list-next')).toHaveFocus();
    expect(screen.getByTestId('pdm-list-changed')).toBeInTheDocument();
    if (atEnd) {
      await user.click(screen.getByTestId('pdm-list-next'));
      expect(lists.map((params) => params.get('page'))).not.toContain('2');
    }
  });
});

describe('usePdmPagedList pager state', () => {
  const pageOf = (page: number, totalItems: number, scopeVersion = 5): PdmPageResponse<string> => ({
    scopeVersion, page, size: SIZE, totalItems, totalPages: Math.ceil(totalItems / SIZE),
    items: Array.from({ length: Math.max(0, Math.min(SIZE, totalItems - page * SIZE)) }, (_, i) => `i${page * SIZE + i}`),
  });

  it('never leaves a rendered Next that can request a page past the new end', async () => {
    const api = new Controlled<PdmPageResponse<string>>();
    const pages: number[] = [];
    const view = await renderScoped((p: { scopeId: string; listId: string }) => usePdmPagedList<string>({
      ...p, load: (page, ctx) => { pages.push(page); return api.request(ctx); },
    }), { scopeId: 's1', listId: 'parts:' });
    await api.calls.at(-1)!.resolve(pageOf(0, 120));
    await act(async () => view.current.paging.goTo(1));
    const start = view.frames.length;
    await api.calls.at(-1)!.resolve(pageOf(1, 60, 6));
    const shown = view.frames.slice(start).map((frame) => frame.result).filter((result) => result.query.data !== null);
    expect(shown.length).toBeGreaterThan(0);
    for (const { query, paging } of shown) {
      expect(paging.info).toMatchObject({ page: query.data!.page, totalItems: query.data!.totalItems, totalPages: query.data!.totalPages });
    }
    await act(async () => shown[0].paging.goTo(2));
    expect(pages).not.toContain(2);
    expect(view.current.query.data?.items).toHaveLength(10);
  });
});

it('ECO list refresh already retries the same slice', async () => {
  const state = { fail: false };
  const lists: Array<string | null> = [];
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname !== `${BASE}/ecos`) return undefined;
    const after = req.params.get('after') ?? '';
    lists.push(after);
    if (state.fail) return apiErrorResponse(500, 'INTERNAL_ERROR', '목록 실패');
    const all = Array.from({ length: 60 }, (_, i) => ({
      id: `eco-${i}`, number: `ECO-${String(i).padStart(3, '0')}`, title: `변경 ${i}`, reason: null, ownerId: 'u-pm',
      status: 'DRAFT', items: [], lastApprovalId: null, ecnId: null, ecrId: null,
    })).filter((eco) => eco.number > after);
    return jsonResponse({ scopeVersion: 5, items: all.slice(0, SIZE), hasNext: all.length > SIZE });
  });
  renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1'], login: 'pm' });
  await screen.findByTestId('pdm-eco-row-eco-0');
  const next = await readyNext();
  state.fail = true;
  await userEvent.click(next);
  await screen.findByText('목록 실패');
  state.fail = false;
  await userEvent.click(screen.getByTestId('pdm-eco-list-refresh'));
  await screen.findByTestId('pdm-eco-row-eco-50');
  expect(lists.slice(-2)).toEqual(['ECO-049', 'ECO-049']);
});
