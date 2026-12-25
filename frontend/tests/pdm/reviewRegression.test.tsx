import React from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSession } from '../../src/context/SessionContext';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { mapTempLineKeys, type BomDraftLine } from '../../src/features/pdm/bom/bomDraft';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import type {
  BomDetail,
  BomLineView,
  BomSummary,
  BomTree,
  DocumentVersion,
  Part,
  PdmDocument,
} from '../../src/api/types';
import {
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
  TestBomView,
  trackBlobUrlMocks,
  type MockRequest,
} from './testUtils';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const SCOPE = makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' });

function baseParts() {
  const rootRev = makeRevision({ revisionId: 'rev-root-a1', revisionLabel: 'A', iteration: 1 });
  const rootPart = makePart({
    id: 'part-root',
    number: 'P-ROOT',
    name: '루트 조립품',
    revision: rootRev,
    latestRevisionId: rootRev.revisionId,
  });
  const leafRev = makeRevision({ revisionId: 'rev-leaf-a1', revisionLabel: 'A', iteration: 1 });
  const leafPart = makePart({
    id: 'part-leaf',
    number: 'P-LEAF',
    name: '리프 부품',
    revision: leafRev,
    latestRevisionId: leafRev.revisionId,
  });
  const extraRev = makeRevision({ revisionId: 'rev-extra-a1', revisionLabel: 'A', iteration: 1 });
  const extraPart = makePart({
    id: 'part-extra',
    number: 'P-EXTRA',
    name: '추가 부품',
    revision: extraRev,
    latestRevisionId: extraRev.revisionId,
  });
  return { rootPart, leafPart, extraPart };
}

function makeBaseBomLine(leafPart: Part): BomLineView {
  return makeLine({
    lineKey: 'k0',
    sortNo: 10,
    childPartId: leafPart.id,
    childPartNumber: leafPart.number,
    childPartName: leafPart.name,
    childPartRevisionId: leafPart.revision.revisionId,
    childPartRevisionLabel: leafPart.revision.revisionLabel,
    childPartIteration: leafPart.revision.iteration,
    quantity: '1',
    unit: 'EA',
  });
}

function makeExtraServerLine(extraPart: Part, quantity: string): BomLineView {
  return makeLine({
    lineKey: 'srv-k1',
    sortNo: 20,
    childPartId: extraPart.id,
    childPartNumber: extraPart.number,
    childPartName: extraPart.name,
    childPartRevisionId: extraPart.revision.revisionId,
    childPartRevisionLabel: extraPart.revision.revisionLabel,
    childPartIteration: extraPart.revision.iteration,
    quantity,
    unit: 'EA',
  });
}

function detailWithLines(parts: ReturnType<typeof baseParts>, lines: BomLineView[]): BomDetail {
  const rev = makeRevision({ revisionId: 'rev-bom-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
  return makeBomDetail({
    id: 'bom-1',
    ownerId: 'u-pm',
    rootPartId: parts.rootPart.id,
    rootPartNumber: parts.rootPart.number,
    rootPartName: parts.rootPart.name,
    rootPartRevisionId: parts.rootPart.revision.revisionId,
    revision: rev,
    latestRevisionId: rev.revisionId,
    lines,
  });
}

function treeFromLines(lines: BomLineView[], bomRevisionId = 'rev-bom-a1'): BomTree {
  return makeBomTree({
    bomRevisionId,
    nodes: lines.map((line) => makeTreeNode({ path: [line.lineKey], depth: 1, line, totalQuantity: line.quantity })),
  });
}

function summaryFromDetail(detail: BomDetail): BomSummary {
  return {
    id: detail.id,
    usage: detail.usage,
    ownerId: detail.ownerId,
    rootPartId: detail.rootPartId,
    rootPartNumber: detail.rootPartNumber,
    rootPartName: detail.rootPartName,
    rootPartRevisionId: detail.rootPartRevisionId,
    revision: detail.revision,
  };
}

function setupBomAddMock() {
  const parts = baseParts();
  const baseLine = makeBaseBomLine(parts.leafPart);
  const detailRef: { current: BomDetail } = { current: detailWithLines(parts, [baseLine]) };
  const versionRef = { current: 5 };
  const puts: Array<{ ifMatch: string | null; body: any; response: Deferred<Response> }> = [];
  const handler = (req: MockRequest): Response | Promise<Response> | undefined => {
    const base = '/api/v1/pdm/scopes/scope-1';
    if (req.pathname === '/api/v1/pdm/scopes') {
      const role = req.demoUser === 'qa' ? 'VIEWER' : 'MANAGER';
      return jsonResponse({ items: [{ ...SCOPE, myRole: role, scopeVersion: versionRef.current }] });
    }
    if (req.pathname === `${base}/parts` && req.method === 'GET') {
      return jsonResponse({ scopeVersion: versionRef.current, items: [parts.rootPart, parts.leafPart, parts.extraPart] });
    }
    if (req.pathname === `${base}/parts/part-root`) return jsonResponse({ scopeVersion: versionRef.current, item: parts.rootPart });
    if (req.pathname === `${base}/parts/part-leaf/revisions`) {
      return jsonResponse({ scopeVersion: versionRef.current, items: [parts.leafPart.revision] });
    }
    if (req.pathname === `${base}/parts/part-extra/revisions`) {
      return jsonResponse({ scopeVersion: versionRef.current, items: [parts.extraPart.revision] });
    }
    if (req.pathname === `${base}/boms` && req.method === 'GET') {
      if (req.params.get('partId')) return jsonResponse({ scopeVersion: versionRef.current, items: [] });
      return jsonResponse({ scopeVersion: versionRef.current, items: [summaryFromDetail(detailRef.current)] });
    }
    if (req.pathname === `${base}/boms/bom-1/revisions`) {
      return jsonResponse({ scopeVersion: versionRef.current, items: [detailRef.current.revision] });
    }
    if (req.pathname === `${base}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion: versionRef.current, item: treeFromLines(detailRef.current.lines) });
    }
    if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
      return jsonResponse({ scopeVersion: versionRef.current, item: detailRef.current });
    }
    if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
      const response = deferred<Response>();
      puts.push({ ifMatch: req.headers.get('If-Match'), body: req.body, response });
      return response.promise;
    }
    return undefined;
  };
  return { parts, detailRef, versionRef, puts, handler };
}

async function addExtraTempLine() {
  const user = userEvent.setup();
  await screen.findByTestId('bom-row-/k0');
  await user.click(screen.getByTestId('bom-add-line'));
  const modal = await screen.findByTestId('pdm-bom-picker-modal');
  const partSelect = within(modal).getByTestId('pdm-bom-picker-part');
  await waitFor(() => expect(within(partSelect).getByRole('option', { name: /P-EXTRA/ })).toBeInTheDocument());
  await user.selectOptions(partSelect, 'part-extra');
  await waitFor(() => {
    expect((within(modal).getByTestId('pdm-bom-picker-revision') as HTMLSelectElement).value).toBe('rev-extra-a1');
  });
  const qty = within(modal).getByTestId('pdm-bom-picker-quantity');
  await user.clear(qty);
  await user.type(qty, '2');
  await user.click(within(modal).getByTestId('pdm-bom-picker-submit'));
  await screen.findByTestId('bom-row-/tmp-1');
  return { user };
}

describe('Final review C regressions', () => {
  it('C-1 새 행 저장 중 수량 편집·다른 행 선택이 있어도 초안은 서버 키와 최신 편집을 보존하고 두 번째 저장이 같은 키를 보낸다', async () => {
    const mock = setupBomAddMock();
    installMockFetch(mock.handler);
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });
    const { user } = await addExtraTempLine();

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(1));
    expect(mock.puts[0].ifMatch).toBe('"5"');
    expect(mock.puts[0].body.lines[1]).toMatchObject({ lineKey: null, quantity: '2' });

    // 저장 요청 중 새 행 수량을 5로 고치고 다른 기존 행을 선택한다.
    const tempQty = screen.getByTestId('bom-qty-/tmp-1');
    await user.clear(tempQty);
    await user.type(tempQty, '5');
    await user.click(screen.getByTestId('bom-select-/k0'));
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/k0');

    const serverLines = [makeBaseBomLine(mock.parts.leafPart), makeExtraServerLine(mock.parts.extraPart, '2')];
    const afterFirst: BomDetail = { ...detailWithLines(mock.parts, serverLines), scopeVersion: 6 } as BomDetail;
    mock.detailRef.current = afterFirst;
    mock.versionRef.current = 6;
    await act(async () => {
      mock.puts[0].response.resolve(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: afterFirst }),
      );
    });

    await waitFor(() => expect(screen.getByTestId('bom-row-/srv-k1')).toBeInTheDocument());
    expect(screen.queryByTestId('bom-row-/tmp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-qty-/srv-k1')).toHaveValue('5');
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/k0');
    const draft = JSON.parse(screen.getByTestId('bom-draft').textContent ?? '{}');
    expect(draft.baseVersion).toBe(6);
    expect(draft.dirty).toBe(true);
    expect(draft.conflict).toBeNull();

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(2));
    expect(mock.puts[1].ifMatch).toBe('"6"');
    const secondLines = mock.puts[1].body.lines;
    expect(secondLines).toHaveLength(2);
    expect(secondLines.find((line: any) => line.childPartId === 'part-leaf')).toMatchObject({
      lineKey: 'k0',
      quantity: '1',
    });
    expect(secondLines.find((line: any) => line.childPartId === 'part-extra')).toMatchObject({
      lineKey: 'srv-k1',
      quantity: '5',
    });

    const finalLines = [makeBaseBomLine(mock.parts.leafPart), makeExtraServerLine(mock.parts.extraPart, '5')];
    const afterSecond: BomDetail = { ...detailWithLines(mock.parts, finalLines), scopeVersion: 7 } as BomDetail;
    mock.detailRef.current = afterSecond;
    mock.versionRef.current = 7;
    await act(async () => {
      mock.puts[1].response.resolve(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 7, result: afterSecond }),
      );
    });
    await waitFor(() => {
      const nextDraft = JSON.parse(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(nextDraft.baseVersion).toBe(7);
      expect(nextDraft.dirty).toBe(false);
    });
    expect(screen.getByTestId('bom-row-/srv-k1')).toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/tmp-2')).not.toBeInTheDocument();
  });

  it('C-1 저장 중 새 행 삭제는 서버 저장분과 다른 초안 상태로 남고 다음 저장에서 삭제를 보존한다', async () => {
    const mock = setupBomAddMock();
    installMockFetch(mock.handler);
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });
    const { user } = await addExtraTempLine();

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(1));

    await user.click(screen.getByTestId('bom-remove-/tmp-1'));
    expect(screen.queryByTestId('bom-row-/tmp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('');

    const serverLines = [makeBaseBomLine(mock.parts.leafPart), makeExtraServerLine(mock.parts.extraPart, '2')];
    const afterFirst: BomDetail = { ...detailWithLines(mock.parts, serverLines), scopeVersion: 6 } as BomDetail;
    mock.detailRef.current = afterFirst;
    mock.versionRef.current = 6;
    await act(async () => {
      mock.puts[0].response.resolve(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: afterFirst }),
      );
    });

    await waitFor(() => {
      const draft = JSON.parse(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.baseVersion).toBe(6);
      expect(draft.dirty).toBe(true);
    });
    expect(screen.getByTestId('bom-row-/k0')).toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/srv-k1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-row-/tmp-1')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(2));
    expect(mock.puts[1].body.lines).toHaveLength(1);
    expect(mock.puts[1].body.lines[0]).toMatchObject({ lineKey: 'k0', childPartId: 'part-leaf' });

    const afterDelete: BomDetail = {
      ...detailWithLines(mock.parts, [makeBaseBomLine(mock.parts.leafPart)]),
      scopeVersion: 7,
    } as BomDetail;
    mock.detailRef.current = afterDelete;
    mock.versionRef.current = 7;
    await act(async () => {
      mock.puts[1].response.resolve(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 7, result: afterDelete }),
      );
    });
    await waitFor(() => {
      const draft = JSON.parse(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.baseVersion).toBe(7);
      expect(draft.dirty).toBe(false);
    });
  });

  it('C-1 저장 중 사용자 전환으로 떠난 이전 저장은 새 방문의 초안·선택·기준 버전을 바꾸지 않는다', async () => {
    const mock = setupBomAddMock();
    installMockFetch(mock.handler);
    const SwitchButtons: React.FC = () => {
      const { switchUser } = useSession();
      return (
        <div>
          <button type="button" data-testid="switch-qa" onClick={() => switchUser('qa')}>
            QA
          </button>
          <button type="button" data-testid="switch-pm" onClick={() => switchUser('pm')}>
            PM
          </button>
        </div>
      );
    };
    renderWithProviders(
      <>
        <PdmBomBrowser View={TestBomView} />
        <SwitchButtons />
      </>,
      { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' },
    );
    const { user } = await addExtraTempLine();
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(1));

    await user.click(screen.getByTestId('switch-qa'));
    await waitFor(() => {
      expect(screen.getByText(/BOM을 선택하세요/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('bom-draft')).not.toBeInTheDocument();

    const serverLines = [makeBaseBomLine(mock.parts.leafPart), makeExtraServerLine(mock.parts.extraPart, '2')];
    const afterFirst: BomDetail = { ...detailWithLines(mock.parts, serverLines), scopeVersion: 6 } as BomDetail;
    mock.detailRef.current = afterFirst;
    mock.versionRef.current = 6;
    await act(async () => {
      mock.puts[0].response.resolve(
        jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: afterFirst }),
      );
    });

    await user.click(screen.getByTestId('switch-pm'));
    await waitFor(() => expect(screen.getByTestId('pdm-bom-row-bom-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('pdm-bom-row-bom-1'));
    await waitFor(() => expect(screen.getByTestId('bom-row-/srv-k1')).toBeInTheDocument());
    expect(screen.queryByTestId('bom-row-/tmp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('');
    const draft = JSON.parse(screen.getByTestId('bom-draft').textContent ?? '{}');
    expect(draft.baseVersion).toBe(6);
    expect(draft.dirty).toBe(false);
  });

  it('C-1 저장 중 새 행 편집·교체 창 열기·다른 새 행 추가가 겹쳐도 선택과 교체 대상은 서버 키를 따르고 나중 행만 새로 발급된다', async () => {
    const mock = setupBomAddMock();
    installMockFetch(mock.handler);
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });
    const { user } = await addExtraTempLine();
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(1));

    // 저장 요청 중 두 번째 새 행을 추가하고, 첫 새 행을 선택·편집한 뒤 교체 창을 연 채로 응답을 받는다.
    await user.click(screen.getByTestId('bom-add-line'));
    const addModal = await screen.findByTestId('pdm-bom-picker-modal');
    const partSelect = within(addModal).getByTestId('pdm-bom-picker-part');
    await waitFor(() => expect(within(partSelect).getByRole('option', { name: /P-LEAF/ })).toBeInTheDocument());
    await user.selectOptions(partSelect, 'part-leaf');
    await waitFor(() => expect(within(addModal).getByTestId('pdm-bom-picker-revision')).toHaveValue('rev-leaf-a1'));
    await user.click(within(addModal).getByTestId('pdm-bom-picker-submit'));
    await screen.findByTestId('bom-row-/tmp-2');
    const tempQty = screen.getByTestId('bom-qty-/tmp-1');
    await user.clear(tempQty);
    await user.type(tempQty, '5');
    await user.click(screen.getByTestId('bom-select-/tmp-1'));
    await user.click(screen.getByTestId('bom-replace-/tmp-1'));
    const replaceModal = await screen.findByTestId('pdm-bom-picker-modal');

    const serverLines = [makeBaseBomLine(mock.parts.leafPart), makeExtraServerLine(mock.parts.extraPart, '2')];
    const afterFirst = detailWithLines(mock.parts, serverLines);
    mock.detailRef.current = afterFirst;
    mock.versionRef.current = 6;
    await act(async () => {
      mock.puts[0].response.resolve(jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: afterFirst }));
    });
    await waitFor(() => expect(screen.getByTestId('bom-row-/srv-k1')).toBeInTheDocument());
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/srv-k1');

    const quantity = within(replaceModal).getByTestId('pdm-bom-picker-quantity');
    await user.clear(quantity);
    await user.type(quantity, '7');
    await waitFor(() => expect(within(replaceModal).getByTestId('pdm-bom-picker-submit')).toBeEnabled());
    await user.click(within(replaceModal).getByTestId('pdm-bom-picker-submit'));
    await waitFor(() => expect(screen.getByTestId('bom-qty-/srv-k1')).toHaveValue('7'));

    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(mock.puts).toHaveLength(2));
    expect(mock.puts[1].ifMatch).toBe('"6"');
    expect(mock.puts[1].body.lines.map((line: any) => [line.lineKey, line.childPartId, line.quantity])).toEqual([
      ['k0', 'part-leaf', '1'],
      ['srv-k1', 'part-extra', '7'],
      [null, 'part-leaf', '1'],
    ]);
  });

  it('C-1 같은 자품목 새 행이 여럿이고 서버가 수량을 정규화·재정렬해도 각 행은 자기 서버 키에 대응한다', () => {
    const { extraPart, leafPart } = baseParts();
    const temp = (lineKey: string, sortNo: string, quantity: string, note = ''): BomDraftLine => ({
      lineKey,
      temp: true,
      sortNo,
      childPartId: extraPart.id,
      childPartRevisionId: extraPart.revision.revisionId,
      childBomId: null,
      childBomRevisionId: null,
      quantity,
      unit: 'EA',
      note,
      childPartNumber: extraPart.number,
      childPartName: extraPart.name,
      childPartRevisionLabel: 'A',
      childPartIteration: 1,
    });
    const server = (lineKey: string, sortNo: number, quantity: string, note: string | null = null) => ({
      ...makeExtraServerLine(extraPart, quantity),
      lineKey,
      sortNo,
      note,
    });
    const map = mapTempLineKeys(
      [temp('tmp-1', '30', '2.0'), temp('tmp-2', '20', '03.50'), temp('tmp-3', '40', '1', '좌'), temp('tmp-4', '40', '1', '우')],
      [server('s20', 20, '3.5'), server('s30', 30, '2'), server('s40a', 40, '1', '우'), server('s40b', 40, '1', '좌')],
    );
    expect(Object.fromEntries(map)).toEqual({ 'tmp-1': 's30', 'tmp-2': 's20', 'tmp-3': 's40b', 'tmp-4': 's40a' });
    // 다른 자품목 행의 키를 새 행에 붙이지 않는다.
    expect(mapTempLineKeys([temp('tmp-1', '30', '2')], [makeBaseBomLine(leafPart)]).size).toBe(0);
  });

  function setupDocumentMock(config: { pastReturnsCheckout: boolean; baseRevisionId?: string }) {
    const revA1 = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1, state: 'IN_WORK' });
    const revA2 = makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2, state: 'IN_WORK' });
    const fileV1 = { fileName: 'spec_v1.txt', sizeBytes: 5, sha256: 'sha-v1', mimeType: 'text/plain' };
    const fileV2 = { fileName: 'spec_v2.txt', sizeBytes: 5, sha256: 'sha-v2', mimeType: 'text/plain' };
    const checkout = {
      userId: 'u-pm',
      checkedOutAt: '2026-12-23T02:00:00Z',
      baseRevisionId: config.baseRevisionId ?? 'rev-a2',
    };
    const latestDoc: PdmDocument = {
      id: 'doc-1',
      number: 'DOC-1001',
      title: '조립 도면',
      ownerId: 'u-pm',
      revision: revA2,
      latestRevisionId: revA2.revisionId,
      file: fileV2,
      checkout,
    };
    const pastDoc: PdmDocument = {
      ...latestDoc,
      revision: revA1,
      file: fileV1,
      checkout: config.pastReturnsCheckout ? checkout : null,
    };
    const versions: DocumentVersion[] = [
      { revision: revA2, file: fileV2 },
      { revision: revA1, file: fileV1 },
    ];
    const checkinCalls: any[] = [];
    const contentCalls: string[] = [];
    const handler = (req: MockRequest): Response | undefined => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/documents` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 6, items: [latestDoc] });
      }
      if (req.pathname === `${base}/documents/doc-1` && req.method === 'GET') {
        const revisionId = req.params.get('revisionId');
        if (revisionId === 'rev-a1') return jsonResponse({ scopeVersion: 6, item: pastDoc });
        return jsonResponse({ scopeVersion: 6, item: latestDoc });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 6, items: versions });
      }
      if (req.pathname === `${base}/documents/doc-1/checkin` && req.method === 'POST') {
        checkinCalls.push(req);
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 7, result: latestDoc });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions/rev-a1/content` && req.method === 'GET') {
        contentCalls.push(req.pathname);
        return new Response(new Blob(['hello']), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="spec_v1.txt"' },
        });
      }
      return undefined;
    };
    return { handler, checkinCalls, contentCalls };
  }

  it('C-2 최신 A.2 체크아웃 중 과거 A.1을 선택하면 체크인 UI·제출을 막고 이력·다운로드는 유지한다', async () => {
    const mock = setupDocumentMock({ pastReturnsCheckout: true });
    installMockFetch(mock.handler);
    const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createObjectURL = vi.fn(() => 'blob:test');
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    const removeBlobUrlMocks = trackBlobUrlMocks();
    onTestFinished(async () => {
      try {
        await removeBlobUrlMocks();
      } finally {
        if (origCreate) Object.defineProperty(URL, 'createObjectURL', origCreate);
        else Reflect.deleteProperty(URL, 'createObjectURL');
        if (origRevoke) Object.defineProperty(URL, 'revokeObjectURL', origRevoke);
        else Reflect.deleteProperty(URL, 'revokeObjectURL');
      }
    });
    renderWithProviders(<PdmDocumentsPage />, {
      entries: ['/pdm/documents?scope=scope-1&doc=doc-1'],
      login: 'pm',
    });
    const user = userEvent.setup();
    await screen.findByTestId('pdm-doc-edit-form');
    expect(screen.getByTestId('pdm-doc-checkin-form')).toBeInTheDocument();

    await user.click(screen.getByTestId('pdm-doc-version-view-rev-a1'));
    await waitFor(() => {
      expect(screen.getByTestId('pdm-doc-current-file')).toHaveTextContent('spec_v1.txt');
    });
    expect(screen.getByTestId('pdm-doc-detail')).toHaveTextContent('과거 개정');
    expect(screen.queryByTestId('pdm-doc-checkin-form')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-doc-checkin-submit')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-checkin-blocked')).toHaveTextContent('최신');
    expect(screen.getByTestId('pdm-doc-versions-list')).toHaveTextContent('spec_v1.txt');
    expect(screen.getByTestId('pdm-doc-versions-list')).toHaveTextContent('spec_v2.txt');
    const downloadButton = screen.getByTestId('pdm-doc-download-rev-a1');
    expect(downloadButton).toBeInTheDocument();
    await user.click(downloadButton);
    await waitFor(() => expect(mock.contentCalls).toHaveLength(1));
    expect(createObjectURL).toHaveBeenCalled();
    expect(mock.checkinCalls).toHaveLength(0);
  });

  it('C-2 체크아웃 기준 개정이 최신 개정과 다르면 체크인 UI·제출을 막는다', async () => {
    const mock = setupDocumentMock({ pastReturnsCheckout: false, baseRevisionId: 'rev-a1' });
    installMockFetch(mock.handler);
    renderWithProviders(<PdmDocumentsPage />, {
      entries: ['/pdm/documents?scope=scope-1&doc=doc-1'],
      login: 'pm',
    });
    await screen.findByTestId('pdm-doc-checkout-info');
    expect(screen.queryByTestId('pdm-doc-checkin-form')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-doc-checkin-submit')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-checkin-blocked')).toBeInTheDocument();
    expect(mock.checkinCalls).toHaveLength(0);
  });

  it('C-3 하위 BOM A.1 고정 뒤 A.2가 생겨도 교체 창은 고정 A.1을 표시·전송하고 명시적 변경만 A.2로 반영한다', async () => {
    const rootPart = makePart({
      id: 'part-root',
      number: 'P-ROOT',
      name: '루트 조립품',
      revision: makeRevision({ revisionId: 'rev-root-a1', revisionLabel: 'A', iteration: 1 }),
      latestRevisionId: 'rev-root-a1',
    });
    const subRevA1 = makeRevision({ revisionId: 'rev-sub-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
    const subRevA2 = makeRevision({ revisionId: 'rev-sub-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 });
    const subPart = makePart({
      id: 'part-sub',
      number: 'P-SUB',
      name: '서브 조립품',
      revision: subRevA2,
      latestRevisionId: subRevA2.revisionId,
    });
    const subBomRevA1 = makeRevision({ revisionId: 'brev-sub-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
    const subBomRevA2 = makeRevision({ revisionId: 'brev-sub-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 });
    const subBomSummary: BomSummary = {
      id: 'bom-sub',
      usage: 'EBOM',
      ownerId: 'u-pm',
      rootPartId: subPart.id,
      rootPartNumber: subPart.number,
      rootPartName: subPart.name,
      rootPartRevisionId: subRevA2.revisionId,
      revision: subBomRevA2,
    };
    const subBomDetails: Record<string, BomDetail> = {
      'brev-sub-a1': {
        id: 'bom-sub',
        usage: 'EBOM',
        ownerId: 'u-pm',
        rootPartId: subPart.id,
        rootPartNumber: subPart.number,
        rootPartName: subPart.name,
        rootPartRevisionId: subRevA1.revisionId,
        revision: subBomRevA1,
        latestRevisionId: subBomRevA2.revisionId,
        lines: [],
      },
      'brev-sub-a2': {
        id: 'bom-sub',
        usage: 'EBOM',
        ownerId: 'u-pm',
        rootPartId: subPart.id,
        rootPartNumber: subPart.number,
        rootPartName: subPart.name,
        rootPartRevisionId: subRevA2.revisionId,
        revision: subBomRevA2,
        latestRevisionId: subBomRevA2.revisionId,
        lines: [],
      },
    };
    const pinnedLine = makeLine({
      lineKey: 'k1',
      sortNo: 10,
      childPartId: subPart.id,
      childPartNumber: subPart.number,
      childPartName: subPart.name,
      childPartRevisionId: subRevA1.revisionId,
      childPartRevisionLabel: subRevA1.revisionLabel,
      childPartIteration: subRevA1.iteration,
      childBomId: 'bom-sub',
      childBomRevisionId: subBomRevA1.revisionId,
      quantity: '1',
      unit: 'EA',
    });
    const bomRevA1 = makeRevision({ revisionId: 'rev-bom-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
    const detailRef: { current: BomDetail } = {
      current: makeBomDetail({
        id: 'bom-1',
        ownerId: 'u-pm',
        rootPartId: rootPart.id,
        rootPartNumber: rootPart.number,
        rootPartName: rootPart.name,
        rootPartRevisionId: rootPart.revision.revisionId,
        revision: bomRevA1,
        latestRevisionId: bomRevA1.revisionId,
        lines: [pinnedLine],
      }),
    };
    const putBodies: any[] = [];
    const childBomDetailRequests: string[] = [];
    const handler = (req: MockRequest): Response | undefined => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [rootPart, subPart] });
      }
      if (req.pathname === `${base}/parts/part-root`) return jsonResponse({ scopeVersion: 5, item: rootPart });
      if (req.pathname === `${base}/parts/part-sub/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [subRevA2, subRevA1] });
      }
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        if (req.params.get('partId') === subPart.id) {
          return jsonResponse({ scopeVersion: 5, items: [subBomSummary] });
        }
        return jsonResponse({ scopeVersion: 5, items: [summaryFromDetail(detailRef.current)] });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [detailRef.current.revision] });
      }
      if (req.pathname === `${base}/boms/bom-1/tree`) {
        return jsonResponse({ scopeVersion: 5, item: treeFromLines(detailRef.current.lines) });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, item: detailRef.current });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
        putBodies.push(req.body);
        const updatedLines = req.body.lines.map((input: any) => ({
          ...pinnedLine,
          lineKey: input.lineKey ?? pinnedLine.lineKey,
          quantity: input.quantity,
          childPartId: input.childPartId,
          childPartRevisionId: input.childPartRevisionId,
          childBomRevisionId: input.childBomRevisionId,
        }));
        detailRef.current = { ...detailRef.current, lines: updatedLines };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: detailRef.current });
      }
      if (req.pathname === `${base}/boms/bom-sub/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [subBomRevA2, subBomRevA1] });
      }
      if (req.pathname === `${base}/boms/bom-sub` && req.method === 'GET') {
        const revisionId = req.params.get('revisionId') ?? 'brev-sub-a2';
        childBomDetailRequests.push(revisionId);
        return jsonResponse({ scopeVersion: 5, item: subBomDetails[revisionId] ?? subBomDetails['brev-sub-a2'] });
      }
      return undefined;
    };
    installMockFetch(handler);
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });
    const user = userEvent.setup();
    await screen.findByTestId('bom-row-/k1');
    await user.click(screen.getByTestId('bom-replace-/k1'));
    const modal = await screen.findByTestId('pdm-bom-picker-modal');

    const childBomRevSelect = (await within(modal).findByTestId(
      'pdm-bom-picker-child-bom-revision',
    )) as HTMLSelectElement;
    await waitFor(() => expect(childBomRevSelect.value).toBe('brev-sub-a1'));
    expect(within(childBomRevSelect).getByRole('option', { name: /A\.1/ })).toHaveValue('brev-sub-a1');
    expect(within(childBomRevSelect).getByRole('option', { name: /A\.2/ })).toHaveValue('brev-sub-a2');
    const pinnedNote = within(modal).getByTestId('pdm-bom-picker-child-bom-pin');
    expect(pinnedNote).toHaveTextContent('A.1');
    expect(pinnedNote).toHaveTextContent('brev-sub-a1');
    expect(pinnedNote).not.toHaveTextContent('A.2');
    expect((within(modal).getByTestId('pdm-bom-picker-revision') as HTMLSelectElement).value).toBe('rev-sub-a1');

    const quantityInput = within(modal).getByTestId('pdm-bom-picker-quantity');
    await user.clear(quantityInput);
    await user.type(quantityInput, '2');
    await user.click(within(modal).getByTestId('pdm-bom-picker-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-picker-modal')).not.toBeInTheDocument());
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0].lines[0]).toMatchObject({
      lineKey: 'k1',
      childPartRevisionId: 'rev-sub-a1',
      childBomRevisionId: 'brev-sub-a1',
      quantity: '2',
    });
    await waitFor(() => expect(screen.getByTestId('bom-row-/k1')).toBeInTheDocument());

    // 명시적으로 하위 BOM 개정 A.2를 고르면 표시·옵션·전송이 모두 A.2로 일치한다.
    await user.click(screen.getByTestId('bom-replace-/k1'));
    const modal2 = await screen.findByTestId('pdm-bom-picker-modal');
    const childBomRevSelect2 = (await within(modal2).findByTestId(
      'pdm-bom-picker-child-bom-revision',
    )) as HTMLSelectElement;
    await waitFor(() => expect(childBomRevSelect2.value).toBe('brev-sub-a1'));
    // 개정 선택을 비우면 다른 개정으로 자동 대체하지 않고 적용을 막는다.
    await user.selectOptions(childBomRevSelect2, '');
    expect(childBomRevSelect2.value).toBe('');
    expect(within(modal2).getByTestId('pdm-bom-picker-submit')).toBeDisabled();
    await user.selectOptions(childBomRevSelect2, 'brev-sub-a2');
    await waitFor(() => {
      expect((within(modal2).getByTestId('pdm-bom-picker-revision') as HTMLSelectElement).value).toBe('rev-sub-a2');
    });
    const pinnedNote2 = within(modal2).getByTestId('pdm-bom-picker-child-bom-pin');
    expect(pinnedNote2).toHaveTextContent('A.2');
    expect(pinnedNote2).toHaveTextContent('brev-sub-a2');
    await user.click(within(modal2).getByTestId('pdm-bom-picker-submit'));
    await waitFor(() => expect(screen.queryByTestId('pdm-bom-picker-modal')).not.toBeInTheDocument());
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(putBodies).toHaveLength(2));
    expect(putBodies[1].lines[0]).toMatchObject({
      lineKey: 'k1',
      childPartRevisionId: 'rev-sub-a2',
      childBomRevisionId: 'brev-sub-a2',
    });
    expect(childBomDetailRequests).toContain('brev-sub-a1');
    expect(childBomDetailRequests).toContain('brev-sub-a2');
  });
});
