import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeBomTree,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  makeTreeNode,
  renderWithProviders,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MESSAGE = 'BOM 레벨은 100을 넘을 수 없습니다.';

/** 트리 조회가 `tooDeep()`일 때 서버처럼 400을 준다. 저장은 받는다. */
function install(tooDeep: () => boolean, onPut: () => void = () => undefined) {
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const line = makeLine({ lineKey: 'k1' });
  const revision = makeRevision({ revisionId: 'bom-rev-1' });
  const detail = makeBomDetail({
    id: 'bom-1',
    ownerId: 'u-pm',
    rootPartId: root.id,
    rootPartNumber: root.number,
    rootPartRevisionId: 'rev-root',
    lines: [line],
    revision,
    latestRevisionId: revision.revisionId,
  });
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'MANAGER' })] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 5, items: [detail] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [revision] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return tooDeep()
        ? apiErrorResponse(400, 'INVALID_INPUT', MESSAGE)
        : jsonResponse({ scopeVersion: 5, item: makeBomTree({ nodes: [makeTreeNode({ path: ['k1'], line })] }) });
    }
    if (req.pathname === `${BASE}/boms/bom-1` && req.method === 'PUT') {
      onPut();
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: detail });
    }
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion: 5, item: detail });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion: 5, item: root });
    return undefined;
  });
}

const open = () => renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });

describe('BOM 트리 깊이 초과', () => {
  it('UI-08 처음 조회가 400이면 이유를 보여 주고 편집·저장·내보내기는 열리지 않는다', async () => {
    install(() => true);
    open();

    const panel = await screen.findByTestId('bom-error-state');
    expect(panel).toHaveTextContent(MESSAGE);
    expect(screen.getByTestId('bom-error-reload-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-export-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-edit-hint')).not.toBeInTheDocument();
  });

  it('UI-08 저장으로 깊이를 넘으면 저장은 되고 이전 화면 위에 이유를 보여 준다', async () => {
    let saved = false;
    install(
      () => saved,
      () => {
        saved = true;
      },
    );
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('bom-row-/k1'));
    const quantity = screen.getByLabelText('수량');
    await user.clear(quantity);
    await user.type(quantity, '3');
    await user.click(screen.getByTestId('bom-save-btn'));

    await waitFor(() => expect(screen.getAllByText(new RegExp(MESSAGE)).length).toBeGreaterThan(0));
    expect(saved).toBe(true);
    expect(screen.getByTestId('bom-row-/k1')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-export-btn')).toBeDisabled();
  });
});
