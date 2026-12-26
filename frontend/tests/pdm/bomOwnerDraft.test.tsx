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
