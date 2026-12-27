import { Suspense } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { installMockFetch, jsonResponse, makeBomDetail, makeScope, renderWithProviders } from './testUtils';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(['?scope=A&bom=bomA&bomRev=rev-a1', '?bom=bomA'])(
  '범위 B로 주소를 교체하는 중 다시 새로고침해도 A의 BOM을 B에서 조회하지 않는다 (%s)',
  async query => {
    const a = makeScope({ id: 'A' });
    const b = makeScope({ id: 'B' });
    const base = '/api/v1/pdm/scopes';
    const reads: string[] = [];
    const nextScopes = deferred<Response>();
    const refreshing = deferred<Response>();
    let scopeReads = 0;
    installMockFetch(({ pathname, path }) => {
      if (pathname === base) {
        scopeReads++;
        if (scopeReads === 1) return jsonResponse({ items: [a, b] });
        return scopeReads === 2 ? nextScopes.promise : refreshing.promise;
      }
      if (pathname.startsWith(base + '/')) reads.push(path);
      if (pathname === base + '/A/boms' || pathname === base + '/B/boms') {
        const id = pathname === base + '/A/boms' ? 'bomA' : 'bomB';
        return jsonResponse({ scopeVersion: 5, items: [makeBomDetail({ id })] });
      }
      // 응답이나 취소 여부와 무관하게 상세·개정 조회 시작을 센다.
      if (pathname.includes('/boms/')) return new Promise<Response>(() => {});
    });

    // 목록 갱신은 그대로 두고 라우터의 B 주소 반영만 분리한다.
    const navigation = deferred<void>();
    let hold = true;
    function Route() {
      const { search } = useLocation();
      if (hold && search === '?scope=B') throw navigation.promise;
      return <output data-testid="route">{search}</output>;
    }
    renderWithProviders(
      <Suspense fallback={null}><Route /><PdmBomPage /></Suspense>,
      { entries: ['/pdm/bom' + query] },
    );
    const refresh = () => fireEvent.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await screen.findByTestId('pdm-bom-row-bomA');
    const bound = query.includes('scope=') ? query : '?bom=bomA&scope=A';
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent(bound));
    expect(reads).toContain(base + '/A/boms/bomA' + (query.includes('bomRev') ? '?revisionId=rev-a1' : ''));
    expect(reads).toContain(base + '/A/boms/bomA/revisions');

    refresh();
    await act(async () => nextScopes.resolve(jsonResponse({ items: [b] })));
    expect(screen.getByTestId('pdm-scope-select')).toHaveValue('B');
    expect(screen.getByTestId('route')).toHaveTextContent(bound);
    refresh();
    expect(scopeReads).toBe(3);
    hold = false;
    await act(async () => navigation.resolve());
    await act(async () => refreshing.resolve(jsonResponse({ items: [b] })));

    await screen.findByTestId('pdm-bom-row-bomB');
    expect(screen.getByTestId('route').textContent).toBe('?scope=B');
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    expect(reads.filter(path => path.startsWith(base + '/B/boms/bomA'))).toEqual([]);
  },
);
