import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { PublicSettingsProvider } from '../../src/context/PublicSettingsContext';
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

it('requires both reviewed root revision identifiers', () => {
  expectTypeOf<MbomSourceDiff['sourceRootPartRevisionId']>().toEqualTypeOf<string>();
  expectTypeOf<MbomSourceDiff['targetRootPartRevisionId']>().toEqualTypeOf<string>();
});

const BASE = '/api/v1/pdm/scopes/scope-1';
const DIFF = `${BASE}/boms/mbom-1/source-diff`;

const view = (revisionId: string, revisionLabel: string) => ({ ebomBomId: 'ebom-1', ebomRevisionId: revisionId, revisionLabel, iteration: 1 });

const result = (overrides: Partial<MbomSourceDiff>): MbomSourceDiff => ({
  bomId: 'mbom-1',
  mbomRevisionId: 'm-a1',
  source: view('e-a1', 'A.1'),
  target: view('e-c1', 'C.1'),
  sourceRootPartRevisionId: 'root-A',
  targetRootPartRevisionId: 'root-C',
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

function install(diff: (req: MockRequest) => Response | Promise<Response>, extra?: (req: MockRequest) => Response | Promise<Response> | undefined) {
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
    expect(within(split).getByText('(정렬 1)')).toHaveClass('whitespace-nowrap');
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
    const detail = makeBomDetail({ id: 'mbom-1', usage, source: shown ? view('e-a1', 'A.1') : null, revision: makeRevision({ revisionId: 'm-a1' }), lines: mbomLines });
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

  it('20건을 넘는 비교 행은 20건씩 나눠 보여 주고 대상 개정을 바꾸면 20건으로 초기화한다', async () => {
    const makeEntries = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const num = idx + 1;
        const line = makeLine({ lineKey: `${prefix}-${num}`, childPartNumber: `P-${prefix}-${num}` });
        return {
          sourceLineKey: `${prefix}-${num}`,
          kinds: ['ADDED' as const],
          before: null,
          after: line,
          lineKeys: [],
        };
      });

    install((req) => {
      if (req.params.get('targetEbomRevisionId') === 'e-b1') {
        return jsonResponse({
          scopeVersion: 9,
          item: result({ target: view('e-b1', 'B.1'), entries: makeEntries('b', 25) }),
        });
      }
      return jsonResponse({
        scopeVersion: 9,
        item: result({ target: view('e-c1', 'C.1'), entries: makeEntries('c', 45) }),
      });
    });

    const user = userEvent.setup();
    renderWithProviders(panel());

    await screen.findByTestId('pdm-mbom-source-diff-entry-c-1');
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-c-20')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-entry-c-21')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-mbom-source-diff-pagination-summary')).toHaveTextContent('20 / 45건 표시 중');
    expect(screen.getByTestId('pdm-mbom-source-diff-load-more')).toHaveTextContent('더 보기 (25건 남음)');

    await user.click(screen.getByTestId('pdm-mbom-source-diff-load-more'));
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-c-40')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-entry-c-41')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-mbom-source-diff-load-more')).toHaveTextContent('더 보기 (5건 남음)');

    await user.click(screen.getByTestId('pdm-mbom-source-diff-load-more'));
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-c-45')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-load-more')).not.toBeInTheDocument();

    await user.selectOptions(screen.getByTestId('pdm-mbom-source-diff-target'), 'e-b1');
    await screen.findByTestId('pdm-mbom-source-diff-entry-b-1');
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-b-20')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-entry-b-21')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-mbom-source-diff-load-more')).toHaveTextContent('더 보기 (5건 남음)');
  });

  it('공개 설정이 10이면 45건 중 10건을 보이고 더 보기·다시 비교·대상 전환에 같은 건수를 쓴다', async () => {
    const entries = Array.from({ length: 45 }, (_, i) => ({
      sourceLineKey: String(i), kinds: ['ADDED' as const], before: null, after: makeLine({ sortNo: i }), lineKeys: [],
    }));
    const requests = install(
      () => jsonResponse({ scopeVersion: 9, item: result({ entries }) }),
      (req) => req.apiPath === '/settings/public' ? jsonResponse({ UI_DEFAULT_PAGE_SIZE: 10 }) : undefined,
    );
    const user = userEvent.setup();
    renderWithProviders(<PublicSettingsProvider>{panel()}</PublicSettingsProvider>);
    const visible = () => screen.getAllByTestId(/^pdm-mbom-source-diff-entry-/).map((row) => row.dataset.testid);
    await screen.findByText('10 / 45건 표시 중');
    const more = screen.getByRole('button', { name: '더 보기 (35건 남음)' });
    more.focus();
    await user.keyboard('{Enter}');
    expect(visible()).toEqual(entries.slice(0, 20).map((row) => `pdm-mbom-source-diff-entry-${row.sourceLineKey}`));
    expect(requests.filter((req) => req.pathname === DIFF)).toHaveLength(1);
    await user.click(screen.getByTestId('pdm-mbom-source-diff-reload'));
    await screen.findByText('10 / 45건 표시 중');
    await user.click(screen.getByTestId('pdm-mbom-source-diff-load-more'));
    await user.selectOptions(screen.getByTestId('pdm-mbom-source-diff-target'), 'e-b1');
    await screen.findByText('10 / 45건 표시 중');
    expect(visible()).toHaveLength(10);
    expect(requests.filter((req) => req.apiPath === '/settings/public')).toHaveLength(1);
    expect(requests.filter((req) => req.pathname === DIFF)).toHaveLength(3);
  });

  it('개정 전환과 재조회 뒤 늦게 도착한 이전 비교 응답은 폐기한다', async () => {
    const deferred = () => {
      let resolve!: (res: Response) => void;
      const promise = new Promise<Response>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const entryResponse = (targetId: string, label: string, partNumber: string) =>
      jsonResponse({
        scopeVersion: 9,
        item: result({
          target: view(targetId, label),
          entries: [
            {
              sourceLineKey: partNumber,
              kinds: ['ADDED'],
              before: null,
              after: makeLine({ lineKey: partNumber, childPartNumber: partNumber }),
              lineKeys: [],
            },
          ],
        }),
      });

    const pendingB = deferred();
    const pendingC = deferred();
    const reload1 = deferred();
    const reload2 = deferred();
    let reloadCount = 0;

    install((req) => {
      const targetId = req.params.get('targetEbomRevisionId');
      if (targetId === 'e-b1') return pendingB.promise;
      if (targetId === 'e-c1') {
        reloadCount += 1;
        if (reloadCount === 1) return pendingC.promise;
        if (reloadCount === 2) return reload1.promise;
        return reload2.promise;
      }
      return entryResponse('e-c1', 'C.1', 'P-INITIAL');
    });

    const user = userEvent.setup();
    renderWithProviders(panel());
    await screen.findByTestId('pdm-mbom-source-diff-entry-P-INITIAL');

    const select = screen.getByTestId('pdm-mbom-source-diff-target');
    await user.selectOptions(select, 'e-b1');
    await user.selectOptions(select, 'e-c1');

    await act(async () => {
      pendingC.resolve(entryResponse('e-c1', 'C.1', 'P-TARGET-C'));
    });
    expect(await screen.findByTestId('pdm-mbom-source-diff-entry-P-TARGET-C')).toBeInTheDocument();

    await act(async () => {
      pendingB.resolve(entryResponse('e-b1', 'B.1', 'P-STALE-B'));
    });
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-P-TARGET-C')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-entry-P-STALE-B')).not.toBeInTheDocument();

    const reloadBtn = screen.getByTestId('pdm-mbom-source-diff-reload');
    await user.click(reloadBtn);
    await user.click(reloadBtn);

    await act(async () => {
      reload2.resolve(entryResponse('e-c1', 'C.1', 'P-RELOAD-2'));
    });
    expect(await screen.findByTestId('pdm-mbom-source-diff-entry-P-RELOAD-2')).toBeInTheDocument();

    await act(async () => {
      reload1.resolve(entryResponse('e-c1', 'C.1', 'P-RELOAD-1'));
    });
    expect(screen.getByTestId('pdm-mbom-source-diff-entry-P-RELOAD-2')).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-mbom-source-diff-entry-P-RELOAD-1')).not.toBeInTheDocument();
  });

  it('BOM 상세에서 다시 조회를 누르면 scopeVersion이 같아도 원본 비교를 다시 불러온다', async () => {
    const root = makeRevision({ revisionId: 'rev-root-a1' });
    const detail = makeBomDetail({ id: 'mbom-1', usage: 'MBOM', source: view('e-a1', 'A.1'), revision: makeRevision({ revisionId: 'm-a1' }), lines: mbomLines });
    let diffSeq = 0;

    const requests = install(
      () => {
        diffSeq += 1;
        const partNumber = diffSeq === 1 ? 'P-BEFORE' : 'P-AFTER';
        return jsonResponse({
          scopeVersion: 9,
          item: result({
            entries: [
              {
                sourceLineKey: partNumber,
                kinds: ['ADDED'],
                before: null,
                after: makeLine({ lineKey: partNumber, childPartNumber: partNumber }),
                lineKeys: [],
              },
            ],
          }),
        });
      },
      (req) => {
        const bom = `${BASE}/boms/mbom-1`;
        if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: 9 })] });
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

    const user = userEvent.setup();
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=mbom-1'] });

    expect(await screen.findByTestId('pdm-mbom-source-diff-entry-P-BEFORE')).toBeInTheDocument();
    expect(requests.filter((req) => req.pathname === DIFF)).toHaveLength(1);

    await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    expect(await screen.findByTestId('pdm-mbom-source-diff-entry-P-AFTER')).toBeInTheDocument();
    await waitFor(() => expect(requests.filter((req) => req.pathname === DIFF)).toHaveLength(2));
  });
});
