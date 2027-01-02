import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, onTestFinished, vi } from 'vitest';
import { SessionProvider } from '../../src/context/SessionContext';
import type {
  BomDetail,
  BomLineView,
  BomTree,
  BomTreeNode,
  Part,
  PdmRevisionView,
  PdmScope,
} from '../../src/api/types';
import type { BomViewProps } from '../../src/features/pdm/contract/bomView';
import {
  apiErrorResponse as baseApiErrorResponse,
  DEFAULT_DEMO_USERS,
  jsonResponse,
  stubFetch,
  type MockHandler,
  type MockRequest,
} from '../httpMocks';

export { jsonResponse, type MockHandler, type MockRequest };
export const DEMO_USERS = DEFAULT_DEMO_USERS;

export function apiErrorResponse(
  status: number,
  code: string,
  message = code,
  violations: Array<{ code: string; message: string; field?: string; entityId?: string }> = [],
  traceId = 'trace-pdm-test',
): Response {
  return baseApiErrorResponse(status, code, message, violations, traceId);
}

export function installMockFetch(handler: MockHandler) {
  return stubFetch(handler, {
    users: DEMO_USERS,
    emptyProjects: true,
    fallback: (req) => apiErrorResponse(404, 'NOT_FOUND', `unhandled ${req.method} ${req.pathname}`),
  });
}

export function renderWithProviders(ui: React.ReactElement, options: { entries?: string[]; login?: string } = {}) {
  const { entries = ['/'], login = 'pm' } = options;
  return render(
    <MemoryRouter initialEntries={entries}>
      <SessionProvider initialLogin={login}>{ui}</SessionProvider>
    </MemoryRouter>,
  );
}

/** 검색 입력이 멈춘 뒤 요청을 보낼 때까지의 시간. 화면의 값을 가져오지 않아야 시간이 바뀐 것을 알 수 있다. */
const SEARCH_DELAY_MS = 300;

/**
 * 검색어를 한 글자씩 넣고, 마지막 글자 뒤 0.3초가 되기 전에는 아무것도 보내지 않고 그때 한 번만 보내는지 확인한다.
 * 가짜 시계는 여기서만 쓴다. 돌아온 뒤에는 findBy와 waitFor를 평소처럼 쓸 수 있다.
 */
export async function typeAndCheckSearchDelay(input: HTMLElement, text: string, sentSearches: () => number) {
  const before = sentSearches();
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (let end = 1; end <= text.length; end += 1) {
      await pass(SEARCH_DELAY_MS - 1);
      fireEvent.change(input, { target: { value: text.slice(0, end) } });
    }
    await pass(SEARCH_DELAY_MS - 1);
    expect(sentSearches()).toBe(before);
    await pass(1);
    expect(sentSearches()).toBe(before + 1);
  } finally {
    vi.useRealTimers();
  }
}

export function makeRevision(overrides: Partial<PdmRevisionView> = {}): PdmRevisionView {
  return {
    revisionId: 'rev-a1',
    revisionLabel: 'A.1',
    iteration: 1,
    sequenceNo: 1,
    state: 'IN_WORK',
    createdBy: 'u-pm',
    createdAt: '2026-12-23T00:00:00Z',
    note: null,
    ...overrides,
  };
}

export function makeScope(overrides: Partial<PdmScope> = {}): PdmScope {
  return {
    id: 'scope-1',
    code: 'PDM-001',
    name: '메인 PDM 범위',
    ownerId: 'u-pm',
    myRole: 'MANAGER',
    scopeVersion: 5,
    ...overrides,
  };
}

export function makePart(overrides: Partial<Part> = {}): Part {
  const revision = overrides.revision ?? makeRevision();
  return {
    id: 'part-1',
    number: 'P-1001',
    ownerId: 'u-pm',
    name: '구동 플레이트',
    description: '알루미늄 플레이트',
    unit: 'EA',
    revision,
    latestRevisionId: revision.revisionId,
    ...overrides,
  };
}

export function makeLine(overrides: Partial<BomLineView> = {}): BomLineView {
  return {
    lineKey: 'k1',
    sortNo: 10,
    childPartId: 'part-child',
    childPartNumber: 'P-2001',
    childPartName: '볼트',
    childPartRevisionId: 'rev-child-a1',
    childPartRevisionLabel: 'A.1',
    childPartIteration: 1,
    childBomId: null,
    childBomRevisionId: null,
    quantity: '1',
    unit: 'EA',
    note: null,
    ...overrides,
  };
}

export function makeBomDetail(overrides: Partial<BomDetail> = {}): BomDetail {
  const revision = overrides.revision ?? makeRevision();
  return {
    id: 'bom-1',
    usage: 'EBOM',
    ownerId: 'u-pm',
    rootPartId: 'part-root',
    rootPartNumber: 'P-ROOT',
    rootPartName: '상위 조립품',
    rootPartRevisionId: 'rev-root-a1',
    revision,
    latestRevisionId: revision.revisionId,
    lines: [makeLine()],
    ...overrides,
  };
}

export function makeTreeNode(overrides: Partial<BomTreeNode> = {}): BomTreeNode {
  const line = overrides.line ?? makeLine();
  return {
    path: ['k1'],
    depth: 1,
    line,
    totalQuantity: line.quantity,
    ...overrides,
  };
}

export function makeBomTree(overrides: Partial<BomTree> = {}): BomTree {
  return {
    bomId: 'bom-1',
    bomRevisionId: 'rev-a1',
    rootPartId: 'part-root',
    rootPartRevisionId: 'rev-root-a1',
    nodes: [makeTreeNode()],
    ...overrides,
  };
}

/** 상세와 같은 시점의 직속 행만 가진 트리. 화면은 상세와 어긋난 트리를 합치지 않는다. */
export function bomTreeOf(detail: BomDetail, overrides: Partial<BomTree> = {}): BomTree {
  return makeBomTree({
    bomId: detail.id,
    bomRevisionId: detail.revision.revisionId,
    rootPartId: detail.rootPartId,
    rootPartRevisionId: detail.rootPartRevisionId,
    nodes: detail.lines.map((line) => makeTreeNode({ path: [line.lineKey], line })),
    ...overrides,
  });
}

/** D의 실제 BomView 대신 컨테이너 계약을 검증하는 테스트 전용 표시 컴포넌트. */
export const TestBomView: React.FC<BomViewProps> = (props) => {
  const { load, root, rows, selectedKey, permission, draft } = props;
  return (
    <div data-testid="test-bom-view">
      <output data-testid="bom-load-kind">{load.kind}</output>
      {load.kind === 'loading' && <div data-testid="bom-loading">로딩 중</div>}
      {load.kind === 'error' && (
        <div data-testid="bom-load-error">
          {load.error.message}|{load.error.traceId ?? ''}
        </div>
      )}
      {load.kind === 'ready' && (
        <>
          <output data-testid="bom-refreshing">{String(load.refreshing)}</output>
          <output data-testid="bom-refresh-error">
            {load.refreshError ? `${load.refreshError.message}|${load.refreshError.traceId ?? ''}` : ''}
          </output>
        </>
      )}
      <output data-testid="bom-context-key">{props.contextKey}</output>
      <output data-testid="bom-permission">
        {permission.mode === 'edit' ? 'edit' : `readonly:${permission.reason}`}
      </output>
      <output data-testid="bom-selected-key">{selectedKey ?? ''}</output>
      <output data-testid="bom-draft">
        {draft
          ? JSON.stringify({
              dirty: draft.dirty,
              baseVersion: draft.baseVersion,
              saving: draft.saving,
              saveError: draft.saveError,
              conflict: draft.conflict,
              fieldErrors: draft.fieldErrors,
            })
          : 'null'}
      </output>
      {root && (
        <div data-testid="bom-root">
          {root.number}|{root.partRevision}|{root.bomRevision}|{root.state}
        </div>
      )}
      <div data-testid="bom-rows">
        {rows.map((row) => (
          <div
            key={row.pathKey}
            data-testid={`bom-row-${row.pathKey}`}
            data-path={row.pathKey}
            data-parent={row.parentKey}
            data-depth={row.depth}
            data-editable={String(row.editable)}
            data-change={row.change ?? ''}
            data-total={row.totalQuantity}
            data-line-key={row.lineKey}
            data-part-id={row.partId}
          >
            <button
              type="button"
              data-testid={`bom-select-${row.pathKey}`}
              aria-pressed={selectedKey === row.pathKey}
              onClick={() => props.onSelect(row.pathKey)}
            >
              {row.number} {row.name} {row.partRevision}
            </button>
            {row.editable && draft && (
              <>
                <input
                  aria-label={`수량 ${row.pathKey}`}
                  data-testid={`bom-qty-${row.pathKey}`}
                  value={row.quantity}
                  onChange={(e) => props.onEditLine(row.lineKey, { quantity: e.target.value })}
                />
                <input
                  aria-label={`단위 ${row.pathKey}`}
                  data-testid={`bom-unit-${row.pathKey}`}
                  value={row.unit}
                  onChange={(e) => props.onEditLine(row.lineKey, { unit: e.target.value })}
                />
                <button
                  type="button"
                  data-testid={`bom-remove-${row.pathKey}`}
                  onClick={() => props.onRemoveLine(row.lineKey)}
                >
                  제거
                </button>
                <button
                  type="button"
                  data-testid={`bom-replace-${row.pathKey}`}
                  onClick={() => props.onReplaceComponent(row.lineKey)}
                >
                  교체
                </button>
              </>
            )}
          </div>
        ))}
      </div>
      <div>
        <button type="button" data-testid="bom-add-line" onClick={props.onAddLine}>
          라인 추가
        </button>
        <button type="button" data-testid="bom-save" onClick={props.onSave}>
          저장
        </button>
        <button type="button" data-testid="bom-discard" onClick={props.onDiscard}>
          버리기 명령
        </button>
        <button type="button" data-testid="bom-rebase" onClick={props.onRebase}>
          내 변경 유지
        </button>
        <button type="button" data-testid="bom-reload" onClick={props.onReload}>
          다시 조회
        </button>
        <button
          type="button"
          data-testid="bom-open-part"
          onClick={() => root && props.onOpenPart(root.partId, root.partRevisionId)}
        >
          품목 열기
        </button>
      </div>
    </div>
  );
};

/**
 * 테스트가 넣은 Blob URL 대역에 만든 URL과 해제한 URL의 기록을 붙이고, 대역을 지우는 함수를 돌려준다.
 * 공통 정리(setup.ts)의 vi.restoreAllMocks가 vi.fn의 호출 기록을 비우므로 따로 적는다.
 */
export function trackBlobUrlMocks() {
  const { createObjectURL, revokeObjectURL } = URL;
  const pending: string[] = [];
  const replace = (name: 'createObjectURL' | 'revokeObjectURL', value: unknown) =>
    Object.defineProperty(URL, name, { value, configurable: true, writable: true });
  replace('createObjectURL', (blob: Blob) => {
    const url = createObjectURL(blob);
    pending.push(url);
    return url;
  });
  replace('revokeObjectURL', (url: string) => {
    revokeObjectURL(url);
    const index = pending.indexOf(url);
    if (index >= 0) pending.splice(index, 1);
  });

  /**
   * 내려받기는 1초 뒤 타이머에서 URL을 해제하므로, 바로 지우면 그 타이머가 없는 함수를 불러 실행이 실패한다.
   * 화면을 내려 미리보기 URL을 해제하고, 만든 횟수만큼 모두 해제된 뒤에 지운다. 같은 URL을 여러 번 만들어도 횟수로 센다.
   */
  return async function removeBlobUrlMocks(timeout = 3000) {
    try {
      cleanup();
      await waitFor(() => expect(pending, '해제되지 않은 Blob URL').toEqual([]), { timeout });
    } finally {
      Reflect.deleteProperty(URL, 'createObjectURL');
      Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  };
}

/**
 * 지금 테스트가 끝나면 Blob URL 대역을 지우도록 예약한다. 테스트나 beforeEach에서 대역을 넣은 바로 뒤에 부른다.
 * finally에서 기다리면 대기 실패가 원래 실패를 덮고, afterEach에서 기다리면 대기 실패가 공통 정리를 건너뛰게 한다.
 * onTestFinished는 공통 정리 뒤에 실행되고, 여기서 난 실패는 원래 실패에 더해진다.
 */
export function removeBlobUrlMocksAfterTest() {
  const removeBlobUrlMocks = trackBlobUrlMocks();
  onTestFinished(() => removeBlobUrlMocks());
}
