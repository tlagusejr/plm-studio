import { afterEach, describe, expect, it } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PdmPageResponse } from '../../src/api/types';
import { usePdmPagedList } from '../../src/features/pdm/common/usePdmPagedList';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { enMessages } from '../../src/i18n/en';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiError, Controlled, renderScoped } from '../hooks/hookHarness';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders } from './testUtils';

const SIZE = 50;

afterEach(() => window.localStorage.removeItem(LOCALE_STORAGE_KEY));

function pageOf(page: number, totalItems: number, scopeVersion = 5, prefix = 'i'): PdmPageResponse<string> {
  const count = Math.max(0, Math.min(SIZE, totalItems - page * SIZE));
  return {
    scopeVersion,
    items: Array.from({ length: count }, (_, i) => `${prefix}${page * SIZE + i}`),
    page,
    size: SIZE,
    totalItems,
    totalPages: Math.ceil(totalItems / SIZE),
  };
}

async function setup() {
  const api = new Controlled<PdmPageResponse<string>>();
  const pages: number[] = [];
  const view = await renderScoped(
    (p: { scopeId: string; listId: string }) =>
      usePdmPagedList<string>({
        ...p,
        load: (page, ctx) => {
          pages.push(page);
          return api.request(ctx);
        },
      }),
    { scopeId: 's1', listId: 'parts:' },
  );
  const last = () => api.calls[api.calls.length - 1];
  const go = (page: number) => act(async () => view.current.paging.goTo(page));
  return { api, pages, view, last, go };
}

describe('usePdmPagedList', () => {
  it('requests one page at a time and never joins pages', async () => {
    const { pages, view, last, go } = await setup();
    await last().resolve(pageOf(0, 120));
    await go(1);
    expect(pages.at(-1)).toBe(1);
    expect(view.current.query.data).toBeNull();
    expect(view.current.paging).toMatchObject({ loading: true, info: { totalItems: 120 } });
    await last().resolve(pageOf(1, 120));
    expect(view.current.query.data?.items).toHaveLength(SIZE);
    expect(view.current.query.data?.items[0]).toBe('i50');
    expect(view.current.paging.changed).toBe(false);
  });

  it('flags a version change between pages and shows only the new page', async () => {
    const { view, last, go } = await setup();
    await last().resolve(pageOf(0, 120, 5, 'old'));
    await go(1);
    await last().resolve(pageOf(1, 121, 6, 'new'));
    expect(view.current.paging.changed).toBe(true);
    expect(view.current.query.data?.items.every((item) => item.startsWith('new'))).toBe(true);
    await go(0);
    await last().resolve(pageOf(0, 121, 6, 'new'));
    expect(view.current.paging.changed).toBe(false);
  });

  it('moves to the last remaining page when the current one disappears', async () => {
    const { pages, view, last, go } = await setup();
    await last().resolve(pageOf(0, 120));
    await go(2);
    await last().resolve(pageOf(2, 60, 6));
    expect(pages.at(-1)).toBe(1);
    expect(view.current.query.status).toBe('loading');
    await last().resolve(pageOf(1, 60, 6));
    expect(view.current.query.data?.items).toHaveLength(10);
    expect(view.current.paging).toMatchObject({ changed: true, info: { page: 1, totalPages: 2 } });
  });

  it('returns to the first page for a new search and ignores the late page of the old one', async () => {
    const { pages, view, last, go } = await setup();
    await last().resolve(pageOf(0, 120));
    await go(1);
    const late = last();
    await view.show({ scopeId: 's1', listId: 'parts:x' });
    expect(late.ctx.signal?.aborted).toBe(true);
    expect(pages.at(-1)).toBe(0);
    expect(view.current.paging.info).toBeNull();
    await last().resolve(pageOf(0, 3, 5, 'x'));
    await late.resolve(pageOf(1, 120));
    expect(view.current.query.data?.items).toEqual(['x0', 'x1', 'x2']);
  });

  it('drops items and counts of the previous user in the same render', async () => {
    const { pages, view, last, go } = await setup();
    await last().resolve(pageOf(0, 120));
    await go(1);
    const late = last();
    await view.switchUser('qa');
    await late.resolve(pageOf(1, 120));
    const frames = view.frames.filter((frame) => frame.login === 'qa');
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.result.query.data === null && frame.result.paging.info === null)).toBe(true);
    expect(pages.at(-1)).toBe(0);
    expect(last().ctx.demoUser).toBe('qa');
  });

  it('keeps the requested page after a failure, retries it, and hides counts once access is denied', async () => {
    const { pages, view, last, go } = await setup();
    await last().resolve(pageOf(0, 120));
    await go(1);
    await last().reject(apiError(500, 'INTERNAL_ERROR'));
    expect(view.current.paging).toMatchObject({ failed: true, info: { page: 1 } });
    await act(async () => void view.current.query.reload());
    expect(pages.at(-1)).toBe(1);
    await last().reject(apiError(403, 'FORBIDDEN'));
    expect(view.current.paging.info).toBeNull();
  });
});

const BASE = '/api/v1/pdm/scopes/scope-1';
const revision = makeRevision();
const item = (index: number) => ({
  ...makePart({ id: `item-${index}`, number: `N-${index}`, name: `이름 ${index}`, revision }),
  title: `이름 ${index}`,
  file: null,
  checkout: null,
});

const CASES = [
  { name: '품목', Page: PdmPartsPage, kind: 'parts', param: 'part', row: 'pdm-part-row-', field: 'pdm-part-edit-name' },
  { name: '문서', Page: PdmDocumentsPage, kind: 'documents', param: 'doc', row: 'pdm-doc-row-', field: 'pdm-doc-edit-title' },
];

/** 이동 단추는 행보다 한 번 늦게 그려진다. 보이고 누를 수 있을 때까지 기다린다. */
const readyNext = () =>
  waitFor(() => {
    const next = screen.getByTestId('pdm-list-next');
    expect(next).not.toHaveAttribute('aria-disabled');
    return next;
  });

describe.each(CASES)('$name 목록 쪽 이동', ({ Page, kind, param, row, field }) => {
  function open(options: { total?: number; query?: string; legacy?: boolean } = {}) {
    const { total = 120, query = '', legacy = false } = options;
    const state = { version: 5, fail: false };
    const lists: URLSearchParams[] = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
      if (req.pathname === `${BASE}/${kind}`) {
        lists.push(req.params);
        if (state.fail) return apiErrorResponse(500, 'INTERNAL_ERROR', '목록 실패');
        const all = Array.from({ length: total }, (_, i) => item(i));
        if (legacy) return jsonResponse({ scopeVersion: state.version, items: all });
        const page = Number(req.params.get('page'));
        const size = Number(req.params.get('size'));
        return jsonResponse({
          scopeVersion: state.version,
          items: all.slice(page * size, (page + 1) * size),
          page,
          size,
          totalItems: total,
          totalPages: Math.ceil(total / size),
        });
      }
      const match = new RegExp(`^${BASE}/${kind}/item-(\\d+)(/.*)?$`).exec(req.pathname);
      if (match?.[2]) return jsonResponse({ scopeVersion: state.version, items: [] });
      if (match) return jsonResponse({ scopeVersion: state.version, item: item(Number(match[1])) });
      return undefined;
    });
    renderWithProviders(<Page />, { entries: [`/pdm/${kind}?scope=scope-1${query}`], login: 'pm' });
    return { state, lists, user: userEvent.setup() };
  }

  it('쪽만 요청하고 이전·다음과 건수를 보여 주며 단추의 초점을 지킨다', async () => {
    const { lists, user } = open();
    await screen.findByTestId(`${row}item-0`);
    await waitFor(() => expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('총 120건 중 1–50 · 1 / 3쪽'));
    expect(screen.getByTestId('pdm-list-previous')).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByTestId('pdm-list-next'));
    await screen.findByTestId(`${row}item-50`);
    expect(screen.queryByTestId(`${row}item-0`)).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-list-next')).toHaveFocus();
    expect(lists.every((params) => params.has('page') && params.has('size'))).toBe(true);
  });

  it('첫 쪽에 없는 항목의 링크도 상세를 열고 목록에 없음을 알린다', async () => {
    open({ query: `&${param}=item-110` });
    expect(await screen.findByTestId(field)).toHaveValue('이름 110');
    expect(await screen.findByTestId('pdm-list-selected-elsewhere')).toBeInTheDocument();
  });

  it('초안을 편집하는 중에도 묻지 않고 쪽을 옮기며 초안을 지킨다', async () => {
    const { user } = open({ query: `&${param}=item-0` });
    await user.type(await screen.findByTestId(field), ' 수정');
    await user.click(await readyNext());
    await screen.findByTestId(`${row}item-50`);
    expect(screen.getByTestId(field)).toHaveValue('이름 0 수정');
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
  });

  it('쪽을 불러오지 못하면 빈 목록이라고 하지 않고 같은 쪽을 다시 시도하게 한다', async () => {
    const { state, lists, user } = open();
    await screen.findByTestId(`${row}item-0`);
    const next = await readyNext();
    state.fail = true;
    await user.click(next);
    expect(await screen.findByText('목록 실패')).toBeInTheDocument();
    expect(screen.queryByText(/^등록된 .* 없습니다\.$/)).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('2 / 3쪽');
    expect(lists.at(-1)?.get('page')).toBe('1');
  });

  it('쪽 정보가 없는 이전 서버의 전체 목록은 자르지 않고 모두 보여 준다', async () => {
    open({ legacy: true });
    await screen.findByTestId(`${row}item-119`);
    await waitFor(() => expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('총 120건 중 1–120'));
    expect(screen.queryByTestId('pdm-list-next')).not.toBeInTheDocument();
  });

  it('영어 화면에서는 영어로 안내한다', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    open();
    await waitFor(() => expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('1–50 of 120 · Page 1 of 3'));
    expect(screen.getByTestId('pdm-list-next')).toHaveTextContent(enMessages['pdmList.next']);
  });
});
