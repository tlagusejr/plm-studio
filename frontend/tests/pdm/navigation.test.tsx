import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { AppRoutes } from '../../src/App';
import { installMockFetch, jsonResponse, makeScope, renderWithProviders } from './testUtils';

describe('PDM navigation and routes', () => {
  it('exposes real PDM navigation without planned badges and routes /pdm to parts', async () => {
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ id: 'scope-1' })] });
      }
      if (req.pathname === '/api/v1/pdm/scopes/scope-1/parts') {
        return jsonResponse({ scopeVersion: 5, items: [] });
      }
      return undefined;
    });

    renderWithProviders(<AppRoutes />, { entries: ['/pdm'], login: 'pm' });

    await waitFor(() => {
      expect(screen.getByTestId('pdm-parts-page')).toBeInTheDocument();
    });
    const nav = screen.getByRole('navigation', { name: '주 메뉴' });
    expect(nav.querySelector('a[href="/pdm/parts"]')).not.toBeNull();
    expect(nav.querySelector('a[href="/pdm/bom"]')).not.toBeNull();
    expect(nav.querySelector('a[href="/pdm/documents"]')).not.toBeNull();
    expect(nav.querySelector('a[href="/pdm/eco"]')).not.toBeNull();
    expect(nav.querySelector('a[href="/pdm/ecn"]')).not.toBeNull();
    expect(screen.queryByText('2차 확장 예정')).not.toBeInTheDocument();
    expect(screen.queryByText('예정')).not.toBeInTheDocument();
    expect(await screen.findByText('등록된 품목이 없습니다.')).toBeInTheDocument();
  });
});
