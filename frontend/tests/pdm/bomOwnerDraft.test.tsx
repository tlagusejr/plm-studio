import { expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makePart,
  makeScope, makeTreeNode, renderWithProviders,
} from './testUtils';

it('소유권 거절 후 상세 재조회가 실패하면 이전 소유자 정보로 저장하지 않는다', async () => {
  const base = '/api/v1/pdm/scopes/scope-1';
  const path = base + '/boms/bom-1';
  const bom = makeBomDetail();
  let rejected = false;
  let retry = false;
  installMockFetch(req => {
    const scopeVersion = rejected ? 6 : 5;
    const detail = rejected ? { ...bom, ownerId: 'u-engineer' } : bom;
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === base + '/boms') return jsonResponse({ scopeVersion, items: [detail] });
    if (req.pathname === path + '/revisions') return jsonResponse({ scopeVersion, items: [bom.revision] });
    if (req.pathname === path + '/tree') return jsonResponse({ scopeVersion, item: makeBomTree({ nodes: [makeTreeNode()] }) });
    if (req.pathname === base + '/parts/part-root') return jsonResponse({ scopeVersion, item: makePart({ id: 'part-root' }) });
    if (req.pathname !== path) return undefined;
    if (req.method === 'PUT') {
      rejected = true;
      return apiErrorResponse(403, 'FORBIDDEN', '소유자 변경');
    }
    if (rejected && !retry) return apiErrorResponse(503, 'INTERNAL_ERROR', '상세 조회 실패');
    return jsonResponse({ scopeVersion, item: detail });
  });
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('bom-row-/k1'));
  await user.clear(screen.getByLabelText('수량'));
  await user.type(screen.getByLabelText('수량'), '88');
  await user.click(screen.getByTestId('bom-save-btn'));
  await screen.findAllByText(/상세 조회 실패/);
  expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
  expect((screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value).toContain('88');
  retry = true;
  await user.click(screen.getByTestId('pdm-bom-reload-btn'));
  await waitFor(() => expect(screen.queryAllByText(/상세 조회 실패/)).toHaveLength(0));
  expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
  expect((screen.getByTestId('bom-past-draft') as HTMLTextAreaElement).value).toContain('88');
});

function mockBomReads() {
  const base = '/api/v1/pdm/scopes/scope-1';
  const path = base + '/boms/bom-1';
  const bom = makeBomDetail();
  const calls = { lists: [] as string[], scopes: 0, writes: 0 };
  const replies = new Map<string, Response | Promise<Response>>();
  installMockFetch(req => {
    if (req.method !== 'GET') calls.writes++;
    if (req.pathname === '/api/v1/pdm/scopes') {
      calls.scopes++;
      return jsonResponse({ items: [makeScope()] });
    }
    const scopeVersion = 5;
    if (req.pathname === base + '/boms') {
      const usage = req.params.get('usage')!;
      calls.lists.push(usage);
      return replies.get(usage) ?? jsonResponse({ scopeVersion, items: [bom] });
    }
    if (req.pathname === path + '/revisions') return jsonResponse({ scopeVersion, items: [bom.revision] });
    if (req.pathname === path + '/tree') return jsonResponse({ scopeVersion, item: makeBomTree({ nodes: [makeTreeNode()] }) });
    if (req.pathname === base + '/parts/part-root') return jsonResponse({ scopeVersion, item: makePart({ id: 'part-root' }) });
    if (req.pathname === path) return replies.get('detail') ?? jsonResponse({ scopeVersion, item: bom });
    return undefined;
  });
  const open = () => renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
  return { calls, replies, open, user: userEvent.setup() };
}

it.each(['EBOM', 'detail'])('첫 %s 조회 거절은 목록과 상세 모두 닫고 직접 새로고침할 때만 복구한다', async target => {
  const { calls, replies, open, user } = mockBomReads();
  replies.set(target, apiErrorResponse(403, 'FORBIDDEN'));
  open();
  await screen.findByText(/BOM을 읽을 권한이 없습니다/);
  await waitFor(() => expect(calls.scopes).toBe(2));
  expect(screen.queryByTestId('pdm-bom-container')).not.toBeInTheDocument();
  expect(screen.queryByTestId('pdm-bom-list')).not.toBeInTheDocument();
  expect(calls.lists).toEqual(['EBOM']);
  replies.clear();
  await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await screen.findByTestId('bom-row-/k1');
  expect(calls).toEqual({ lists: ['EBOM', 'EBOM'], scopes: 3, writes: 0 });
});

it.each([200, 403])('취소를 무시하고 늦게 온 필터 %i 응답은 새 필터의 초안에 영향을 주지 않는다', async status => {
  const { calls, replies, open, user } = mockBomReads();
  let release!: (res: Response) => void;
  replies.set('MBOM', new Promise(resolve => { release = resolve; }));
  open();
  await user.click(await screen.findByTestId('bom-row-/k1'));
  const qty = screen.getByLabelText('수량');
  await user.clear(qty);
  await user.type(qty, '93');
  const filter = screen.getByTestId('pdm-bom-usage-filter');
  await user.selectOptions(filter, 'MBOM');
  await user.selectOptions(filter, 'EBOM');
  release(status === 403 ? apiErrorResponse(403, 'FORBIDDEN') : jsonResponse({ scopeVersion: 5, items: [] }));
  await user.selectOptions(filter, 'EBOM');
  expect(calls).toEqual({ lists: ['EBOM', 'MBOM', 'EBOM'], scopes: 1, writes: 0 });
  expect(screen.getByLabelText('수량')).toHaveValue('93');
  expect(screen.getByTestId('pdm-bom-row-bom-1')).toBeInTheDocument();
});

it('목록 503은 초안을 남기고, 새 필터 403 뒤에는 늦은 상세 성공이 초안을 되살리지 않는다', async () => {
  const { calls, replies, open, user } = mockBomReads();
  open();
  await user.click(await screen.findByTestId('bom-row-/k1'));
  await user.type(screen.getByLabelText('수량'), '8');
  const filter = screen.getByTestId('pdm-bom-usage-filter');
  replies.set('ALL', apiErrorResponse(503, 'INTERNAL_ERROR', '목록 일시 오류'));
  await user.selectOptions(filter, 'ALL');
  await screen.findByText(/목록 일시 오류/);
  expect(screen.getByLabelText('수량')).toHaveValue('18');
  let release!: (res: Response) => void;
  replies.set('detail', new Promise(resolve => { release = resolve; }));
  await user.click(screen.getByTestId('pdm-bom-reload-btn'));
  replies.set('MBOM', apiErrorResponse(403, 'FORBIDDEN'));
  await user.selectOptions(filter, 'MBOM');
  await screen.findByText(/BOM을 읽을 권한이 없습니다/);
  release(jsonResponse({ scopeVersion: 6, item: makeBomDetail() }));
  await user.tab();
  expect(screen.queryByTestId('pdm-bom-container')).not.toBeInTheDocument();
  expect(calls.writes).toBe(0);
});
