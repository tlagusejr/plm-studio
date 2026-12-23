import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { BomDetail } from '../../src/api/types';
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

/** 저장 응답과 재조회 응답의 순서를 테스트가 정하는 BOM 서버. */
function setupBom() {
  const line = makeLine({ quantity: '2' });
  const server = { version: 10, detail: makeBomDetail({ lines: [line] }) as BomDetail };
  const puts: Array<{ ifMatch: string | null; quantity: string }> = [];
  const gates: { put: Promise<void> | null; get: Promise<void> | null } = { put: null, get: null };
  const setQuantity = (quantity: string) => {
    server.version += 1;
    server.detail = { ...server.detail, lines: [{ ...line, quantity }] };
  };
  installMockFetch(async (req) => {
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ scopeVersion: 10 })] });
    }
    const ok = (item: unknown) => jsonResponse({ scopeVersion: server.version, item });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: server.version, items: [server.detail] });
    if (req.pathname === `${BASE}/parts/part-root`) {
      return ok(makePart({ id: 'part-root', revision: makeRevision({ revisionId: 'rev-root-a1' }) }));
    }
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) {
      return jsonResponse({ scopeVersion: server.version, items: [server.detail.revision] });
    }
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      const current = server.detail.lines[0];
      return ok(makeBomTree({ nodes: [makeTreeNode({ line: current, totalQuantity: current.quantity })] }));
    }
    if (req.pathname === `${BASE}/boms/bom-1` && req.method === 'PUT') {
      const ifMatch = req.headers.get('If-Match');
      const quantity = req.body.lines[0].quantity as string;
      puts.push({ ifMatch, quantity });
      await gates.put;
      if (ifMatch !== `"${server.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경');
      setQuantity(quantity);
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: server.detail });
    }
    if (req.pathname === `${BASE}/boms/bom-1`) {
      await gates.get;
      return ok(server.detail);
    }
    return undefined;
  });
  /** 다음 요청을 붙잡고, 부르면 놓아준다. */
  const hold = (kind: 'put' | 'get') => {
    let release = () => {};
    gates[kind] = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      gates[kind] = null;
      release();
    };
  };
  return { puts, setQuantity, hold };
}

async function openBomLine() {
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('bom-row-/k1'));
  expect(screen.getByLabelText('수량')).toHaveValue('2');
  expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v10');
  return user;
}

async function setQty(user: UserEvent, value: string) {
  await user.clear(screen.getByLabelText('수량'));
  await user.type(screen.getByLabelText('수량'), value);
}

/** 수량 2→9 저장을 보내고 응답은 붙잡아 둔다. 그 사이 다른 사용자가 v11(수량 5)로 바꾼다. */
async function saveNineWhileOthersChange(user: UserEvent, bom: ReturnType<typeof setupBom>) {
  const releasePut = bom.hold('put');
  await setQty(user, '9');
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(bom.puts).toEqual([{ ifMatch: '"10"', quantity: '9' }]));
  bom.setQuantity('5');
  return releasePut;
}

async function expectNextSave(user: UserEvent, bom: ReturnType<typeof setupBom>) {
  await setQty(user, '6');
  expect(screen.queryByTestId('bom-conflict-banner')).not.toBeInTheDocument();
  expect(screen.getByTestId('bom-discard-btn')).toBeEnabled();
  expect(screen.getByTestId('bom-save-btn')).toBeEnabled();
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v12'));
  expect(bom.puts).toEqual([
    { ifMatch: '"10"', quantity: '9' },
    { ifMatch: '"11"', quantity: '6' },
  ]);
  expect(screen.queryByTestId('bom-dirty-badge')).not.toBeInTheDocument();
}

describe('P2-1 저장 중 되돌리기와 409가 겹친 BOM (실제 BomContainer + BomView)', () => {
  it('2→9 저장, 응답 전 2로 되돌림, 409와 v11 재조회 뒤 6으로 고쳐 저장한다', async () => {
    const bom = setupBom();
    const user = await openBomLine();
    const releasePut = await saveNineWhileOthersChange(user, bom);
    await setQty(user, '2');
    releasePut();
    await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v11'));
    expect(screen.getByLabelText('수량')).toHaveValue('5');
    await waitFor(() => expect(screen.queryByTestId('bom-conflict-banner')).not.toBeInTheDocument());
    await expectNextSave(user, bom);
  });

  it('409보다 v11 재조회가 먼저 기준이 되어도 늦은 409가 편집을 막지 않는다', async () => {
    const bom = setupBom();
    const user = await openBomLine();
    const releasePut = await saveNineWhileOthersChange(user, bom);
    await setQty(user, '2');
    await user.click(screen.getByTestId('bom-reload-btn'));
    await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v11'));
    releasePut();
    await waitFor(() => expect(screen.getByTestId('bom-save-btn')).toHaveTextContent(/^저장$/));
    await waitFor(() => expect(screen.queryByTestId('bom-conflict-banner')).not.toBeInTheDocument());
    await expectNextSave(user, bom);
  });

  it('복구한 뒤 다시 생긴 실제 충돌은 초안을 지킨 채 그대로 안내한다', async () => {
    const bom = setupBom();
    const user = await openBomLine();
    const releasePut = await saveNineWhileOthersChange(user, bom);
    await setQty(user, '2');
    releasePut();
    await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v11'));
    await waitFor(() => expect(screen.queryByTestId('bom-conflict-banner')).not.toBeInTheDocument());
    await setQty(user, '6');
    bom.setQuantity('7');
    await user.click(screen.getByTestId('bom-save-btn'));

    await waitFor(() => expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('v12'));
    expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('409 STALE_VERSION');
    expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v11');
    expect(screen.getByLabelText('수량')).toHaveValue('6');
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
  });

  it.each(['유지', '버리기'])('되돌리지 않은 초안의 409는 배너와 초안을 지키고 %s로만 풀린다', async (choice) => {
    const bom = setupBom();
    const user = await openBomLine();
    const releasePut = await saveNineWhileOthersChange(user, bom);
    releasePut();
    await waitFor(() => expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('v11'));
    expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('409 STALE_VERSION');
    expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v10');
    expect(screen.getByLabelText('수량')).toHaveValue('9');
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();

    if (choice === '유지') {
      await user.click(screen.getByTestId('bom-conflict-rebase-btn'));
      expect(screen.getByLabelText('수량')).toHaveValue('9');
      await user.click(screen.getByTestId('bom-save-btn'));
      await waitFor(() => expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v12'));
      expect(bom.puts.at(-1)).toEqual({ ifMatch: '"11"', quantity: '9' });
    } else {
      await user.click(screen.getByTestId('bom-conflict-discard-btn'));
      await user.click(await screen.findByTestId('pdm-bom-discard-confirm'));
      await waitFor(() => expect(screen.getByLabelText('수량')).toHaveValue('5'));
      expect(bom.puts).toHaveLength(1);
    }
    expect(screen.queryByTestId('bom-conflict-banner')).not.toBeInTheDocument();
  });

  it('되돌렸다가 재조회 응답 전에 다시 고친 초안은 충돌로 남아 직접 고르게 한다', async () => {
    const bom = setupBom();
    const user = await openBomLine();
    const releasePut = await saveNineWhileOthersChange(user, bom);
    await setQty(user, '2');
    const releaseGet = bom.hold('get');
    releasePut();
    await screen.findByTestId('bom-conflict-banner');
    await setQty(user, '6');
    releaseGet();
    await waitFor(() => expect(screen.getByTestId('bom-conflict-rebase-btn')).toHaveTextContent('v11'));
    expect(screen.getByTestId('bom-base-version')).toHaveTextContent('기준 v10');
    expect(screen.getByLabelText('수량')).toHaveValue('6');
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
  });
});
