import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { BomPut } from '../../src/api/types';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  bomTreeOf,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  makeTreeNode,
  renderWithProviders,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MESSAGE = 'BOM 레벨은 100을 넘을 수 없습니다.';

const NODES_MESSAGE = 'BOM 트리 노드는 5000개를 넘을 수 없습니다.';

/** 서버의 트리 제한 응답. 깊이와 노드 수는 문구만 다르다. */
const limitResponse = (message = MESSAGE) =>
  apiErrorResponse(400, 'INVALID_INPUT', message, [{ code: 'OUT_OF_RANGE', field: 'tree', message }]);

interface Options {
  /** 트리 대신 줄 오류. 없으면 [line]을 펼친 트리를 준다. */
  treeError: () => Response | null;
  myRole?: 'MANAGER' | 'VIEWER';
  /** 저장을 받는다. 응답을 돌려주면 그것으로 답한다. */
  onPut?: (body: BomPut, ifMatch: string | null) => Response | undefined;
}

/** 직속 행 k1과 그 아래 한 행을 가진 BOM. 저장하면 서버처럼 직속 행이 바뀐다. */
function install({ treeError, myRole = 'MANAGER', onPut = () => undefined }: Options) {
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const child = makeLine({ lineKey: 'c1', childPartNumber: 'CHILD-1' });
  const revision = makeRevision({ revisionId: 'bom-rev-1' });
  let scopeVersion = 5;
  let detail = makeBomDetail({
    id: 'bom-1',
    ownerId: 'u-pm',
    rootPartId: root.id,
    rootPartNumber: root.number,
    rootPartRevisionId: 'rev-root',
    lines: [makeLine({ lineKey: 'k1', childBomId: 'bom-2', childBomRevisionId: 'bom-rev-2' }), makeLine({ lineKey: 'k2', sortNo: 20 })],
    revision,
    latestRevisionId: revision.revisionId,
  });
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole })] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion, items: [detail] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion, items: [revision] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      const nodes = detail.lines.flatMap((line) => [
        makeTreeNode({ path: [line.lineKey], line }),
        ...(line.childBomRevisionId ? [makeTreeNode({ path: [line.lineKey, 'c1'], depth: 2, line: child })] : []),
      ]);
      return treeError() ?? jsonResponse({ scopeVersion, item: bomTreeOf(detail, { nodes }) });
    }
    if (req.pathname === `${BASE}/boms/bom-1` && req.method === 'PUT') {
      const body = req.body as BomPut;
      const refused = onPut(body, req.headers.get('If-Match'));
      if (refused) return refused;
      scopeVersion += 1;
      const before = new Map(detail.lines.map((line) => [line.lineKey, line]));
      detail = { ...detail, lines: body.lines.map((line) => ({ ...before.get(line.lineKey!)!, quantity: line.quantity })) };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
    }
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion, item: detail });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion, item: root });
    return undefined;
  });
  return { bumpVersion: () => (scopeVersion += 1) };
}

const open = () => renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });

describe('BOM 트리 깊이 초과', () => {
  it('UI-08 처음 조회가 400이면 이유와 제한 값을 보여 주고 직속 행만 고쳐 저장할 수 있다', async () => {
    const puts: Array<{ body: BomPut; ifMatch: string | null }> = [];
    install({
      treeError: limitResponse,
      onPut: (body, ifMatch) => {
        puts.push({ body, ifMatch });
        return undefined;
      },
    });
    open();
    const user = userEvent.setup();

    const limit = await screen.findByTestId('pdm-bom-tree-limit');
    expect(limit).toHaveTextContent(MESSAGE);
    expect(limit).toHaveTextContent('100단보다 깊어서 전체 구조 대신 직속 행만 보여 줍니다. 직속 행은 고치고 저장할 수 있습니다.');
    expect(screen.queryByTestId('bom-error-state')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-row-/k2')).toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/k1/c1')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-export-btn')).toBeDisabled();

    await changeQuantity(user, '3');
    await user.click(screen.getByTestId('bom-save-btn'));

    await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v6'));
    expect(puts).toHaveLength(1);
    expect(puts[0].ifMatch).toBe('"5"');
    expect(puts[0].body.lines.map((line) => [line.lineKey, line.quantity])).toEqual([['k1', '3'], ['k2', '1']]);
    expect(screen.queryByTestId('bom-dirty-badge')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-tree-limit')).toBeInTheDocument();
  });

  it('UI-08 저장으로 깊이를 넘으면 저장은 되고 직속 행 위에 이유를 보여 준다', async () => {
    let saved = false;
    install({
      treeError: () => (saved ? limitResponse() : null),
      onPut: () => {
        saved = true;
        return undefined;
      },
    });
    open();
    const user = userEvent.setup();
    await screen.findByTestId('bom-row-/k1/c1');
    await changeQuantity(user, '3');
    await user.click(screen.getByTestId('bom-save-btn'));

    expect(await screen.findByTestId('pdm-bom-tree-limit')).toHaveTextContent(MESSAGE);
    expect(saved).toBe(true);
    expect(screen.getByTestId('bom-row-/k1')).toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/k1/c1')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-export-btn')).toBeDisabled();
  });

  it('직속 행을 지워 제한 안으로 돌아오면 전체 구조와 내보내기가 다시 열린다', async () => {
    let deep = true;
    install({
      treeError: () => (deep ? limitResponse() : null),
      onPut: (body) => {
        deep = body.lines.some((line) => line.lineKey === 'k2');
        return undefined;
      },
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('bom-row-/k2'));
    await user.click(screen.getByTestId('bom-remove-line-btn'));
    await user.click(screen.getByTestId('bom-save-btn'));

    expect(await screen.findByTestId('bom-row-/k1/c1')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-tree-limit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/k2')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-export-btn')).toBeEnabled();
  });

  it('저장이 충돌해도 초안을 지키고 최신 버전 위에 유지할 수 있다', async () => {
    let conflicts = 1;
    const sent: Array<string | null> = [];
    const server = install({
      treeError: limitResponse,
      onPut: (_body, ifMatch) => {
        sent.push(ifMatch);
        if (conflicts-- <= 0) return undefined;
        server.bumpVersion();
        return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      },
    });
    open();
    const user = userEvent.setup();
    await screen.findByTestId('pdm-bom-tree-limit');
    await changeQuantity(user, '7');
    await user.click(screen.getByTestId('bom-save-btn'));

    await user.click(await screen.findByTestId('bom-conflict-rebase-btn'));
    expect(screen.getByLabelText('수량')).toHaveValue('7');
    await user.click(screen.getByTestId('bom-save-btn'));
    await waitFor(() => expect(sent).toEqual(['"5"', '"6"']));
    await waitFor(() => expect(screen.queryByTestId('bom-dirty-badge')).not.toBeInTheDocument());
  });

  it('저장 뒤 트리 조회가 깊이와 무관하게 실패하면 이전 화면을 지키고 이유를 보여 준다', async () => {
    let saved = false;
    install({
      treeError: () => (saved ? limitResponse(NODES_MESSAGE) : null),
      onPut: () => {
        saved = true;
        return undefined;
      },
    });
    open();
    const user = userEvent.setup();
    await screen.findByTestId('bom-row-/k1/c1');
    await changeQuantity(user, '3');
    await user.click(screen.getByTestId('bom-save-btn'));

    expect((await screen.findAllByText(NODES_MESSAGE)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('pdm-bom-tree-limit')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-row-/k1/c1')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-bom-export-btn')).toBeDisabled();
  });

  it('읽기 전용이면 고칠 수 있다고 안내하지 않는다', async () => {
    install({ treeError: limitResponse, myRole: 'VIEWER' });
    open();
    const limit = await screen.findByTestId('pdm-bom-tree-limit');
    expect(limit).toHaveTextContent('직속 행만 보여 줍니다.');
    expect(limit).not.toHaveTextContent('고치고');
    expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
  });

  it.each([
    ['노드 수 초과', () => limitResponse(NODES_MESSAGE), NODES_MESSAGE],
    ['권한 없음', () => apiErrorResponse(403, 'FORBIDDEN', '권한이 없습니다.'), '권한이 없습니다.'],
    ['없는 개정', () => apiErrorResponse(404, 'NOT_FOUND', '찾을 수 없습니다.'), '찾을 수 없습니다.'],
    ['서버 오류', () => apiErrorResponse(500, 'INTERNAL_ERROR', '서버 오류'), '서버 오류'],
  ])('%s는 지금처럼 화면 전체를 오류로 보여 준다', async (_name, treeError, message) => {
    install({ treeError });
    open();
    expect(await screen.findByTestId('bom-error-state')).toHaveTextContent(message);
    expect(screen.queryByTestId('pdm-bom-tree-limit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-export-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-bom-edit-hint')).not.toBeInTheDocument();
  });
});

async function changeQuantity(user: ReturnType<typeof userEvent.setup>, value: string) {
  await user.click(screen.getByTestId('bom-row-/k1'));
  const quantity = screen.getByLabelText('수량');
  await user.clear(quantity);
  await user.type(quantity, value);
}
