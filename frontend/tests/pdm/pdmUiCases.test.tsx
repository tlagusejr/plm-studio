import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSession } from '../../src/context/SessionContext';
import { ApprovalsPage } from '../../src/features/pms/approvals/ApprovalsPage';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import type { Approval } from '../../src/api/types';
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
  TestBomView,
} from './testUtils';

const bomSummary = (rootPartId = 'part-root') => ({
  id: 'bom-1',
  usage: 'EBOM' as const,
  ownerId: 'u-pm',
  rootPartId,
  rootPartNumber: 'P-ROOT',
  rootPartName: '상위 조립품',
  rootPartRevisionId: 'rev-root-a1',
  revision: makeRevision(),
});

function parseDraft(text: string) {
  return JSON.parse(text);
}

describe('PDM UI required cases', () => {
  it('UI-01 사용자 전환 뒤 이전 사용자의 데이터·초안·선택이 남지 않음', async () => {
    const scope = makeScope({ id: 'scope-1', code: 'PDM-001', myRole: 'MANAGER' });
    const pmDetail = makeBomDetail({
      id: 'bom-1',
      lines: [makeLine({ lineKey: 'k1', childPartNumber: 'PM-PART', childPartName: '피엠부품', quantity: '1' })],
    });
    const qaDetail = makeBomDetail({
      id: 'bom-1',
      ownerId: 'u-qa',
      revision: makeRevision({ createdBy: 'u-qa' }),
      lines: [makeLine({ lineKey: 'k1', childPartNumber: 'QA-PART', childPartName: '큐에이부품', quantity: '9' })],
    });
    let releaseQa!: () => void;
    const qaGate = new Promise<void>((resolve) => {
      releaseQa = resolve;
    });

    installMockFetch(async (req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') {
        const role = req.demoUser === 'qa' ? 'VIEWER' : 'MANAGER';
        return jsonResponse({ items: [{ ...scope, myRole: role, scopeVersion: req.demoUser === 'qa' ? 8 : 5 }] });
      }
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [bomSummary()] });
      }
      if (req.pathname.startsWith(`${base}/boms/bom-1`) || req.pathname.startsWith(`${base}/parts/part-root`)) {
        if (req.demoUser === 'qa') {
          await qaGate;
          if (req.pathname.endsWith('/revisions')) return jsonResponse({ scopeVersion: 8, items: [makeRevision()] });
          if (req.pathname.endsWith('/tree')) {
            return jsonResponse({
              scopeVersion: 8,
              item: makeBomTree({ nodes: [makeTreeNode({ line: qaDetail.lines[0] })] }),
            });
          }
          if (req.pathname.includes('/parts/part-root')) {
            return jsonResponse({ scopeVersion: 8, item: makePart({ id: 'part-root', ownerId: 'u-qa' }) });
          }
          return jsonResponse({ scopeVersion: 8, item: qaDetail });
        }
        if (req.pathname.endsWith('/revisions')) return jsonResponse({ scopeVersion: 5, items: [makeRevision()] });
        if (req.pathname.endsWith('/tree')) {
          return jsonResponse({
            scopeVersion: 5,
            item: makeBomTree({ nodes: [makeTreeNode({ line: pmDetail.lines[0] })] }),
          });
        }
        if (req.pathname.includes('/parts/part-root')) {
          return jsonResponse({ scopeVersion: 5, item: makePart({ id: 'part-root' }) });
        }
        return jsonResponse({ scopeVersion: 5, item: pmDetail });
      }
      return undefined;
    });

    const SwitchButton: React.FC = () => {
      const { switchUser } = useSession();
      return (
        <button type="button" data-testid="switch-to-qa" onClick={() => switchUser('qa')}>
          QA로 전환
        </button>
      );
    };

    renderWithProviders(
      <>
        <PdmBomBrowser View={TestBomView} />
        <SwitchButton />
      </>,
      { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' },
    );

    const rowButton = await screen.findByTestId('bom-select-/k1');
    expect(rowButton).toHaveTextContent('PM-PART');
    await userEvent.setup().click(rowButton);
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('/k1');
    const qty = screen.getByLabelText('수량 /k1');
    expect(qty).toHaveValue('1');
    await userEvent.setup().clear(qty);
    await userEvent.setup().type(qty, '7');
    expect(parseDraft(screen.getByTestId('bom-draft').textContent ?? '{}').dirty).toBe(true);

    await userEvent.setup().click(screen.getByTestId('switch-to-qa'));

    // 같은 렌더에서 이전 사용자의 데이터·초안·선택이 사라지고 선택도 비워진다.
    await waitFor(() => {
      expect(screen.queryByText(/PM-PART/)).not.toBeInTheDocument();
      expect(screen.getByText(/BOM을 선택하세요/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('bom-draft')).not.toBeInTheDocument();

    // 새 사용자가 다시 BOM을 선택하면 이전 사용자의 요청/응답이 아니라 새 요청만 반영된다.
    await userEvent.setup().click(screen.getByTestId('pdm-bom-row-bom-1'));
    await waitFor(() => {
      expect(screen.getByTestId('bom-load-kind')).toHaveTextContent('loading');
    });
    expect(screen.queryByText(/PM-PART/)).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('');
    expect(screen.getByTestId('bom-draft')).toHaveTextContent('null');

    await act(async () => {
      releaseQa();
    });
    await waitFor(() => {
      expect(screen.getByTestId('bom-select-/k1')).toHaveTextContent('QA-PART');
    });
    expect(screen.queryByText(/PM-PART/)).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-context-key').textContent).toContain('qa');
    expect(screen.getByTestId('bom-selected-key')).toHaveTextContent('');
    expect(screen.getByTestId('bom-draft')).toHaveTextContent('null');
    expect(screen.queryByLabelText('수량 /k1')).not.toBeInTheDocument();
  });

  it('UI-02 BOM 저장 409 뒤 초안과 기준 버전 유지, 사용자가 고른 뒤에만 재저장', async () => {
    const scope = makeScope({ id: 'scope-1' });
    const baseLine = makeLine({ lineKey: 'k1', childPartNumber: 'P-LEAF', quantity: '1' });
    let serverVersion = 5;
    let remoteQty = '1';
    const putCalls: Array<{ ifMatch: string | null; body: any }> = [];

    const detailFor = (qty: string, version: number) =>
      makeBomDetail({
        id: 'bom-1',
        ownerId: 'u-pm',
        revision: makeRevision({ revisionLabel: version >= 8 ? 'A.2' : 'A.1', revisionId: version >= 8 ? 'rev-a2' : 'rev-a1' }),
        latestRevisionId: version >= 8 ? 'rev-a2' : 'rev-a1',
        lines: [{ ...baseLine, quantity: qty }],
      });

    installMockFetch(async (req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/boms` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: serverVersion, items: [bomSummary()] });
      }
      if (req.pathname === `${base}/boms/bom-1/revisions`) {
        return jsonResponse({ scopeVersion: serverVersion, items: [makeRevision()] });
      }
      if (req.pathname === `${base}/parts/part-root`) {
        return jsonResponse({ scopeVersion: serverVersion, item: makePart({ id: 'part-root' }) });
      }
      if (req.pathname === `${base}/boms/bom-1/tree`) {
        const line = { ...baseLine, quantity: remoteQty };
        return jsonResponse({
          scopeVersion: serverVersion,
          item: makeBomTree({ nodes: [makeTreeNode({ line })] }),
        });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: serverVersion, item: detailFor(remoteQty, serverVersion) });
      }
      if (req.pathname === `${base}/boms/bom-1` && req.method === 'PUT') {
        putCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        if (serverVersion === 5) {
          // 다른 사용자가 먼저 저장한 상황
          serverVersion = 8;
          remoteQty = '9';
          return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
        }
        serverVersion = 9;
        const sentQty = req.body.lines[0].quantity;
        remoteQty = sentQty;
        return jsonResponse({
          scopeId: 'scope-1',
          scopeVersion: 9,
          result: detailFor(sentQty, 9),
        });
      }
      return undefined;
    });

    renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
      entries: ['/pdm/bom?scope=scope-1&bom=bom-1'],
      login: 'pm',
    });

    const qty = await screen.findByLabelText('수량 /k1');
    expect(qty).toHaveValue('1');
    await userEvent.setup().clear(qty);
    await userEvent.setup().type(qty, '1.5');
    await userEvent.setup().click(screen.getByTestId('bom-save'));

    await waitFor(() => {
      expect(putCalls).toHaveLength(1);
    });
    expect(putCalls[0].ifMatch).toBe('"5"');
    expect(putCalls[0].body.lines[0]).toMatchObject({ lineKey: 'k1', quantity: '1.5', sortNo: 10 });

    await waitFor(() => {
      const draft = parseDraft(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.conflict).toEqual({ kind: 'save-rejected', remoteVersion: 8 });
    });
    // 409가 온 뒤 최신본 재조회로 remote 버전을 받았지만 초안·기준 버전은 그대로다.
    await waitFor(() => {
      const draft = parseDraft(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.conflict).toEqual({ kind: 'save-rejected', remoteVersion: 8 });
      expect(draft.baseVersion).toBe(5);
      expect(draft.dirty).toBe(true);
      expect(draft.saveError).toBeNull();
    });
    expect(screen.getByLabelText('수량 /k1')).toHaveValue('1.5');
    expect(putCalls).toHaveLength(1);

    // 사용자가 rebase를 고르기 전에는 자동 재저장하지 않는다.
    await userEvent.setup().click(screen.getByTestId('bom-rebase'));
    await waitFor(() => {
      const draft = parseDraft(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.conflict).toBeNull();
      expect(draft.baseVersion).toBe(8);
      expect(draft.dirty).toBe(true);
    });
    expect(screen.getByLabelText('수량 /k1')).toHaveValue('1.5');
    expect(putCalls).toHaveLength(1);

    await userEvent.setup().click(screen.getByTestId('bom-save'));
    await waitFor(() => {
      expect(putCalls).toHaveLength(2);
    });
    expect(putCalls[1].ifMatch).toBe('"8"');
    expect(putCalls[1].body.lines[0].quantity).toBe('1.5');
    await waitFor(() => {
      const draft = parseDraft(screen.getByTestId('bom-draft').textContent ?? '{}');
      expect(draft.baseVersion).toBe(9);
      expect(draft.dirty).toBe(false);
      expect(draft.conflict).toBeNull();
    });
  });

  it('UI-03 공통 결재함이 PDM과 PMS를 구분해 표시하고 결정함', async () => {
    const pdmApproval: Approval = {
      id: 'app-pdm',
      projectId: 'scope-1',
      projectVersion: 7,
      subjectRef: { module: 'PDM', entityType: 'ECO', entityId: 'eco-1', revisionId: null },
      subjectTitle: 'ECO-1001 플레이트 두께 변경',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-23T01:00:00Z',
      steps: [
        { seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null },
        { seq: 2, approverId: 'u-director', status: 'WAITING', comment: null, decidedAt: null },
      ],
    };
    const pmsApproval: Approval = {
      id: 'app-pms',
      projectId: 'proj-1',
      projectVersion: 3,
      subjectRef: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'del-1', revisionId: 'rev-1' },
      subjectTitle: '시스템 요구사항서',
      requesterId: 'u-pm',
      status: 'PENDING',
      currentSeq: 1,
      submittedAt: '2026-12-22T01:00:00Z',
      steps: [{ seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null }],
    };
    let approved = false;
    const approveCalls: Array<{ ifMatch: string | null; body: unknown }> = [];

    installMockFetch(async (req) => {
      if (req.pathname === '/api/v1/approvals' && req.method === 'GET') {
        const items = approved ? [pmsApproval] : [pdmApproval, pmsApproval];
        return jsonResponse({ items });
      }
      if (req.pathname === '/api/v1/approvals/app-pdm' && req.method === 'GET') {
        return jsonResponse(approved ? { ...pdmApproval, status: 'APPROVED', projectVersion: 8 } : pdmApproval);
      }
      if (req.pathname === '/api/v1/approvals/app-pms' && req.method === 'GET') {
        return jsonResponse(pmsApproval);
      }
      if (req.pathname === '/api/v1/approvals/app-pdm/approve' && req.method === 'POST') {
        approveCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        approved = true;
        return jsonResponse({
          projectId: 'scope-1',
          projectVersion: 8,
          result: { ...pdmApproval, status: 'APPROVED', projectVersion: 8 },
        });
      }
      return undefined;
    });

    renderWithProviders(<ApprovalsPage />, { entries: ['/approvals?box=mine'], login: 'qa' });

    const pdmItem = await screen.findByTestId('approval-item-app-pdm');
    await screen.findByTestId('approval-item-app-pms');
    expect(screen.getByTestId('approval-module-app-pdm')).toHaveTextContent('PDM');
    expect(screen.getByTestId('approval-module-app-pms')).toHaveTextContent('PMS');

    await userEvent.setup().click(pdmItem);
    await waitFor(() => {
      expect(screen.getByTestId('approval-detail-module')).toHaveTextContent('PDM');
    });
    expect(screen.getByTestId('approval-detail')).toHaveTextContent('ECO-1001 플레이트 두께 변경');
    const subjectLink = screen.getByRole('link', { name: /대상 화면 이동/ });
    expect(subjectLink).toHaveAttribute('href', '/pdm/eco?scope=scope-1&eco=eco-1');

    await userEvent.setup().type(screen.getByTestId('approval-comment-input'), 'ECO 발행 승인');
    await userEvent.setup().click(screen.getByTestId('approve-approval-btn'));

    await waitFor(() => {
      expect(approveCalls).toHaveLength(1);
    });
    expect(approveCalls[0]).toEqual({ ifMatch: '"7"', body: { comment: 'ECO 발행 승인' } });
    await waitFor(() => {
      expect(screen.getByTestId('approval-detail')).toHaveTextContent('승인됨');
    });
  });

  it('UI-04 고정 개정 404를 최신본으로 대체하지 않고 표시', async () => {
    const scope = makeScope({ id: 'scope-1' });
    const part = makePart({ id: 'part-1', number: 'P-1001', name: '최신 이름', ownerId: 'u-pm' });
    const detailRequests: string[] = [];

    installMockFetch(async (req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [part] });
      }
      if (req.pathname === `${base}/parts/part-1` && req.method === 'GET') {
        detailRequests.push(req.params.get('revisionId') ?? '<latest>');
        if (req.params.get('revisionId') === 'missing-rev') {
          return apiErrorResponse(404, 'NOT_FOUND', '고정 개정을 찾을 수 없습니다.', [], 'trace-fixed-404');
        }
        return jsonResponse({ scopeVersion: 5, item: part });
      }
      if (req.pathname === `${base}/parts/part-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [part.revision] });
      }
      return undefined;
    });

    renderWithProviders(<PdmPartsPage />, {
      entries: ['/pdm/parts?scope=scope-1&part=part-1&revision=missing-rev'],
      login: 'pm',
    });

    const fixedError = await screen.findByTestId('pdm-part-fixed-revision-error');
    expect(fixedError).toHaveTextContent('요청한 고정 개정을 찾을 수 없습니다. 최신 개정으로 대체하지 않습니다.');
    expect(fixedError).toHaveTextContent('missing-rev');
    expect(screen.getByTestId('api-error-banner')).toHaveTextContent('NOT_FOUND');
    expect(screen.getByTestId('api-error-banner')).toHaveTextContent('trace-fixed-404');
    expect(screen.queryByDisplayValue('최신 이름')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-part-edit-form')).not.toBeInTheDocument();
    expect(detailRequests.length).toBeGreaterThan(0);
    expect(detailRequests.every((value) => value === 'missing-rev')).toBe(true);
  });

  it('UI-04 문서 고정 개정 404도 최신본으로 대체하지 않음', async () => {
    const scope = makeScope({ id: 'scope-1' });
    const doc = {
      id: 'doc-1',
      number: 'DOC-1001',
      title: '최신 문서 제목',
      ownerId: 'u-pm',
      revision: makeRevision(),
      latestRevisionId: 'rev-a1',
      file: null,
      checkout: null,
    };
    const docRequests: string[] = [];

    installMockFetch(async (req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/documents` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [doc] });
      }
      if (req.pathname === `${base}/documents/doc-1` && req.method === 'GET') {
        docRequests.push(req.params.get('revisionId') ?? '<latest>');
        if (req.params.get('revisionId') === 'missing-doc-rev') {
          return apiErrorResponse(404, 'NOT_FOUND', '고정 개정을 찾을 수 없습니다.', [], 'trace-doc-404');
        }
        return jsonResponse({ scopeVersion: 5, item: doc });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [{ revision: doc.revision, file: null }] });
      }
      return undefined;
    });

    renderWithProviders(<PdmDocumentsPage />, {
      entries: ['/pdm/documents?scope=scope-1&doc=doc-1&docRev=missing-doc-rev'],
      login: 'pm',
    });

    const fixedError = await screen.findByTestId('pdm-doc-fixed-revision-error');
    expect(fixedError).toHaveTextContent('최신 개정으로 대체하지 않습니다');
    expect(fixedError).toHaveTextContent('missing-doc-rev');
    expect(screen.queryByDisplayValue('최신 문서 제목')).not.toBeInTheDocument();
    expect(docRequests.length).toBeGreaterThan(0);
    expect(docRequests.every((value) => value === 'missing-doc-rev')).toBe(true);
  });

  it('UI-05 역할별 편집 제한 표시: VIEWER는 읽기 전용', async () => {
    const scope = makeScope({ id: 'scope-1', myRole: 'VIEWER' });
    const part = makePart({ id: 'part-1', ownerId: 'u-pm', name: '제한 품목' });
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [part] });
      }
      if (req.pathname === `${base}/parts/part-1`) return jsonResponse({ scopeVersion: 5, item: part });
      if (req.pathname === `${base}/parts/part-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [part.revision] });
      }
      return undefined;
    });

    renderWithProviders(<PdmPartsPage />, {
      entries: ['/pdm/parts?scope=scope-1&part=part-1'],
      login: 'viewer',
    });

    expect(await screen.findByTestId('pdm-part-readonly-note')).toHaveTextContent('VIEWER');
    expect(screen.getByTestId('pdm-open-create-part-btn')).toBeDisabled();
    expect(await screen.findByTestId('pdm-part-readonly-reason')).toHaveTextContent('편집 역할이 아닙니다');
    expect(screen.getByTestId('pdm-part-readonly-reason')).toHaveTextContent('VIEWER');
    expect(screen.queryByTestId('pdm-part-edit-form')).not.toBeInTheDocument();
  });

  it('UI-05 소유자별 편집 제한 표시: 다른 편집자는 소유자 초안을 고칠 수 없음', async () => {
    const scope = makeScope({ id: 'scope-1', myRole: 'EDITOR' });
    const otherOwnerPart = makePart({ id: 'part-1', ownerId: 'u-pm', name: '피엠 소유 품목' });
    const ownPart = makePart({ id: 'part-2', ownerId: 'u-engineer', name: '내 소유 품목' });
    const partsById: Record<string, typeof otherOwnerPart> = { 'part-1': otherOwnerPart, 'part-2': ownPart };

    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, items: [otherOwnerPart, ownPart] });
      }
      const match = req.pathname.match(/\/parts\/(part-\d+)$/);
      if (match && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, item: partsById[match[1]] });
      }
      const revMatch = req.pathname.match(/\/parts\/(part-\d+)\/revisions$/);
      if (revMatch) {
        return jsonResponse({ scopeVersion: 5, items: [partsById[revMatch[1]].revision] });
      }
      return undefined;
    });

    renderWithProviders(<PdmPartsPage />, {
      entries: ['/pdm/parts?scope=scope-1&part=part-1'],
      login: 'engineer',
    });

    expect(await screen.findByTestId('pdm-part-readonly-reason')).toHaveTextContent('초안 소유자만 편집할 수 있습니다');
    expect(screen.queryByTestId('pdm-part-edit-form')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-open-create-part-btn')).not.toBeDisabled();

    await userEvent.setup().click(screen.getByTestId('pdm-part-row-part-2'));
    await waitFor(() => {
      expect(screen.getByTestId('pdm-part-edit-form')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('pdm-part-readonly-reason')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-part-save-btn')).toBeDisabled();
    expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('내 소유 품목');
  });
});
