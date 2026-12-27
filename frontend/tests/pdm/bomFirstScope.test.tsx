import { Suspense } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { installMockFetch, jsonResponse, makeBomDetail, makeScope, renderWithProviders } from './testUtils';

it.each(['B', 'A', ''])('생략 링크의 첫 주소 반영 전 범위 목록이 [%s]로 바뀐다', async nextId => {
  const a = makeScope({ id: 'A' });
  const b = makeScope({ id: 'B' });
  const base = '/api/v1/pdm/scopes';
  const query = '?bom=bomA&bomRev=revA&q=abc';
  const reads: string[] = [];
  let items = [a, b];
  const fetch = installMockFetch(({ pathname, path }) => {
    if (pathname === base) return jsonResponse({ items });
    if (pathname === base + '/A/boms' || pathname === base + '/B/boms') {
      const id = pathname === base + '/A/boms' ? 'bomA' : 'bomB';
      return jsonResponse({ scopeVersion: 5, items: [makeBomDetail({ id })] });
    }
    if (pathname.includes('/boms/')) {
      reads.push(path.slice(base.length));
      return new Promise<Response>(() => {});
    }
  });

  // 최초 A 주소 교체만 보류한다. 이때도 목록을 새로고침할 수 있다.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let hold = true;
  function Route() {
    const { search } = useLocation();
    const navigate = useNavigate();
    if (hold && search === query + '&scope=A') throw pending;
    return <button data-testid="route" onClick={() => navigate('?bom=bomB')}>{search}</button>;
  }
  renderWithProviders(
    <Suspense fallback={null}><Route /><PdmBomPage /></Suspense>,
    { entries: ['/pdm/bom' + query] },
  );
  const route = () => screen.getByTestId('route').textContent;
  await screen.findByTestId('pdm-bom-row-bomA');
  expect(route()).toBe(query);
  const initial = ['/A/boms/bomA?revisionId=revA', '/A/boms/bomA/revisions'];
  expect(reads).toEqual(initial);

  items = [a, b].filter(item => item.id === nextId);
  await act(async () => { fireEvent.click(screen.getByTestId('pdm-scope-refresh-btn')); });
  expect(screen.getByTestId('pdm-scope-select')).toHaveValue(nextId);
  hold = false;
  await act(async () => release());
  expect(reads).toEqual(initial);
  if (nextId === 'A') {
    expect(route()).toBe(query + '&scope=A');
    expect(screen.getByTestId('pdm-bom-container')).toBeInTheDocument();
  } else {
    expect(route()).toBe(nextId ? '?q=abc&scope=B' : '?q=abc');
    expect(screen.queryByTestId('pdm-bom-container')).toBeNull();
    if (nextId === 'B') {
      await screen.findByTestId('pdm-bom-row-bomB');
      fireEvent.click(screen.getByTestId('route'));
      await waitFor(() => expect(route()).toBe('?bom=bomB&scope=B'));
      expect(reads).toEqual([...initial, '/B/boms/bomB', '/B/boms/bomB/revisions']);
    }
  }
  expect(fetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toEqual([]);
});
