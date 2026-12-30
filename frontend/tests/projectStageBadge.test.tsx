import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Project } from '../src/api/types';
import { jsonResponse, stubFetch } from './httpMocks';
import { makeProjectState, renderApp } from './lateWriteHarness';

const stages = [
  ['PLAN', '기획 (PLAN)'],
  ['DESIGN', '설계 (DESIGN)'],
  ['VERIFY', '검증 (VERIFY)'],
  ['LAUNCH', '출시 (LAUNCH)'],
  [null, '—'],
] as const;

describe.each([
  ['/dashboard', 'dashboard-page'],
  ['/projects', 'projects-page'],
])('%s current stage', (route, pageId) => {
  it.each(stages)('renders %s as %s in the fourth column', async (stage, expected) => {
    const projects: Project[] = stages.map(([currentStage]) => {
      const id = currentStage ?? 'completed';
      return {
        ...makeProjectState(id, `Project ${id}`, 1).project,
        currentStage,
        status: currentStage ? 'ACTIVE' : 'COMPLETED',
      };
    });
    stubFetch(({ apiPath }) => {
      if (apiPath === '/projects') return jsonResponse({ items: projects });
      if (apiPath === '/dashboard') {
        return jsonResponse({
          activeCount: 4,
          overdueTaskCount: 0,
          blockingCount: 0,
          pendingMyCount: 0,
          projects: projects.map((p) => ({ ...p, overdueTaskCount: 0, blockingCount: 0 })),
        });
      }
    });

    renderApp(route);
    const page = await screen.findByTestId(pageId);
    const table = await within(page).findByRole('table');
    expect(within(table).getAllByRole('columnheader')[3]).toHaveTextContent('현재 단계');
    const id = stage ?? 'completed';
    const link = within(table).getByRole('link', { name: `CODE-${id}` });
    expect(link).toHaveAttribute('href', `/projects/${id}`);
    const cell = link.closest('tr')!.cells[3];
    expect(cell.textContent).toBe(expected);
    expect(cell.childNodes).toHaveLength(1);
    const badge = cell.firstElementChild!;
    expect(badge.tagName).toBe('SPAN');
    if (stage === null) {
      expect(badge).toHaveClass('text-xs', 'text-[#525252]');
      expect(badge.children).toHaveLength(0);
    } else {
      expect(badge).toHaveClass('bg-[#f4f4f4]', 'text-[#161616]', 'border', 'border-[#c6c6c6]', 'whitespace-nowrap');
      expect(badge.children).toHaveLength(2);
      expect(badge.children[0]).toHaveClass('lucide-circle-minus');
      expect(badge.children[0]).toHaveAttribute('aria-hidden', 'true');
      expect(badge.children[1].tagName).toBe('SPAN');
      expect(badge.children[1].textContent).toBe(expected);
    }
  });
});
