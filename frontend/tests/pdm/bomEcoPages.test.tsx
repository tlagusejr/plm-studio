import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BomSummary, Eco } from '../../src/api/types';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makePart,
  makeScope, makeTreeNode, renderWithProviders, typeAndCheckSearchDelay,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const TOTAL = 120;
const bomOf = (index: number) => makeBomDetail({ id: `bom-${index}`, rootPartNumber: `N-${index}`, rootPartName: `이름 ${index}` });
const numberOf = (index: number) => `ECO-${String(index).padStart(3, '0')}`;
const ecoOf = (index: number): Eco => ({
  id: `eco-${index}`, number: numberOf(index), title: `변경 ${index}`, reason: null, ownerId: 'u-pm',
  status: 'DRAFT', items: [], lastApprovalId: null, ecnId: null, ecrId: null,
});

function open(kind: 'boms' | 'ecos', query = '', legacy = false) {
  const state = { version: 5, owner: 'u-pm', fail: false };
  const lists: URLSearchParams[] = [];
  const details: string[] = [];
  const bom = (index: number) => ({ ...bomOf(index), ownerId: index === 110 ? state.owner : 'u-pm' });
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    if (req.pathname === `${BASE}/${kind}`) {
      lists.push(req.params);
      if (state.fail) return apiErrorResponse(500, 'INTERNAL_ERROR', '목록 실패');
      const rows: Array<BomSummary | Eco> = Array.from({ length: TOTAL }, (_, i) => (kind === 'boms' ? bom(i) : ecoOf(i)));
      if (legacy) return jsonResponse({ scopeVersion: state.version, items: rows });
      if (kind === 'ecos') {
        const after = req.params.get('after') ?? '';
        const left = (rows as Eco[]).filter((row) => row.number > after);
        const size = Number(req.params.get('size'));
        return jsonResponse({ scopeVersion: state.version, items: left.slice(0, size), hasNext: left.length > size });
      }
      const q = req.params.get('q')?.toLowerCase() ?? '';
      const found = q ? rows.filter((row) => JSON.stringify(row).toLowerCase().includes(`"${q}"`)) : rows;
      const page = Number(req.params.get('page'));
      const size = Number(req.params.get('size'));
      return jsonResponse({
        scopeVersion: state.version,
        items: found.slice(page * size, (page + 1) * size),
        page, size, totalItems: found.length, totalPages: Math.ceil(found.length / size),
      });
    }
    const match = new RegExp(`^${BASE}/${kind}/(?:bom|eco)-(\\d+)(/.*)?$`).exec(req.pathname);
    if (match) {
      const index = Number(match[1]);
      const reply = (item: unknown) => jsonResponse({ scopeVersion: state.version, item });
      if (match[2] === '/revisions') return jsonResponse({ scopeVersion: state.version, items: [bom(index).revision] });
      if (match[2] === '/tree') return reply(makeBomTree({ bomId: `bom-${index}`, nodes: [makeTreeNode()] }));
      if (match[2]) return undefined;
      details.push(`${kind}-${index}`);
      return reply(kind === 'boms' ? bom(index) : ecoOf(index));
    }
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion: state.version, item: makePart({ id: 'part-root' }) });
    return undefined;
  });
  const Page = kind === 'boms' ? PdmBomPage : PdmEcoPage;
  renderWithProviders(<Page />, { entries: [`/pdm?scope=scope-1${query}`], login: 'pm' });
  return { state, lists, details, user: userEvent.setup() };
}

/** 이동 단추는 행보다 한 번 늦게 그려진다. 보이고 누를 수 있을 때까지 기다린다. */
const readyNext = () =>
  waitFor(() => {
    const next = screen.getByTestId('pdm-list-next');
    expect(next).not.toHaveAttribute('aria-disabled');
    return next;
  });

describe.each([
  { kind: 'boms' as const, row: 'pdm-bom-row-bom-', range: '총 120건 중 1–50 · 1 / 3쪽', failed: '2 / 3쪽' },
  { kind: 'ecos' as const, row: 'pdm-eco-row-eco-', range: '1–50번째', failed: '2쪽' },
])('$kind 목록 쪽 이동', ({ kind, row, range, failed }) => {
  it('한 쪽만 요청하고 다음 쪽으로 옮기며 단추의 초점을 지킨다', async () => {
    const { lists, user } = open(kind);
    await screen.findByTestId(`${row}0`);
    await waitFor(() => expect(screen.getByTestId('pdm-list-count')).toHaveTextContent(range));
    await user.click(screen.getByTestId('pdm-list-next'));
    await screen.findByTestId(`${row}50`);
    expect(screen.queryByTestId(`${row}0`)).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-list-next')).toHaveFocus();
    expect(lists.every((params) => params.get('size') === '50')).toBe(true);
  });

  it('쪽을 불러오지 못하면 등록된 것이 없다고 하지 않는다', async () => {
    const { state, user } = open(kind);
    await screen.findByTestId(`${row}0`);
    const next = await readyNext();
    state.fail = true;
    await user.click(next);
    await screen.findByText('목록 실패');
    expect(screen.queryByText(/등록된 (BOM|ECO)/)).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-list-count')).toHaveTextContent(failed);
  });

  it('이전 서버의 전체 목록은 자르지 않는다', async () => {
    open(kind, '', true);
    await screen.findByTestId(`${row}119`);
    // 위치 표시가 나온 뒤라야 단추가 없다는 확인이 뜻을 가진다.
    await screen.findByTestId('pdm-list-count');
    expect(screen.queryByTestId('pdm-list-next')).not.toBeInTheDocument();
  });
});

it('첫 쪽에 없는 ECO 링크도 상세를 연다', async () => {
  const { details } = open('ecos', '&eco=eco-110');
  expect(await screen.findByTestId('pdm-list-selected-elsewhere')).toBeInTheDocument();
  await waitFor(() => expect(details).toContain('ecos-110'));
});

describe('건수를 세지 않는 ECO 목록', () => {
  const positions = (lists: URLSearchParams[]) => lists.map((params) => params.get('after'));

  it('보이는 마지막 번호로 다음을 잇고 이전과 처음은 기억한 위치로 돌아간다', async () => {
    const { lists, user } = open('ecos');
    await screen.findByTestId('pdm-eco-row-eco-0');
    expect(await screen.findByTestId('pdm-list-pager')).not.toHaveTextContent('120');
    await user.click(screen.getByTestId('pdm-list-next'));
    await screen.findByTestId('pdm-eco-row-eco-50');
    await user.click(screen.getByTestId('pdm-list-next'));
    await screen.findByTestId('pdm-eco-row-eco-119');
    expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('101–120번째');
    expect(screen.getByTestId('pdm-list-next')).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByTestId('pdm-list-previous'));
    await screen.findByTestId('pdm-eco-row-eco-50');
    await user.click(screen.getByTestId('pdm-list-first'));
    await screen.findByTestId('pdm-eco-row-eco-0');
    expect(positions(lists).slice(-5)).toEqual(['', numberOf(49), numberOf(99), numberOf(49), '']);
    expect(lists.every((params) => !params.has('page'))).toBe(true);
  });

  it('이동 중 범위 버전이 바뀌면 섞지 않고 처음으로 돌아가며 선택과 편집은 지킨다', async () => {
    const { state, lists, user } = open('ecos', '&eco=eco-3');
    await screen.findByTestId('pdm-eco-row-eco-0');
    const title = await screen.findByTestId('pdm-eco-edit-title');
    await user.type(title, ' 수정');
    const edited = (title as HTMLInputElement).value;
    const next = await readyNext();
    state.version = 6;
    await user.click(next);
    expect(await screen.findByTestId('pdm-list-changed')).toBeInTheDocument();
    expect(await screen.findByTestId('pdm-eco-row-eco-0')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-eco-row-eco-50')).not.toBeInTheDocument();
    expect(positions(lists).slice(-2)).toEqual([numberOf(49), '']);
    expect(screen.getByTestId('pdm-list-next')).toHaveFocus();
    expect(screen.getByTestId('pdm-eco-edit-title')).toHaveValue(edited);
  });
});

describe('BOM 검색과 다른 쪽의 선택', () => {
  it('찾을 수 있는 값으로 BOM ID도 안내하고 실제로 ID로 찾는다', async () => {
    const { user } = open('boms');
    await screen.findByTestId('pdm-bom-row-bom-0');
    const filter = screen.getByRole('textbox', { name: /BOM ID/ });
    expect(filter).toHaveAttribute('placeholder', expect.stringContaining('BOM ID'));
    await user.type(filter, 'bom-115');
    expect(await screen.findByTestId('pdm-bom-row-bom-115')).toBeInTheDocument();
    await user.clear(filter);
    await user.type(filter, '없는 BOM');
    expect(await screen.findByText(/다른 .*BOM ID.*찾아보세요/)).toBeInTheDocument();
  });

  it('필터는 입력이 멈춘 뒤 모든 쪽에서 찾도록 서버에 한 번 묻는다', async () => {
    const { lists, user } = open('boms');
    await screen.findByTestId('pdm-bom-row-bom-0');
    await user.click(await readyNext());
    await screen.findByTestId('pdm-bom-row-bom-50');
    const filter = screen.getByTestId('pdm-bom-filter-input');
    await user.click(filter);
    await typeAndCheckSearchDelay(filter, ' n-115 ', () => lists.filter((params) => params.has('q')).length);
    expect(await screen.findByTestId('pdm-bom-row-bom-115')).toBeInTheDocument();
    const searches = lists.filter((params) => params.has('q'));
    expect(searches.map((params) => [params.get('q'), params.get('page'), params.get('usage')])).toEqual([['n-115', '0', 'EBOM']]);
    expect(screen.getByTestId('pdm-bom-filter-input')).toHaveFocus();
  });

  it('검색을 모르는 이전 서버에서는 받은 전체를 화면에서 거른다', async () => {
    const { lists } = open('boms', '', true);
    await screen.findByTestId('pdm-bom-row-bom-0');
    await typeAndCheckSearchDelay(screen.getByTestId('pdm-bom-filter-input'), '이름 11', () => lists.filter((params) => params.has('q')).length);
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-row-bom-0')).not.toBeInTheDocument());
    expect(await screen.findByTestId('pdm-bom-row-bom-119')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-row-bom-11')).toBeInTheDocument();
  });

  it('다른 쪽에 있는 BOM의 소유자가 바뀌어도 상세를 다시 확인한다', async () => {
    const { state, lists, details, user } = open('boms', '&bom=bom-110');
    await screen.findByTestId('pdm-list-selected-elsewhere');
    await waitFor(() => expect(lists.some((params) => params.get('q') === 'bom-110')).toBe(true));
    await waitFor(() => expect(details.length).toBeGreaterThan(0));
    const before = details.length;
    state.version = 6;
    state.owner = 'u-engineer';
    await user.click(screen.getByTestId('pdm-list-next'));
    await screen.findByTestId('pdm-bom-row-bom-50');
    await waitFor(() => expect(details.length).toBeGreaterThan(before));
  });
});
