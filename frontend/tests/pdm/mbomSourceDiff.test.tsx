import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MbomSourceDiff } from '../../src/api/types';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { MbomSourceDiffPanel } from '../../src/features/pdm/bom/MbomSourceDiffPanel';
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
  renderWithProviders,
  TestBomView,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const DIFF = `${BASE}/boms/mbom-1/source-diff`;

const view = (revisionId: string, revisionLabel: string) => ({ ebomBomId: 'ebom-1', ebomRevisionId: revisionId, revisionLabel, iteration: 1 });

const result = (overrides: Partial<MbomSourceDiff>): MbomSourceDiff => ({
  bomId: 'mbom-1',
  mbomRevisionId: 'm-a1',
  source: view('e-a1', 'A.1'),
  target: view('e-c1', 'C.1'),
  status: 'CHANGES',
  entries: [],
  ...overrides,
});

const revision = (revisionId: string, revisionLabel: string, state: 'RELEASED' | 'IN_WORK') =>
  makeRevision({ revisionId, revisionLabel, state });

const mbomLines = [
  makeLine({ lineKey: 'm1', sortNo: 1, childPartNumber: 'M-X', quantity: '3' }),
  makeLine({ lineKey: 'm4', sortNo: 4, childPartNumber: 'M-X', quantity: '6' }),
  makeLine({ lineKey: 'm2', sortNo: 2, childPartNumber: 'M-Y', quantity: '5' }),
];

function install(diff: (req: MockRequest) => Response, extra?: (req: MockRequest) => Response | undefined) {
  const requests: MockRequest[] = [];
  installMockFetch((req) => {
    requests.push(req);
    if (req.pathname === DIFF) return diff(req);
    if (req.pathname === `${BASE}/boms/ebom-1/revisions`) {
      return jsonResponse({
        scopeVersion: 9,
        items: [revision('e-d1', 'D.1', 'IN_WORK'), revision('e-c1', 'C.1', 'RELEASED'), revision('e-b1', 'B.1', 'RELEASED'), revision('e-a1', 'A.1', 'RELEASED')],
      });
    }
    return extra?.(req);
  });
  return requests;
}

const panel = () => <MbomSourceDiffPanel scopeId="scope-1" bomId="mbom-1" mbomRevisionId="m-a1" scopeVersion={9} lines={mbomLines} />;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MBOM 원본 비교 패널', () => {
  it('원본 행마다 분할·병합된 MBOM 행, 대응 없는 새 행, 사라진 행을 구분해 보여 준다', async () => {
    const x = makeLine({ lineKey: 'e1', childPartNumber: 'P-X', quantity: '9' });
    const y = makeLine({ lineKey: 'e2', childPartNumber: 'P-Y', quantity: '2' });
    const w = makeLine({ lineKey: 'e4', childPartNumber: 'P-W' });
    const requests = install(() =>
      jsonResponse({
        scopeVersion: 9,
        item: result({
          entries: [
            { sourceLineKey: 'e1', kinds: ['QUANTITY_CHANGED'], before: x, after: { ...x, quantity: '10' }, lineKeys: ['m1', 'm4'] },
            { sourceLineKey: 'e2', kinds: ['REMOVED'], before: y, after: null, lineKeys: ['m2'] },
            { sourceLineKey: 'e3', kinds: ['REVISION_CHANGED'], before: { ...y, childBomRevisionId: 'b1' }, after: { ...y, childBomRevisionId: 'b2' }, lineKeys: [] },
            { sourceLineKey: 'e4', kinds: ['ADDED'], before: null, after: w, lineKeys: [] },
          ],
        }),
      }),
    );
    renderWithProviders(panel());

    const split = await screen.findByTestId('pdm-mbom-source-diff-entry-e1');
    expect(within(split).getByText('영향받는 MBOM 행')).toBeInTheDocument();
    expect(within(split).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('M-X 볼트 · 3 EA'),
      expect.stringContaining('M-X 볼트 · 6 EA'),
    ]);
    const removed = screen.getByTestId('pdm-mbom-source-diff-entry-e2');
    expect(within(removed).getByText('사라진 원본 행에 대응된 MBOM 행')).toBeInTheDocument();
    expect(removed).toHaveTextContent('M-Y');
    const pinned = screen.getByTestId('pdm-mbom-source-diff-entry-e3');
    expect(pinned).toHaveTextContent('하위 BOM의 고정 개정이 바뀌었습니다.');
    expect(pinned).toHaveTextContent('대응된 MBOM 행이 없습니다.');
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-e4')).toHaveTextContent('대응 없음: 새 원본 행입니다.');
    expect(screen.getByTestId('pdm-mbom-source-diff-versions')).toHaveTextContent('고정한 원본 A.1 → 비교 대상 C.1');
    expect(requests.every((req) => req.method === 'GET')).toBe(true);
  });

  it('새 개정이 없으면 "차이 없음"이 아니라 "새 개정 없음"이다', async () => {
    install(() => jsonResponse({ scopeVersion: 9, item: result({ status: 'NO_NEW_REVISION', target: view('e-a1', 'A.1') }) }));
    renderWithProviders(panel());

    expect(await screen.findByText('새 개정 없음')).toBeInTheDocument();
    expect(screen.queryByText('차이 없음')).not.toBeInTheDocument();
  });

  it('원본이 아닌 발행 개정만 고를 수 있고 고른 개정을 대상으로 다시 비교한다', async () => {
    const requests = install((req) =>
      jsonResponse({
        scopeVersion: 9,
        item:
          req.params.get('targetEbomRevisionId') === 'e-b1'
            ? result({ status: 'NO_CHANGE', target: view('e-b1', 'B.1') })
            : result({ status: 'NO_NEW_REVISION', target: view('e-a1', 'A.1') }),
      }),
    );
    renderWithProviders(panel());
    const select = await screen.findByTestId('pdm-mbom-source-diff-target');
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['최신 발행본', 'C.1', 'B.1']);

    await userEvent.selectOptions(select, 'e-b1');

    expect(await screen.findByText('차이 없음')).toBeInTheDocument();
    const last = requests.filter((req) => req.pathname === DIFF).at(-1)!;
    expect(last.params.get('mbomRevisionId')).toBe('m-a1');
    expect(last.params.get('targetEbomRevisionId')).toBe('e-b1');
  });

  it('조회가 실패하면 오류를 보이고 결과를 지어내지 않는다', async () => {
    install(() => apiErrorResponse(404, 'NOT_FOUND', '원본을 찾을 수 없습니다.'));
    renderWithProviders(panel());

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-result')).not.toBeInTheDocument();
  });

  it.each([
    ['MBOM', true],
    ['EBOM', false],
  ] as const)('BOM 상세는 %s일 때만 패널을 %s로 끼운다', async (usage, shown) => {
    const root = makeRevision({ revisionId: 'rev-root-a1' });
    const detail = makeBomDetail({ id: 'mbom-1', usage, revision: makeRevision({ revisionId: 'm-a1' }), lines: mbomLines });
    const requests = install(
      () => jsonResponse({ scopeVersion: 9, item: result({ status: 'NO_NEW_REVISION', target: view('e-a1', 'A.1') }) }),
      (req) => {
        const bom = `${BASE}/boms/mbom-1`;
        if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
        if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 9, items: [] });
        if (req.pathname === bom) return jsonResponse({ scopeVersion: 9, item: detail });
        if (req.pathname === `${bom}/tree`) return jsonResponse({ scopeVersion: 9, item: makeBomTree({ bomId: 'mbom-1' }) });
        if (req.pathname === `${bom}/revisions`) return jsonResponse({ scopeVersion: 9, items: [detail.revision] });
        if (req.pathname === `${BASE}/parts/part-root`) {
          return jsonResponse({ scopeVersion: 9, item: makePart({ id: 'part-root', number: 'P-ROOT', revision: root }) });
        }
        return undefined;
      },
    );
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=mbom-1'] });

    await screen.findByTestId('pdm-bom-diff-panel');
    if (shown) {
      expect(await screen.findByText('새 개정 없음')).toBeInTheDocument();
    } else {
      expect(screen.queryByTestId('pdm-mbom-source-diff-panel')).not.toBeInTheDocument();
      expect(requests.some((req) => req.pathname === DIFF)).toBe(false);
    }
  });
});
