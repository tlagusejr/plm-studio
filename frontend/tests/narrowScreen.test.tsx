import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppRoutes } from '../src/App';
import type { Approval } from '../src/api/types';
import { StatusBadge, TableScroll } from '../src/components/CarbonUI';
import { apiErrorResponse, installMockFetch, jsonResponse, renderWithProviders } from './pdm/testUtils';

function approval(id: string, approverId = 'u-qa'): Approval {
  return {
    id,
    projectId: 'p-1',
    projectVersion: 3,
    subjectRef: { module: 'PMS', entityType: 'DELIVERABLE', entityId: `d-${id}`, revisionId: null },
    subjectTitle: `결재 ${id}`,
    requesterId: 'u-engineer',
    status: 'PENDING',
    currentSeq: 1,
    submittedAt: '2026-12-23T01:00:00Z',
    steps: [{ seq: 1, approverId, status: 'PENDING', comment: null, decidedAt: null }],
  };
}

const PENDING = Array.from({ length: 10 }, (_, i) => approval(`a${i + 1}`));

function open(entry: string, byLogin: Record<string, Approval[]> = { qa: PENDING }) {
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/approvals') return jsonResponse({ items: byLogin[req.demoUser ?? ''] ?? [] });
    const id = /^\/api\/v1\/approvals\/([^/]+)$/.exec(req.pathname)?.[1];
    if (id) {
      const found = [...Object.values(byLogin).flat(), approval('outside')].find((a) => a.id === id);
      return found ? jsonResponse(found) : apiErrorResponse(404, 'NOT_FOUND', '없음');
    }
    return req.method === 'GET' ? jsonResponse({ items: [] }) : undefined;
  });
  renderWithProviders(<AppRoutes />, { entries: [entry], login: 'qa' });
}

const rows = () => screen.getAllByTestId(/^approval-item-/);
/** 좁은 폭에서 보이는 행. jsdom에는 CSS가 없어 접는 클래스로 확인하고, 실제 표시는 E2E에서 본다. */
const narrowRows = () =>
  rows()
    .filter((row) => !row.classList.contains('hidden'))
    .map((row) => row.getAttribute('data-testid')!.replace('approval-item-', ''));
const toggle = () => screen.getByTestId('approval-list-toggle');
const selectedRow = () => rows().filter((row) => row.getAttribute('aria-current') === 'true');

describe('좁은 폭의 결재함 목록', () => {
  it('NARROW-01 3건과 남은 건수를 보여 주고, 접힌 행은 넓은 폭에서만 보인다', async () => {
    open('/approvals?box=mine');

    await screen.findByTestId('approval-list-toggle');
    expect(narrowRows()).toEqual(['a1', 'a2', 'a3']);
    expect(rows()).toHaveLength(10);
    for (const row of rows().slice(3)) expect(row).toHaveClass('hidden', 'lg:inline-block');
    expect(screen.getByTestId('approval-list-summary')).toHaveTextContent('전체 10건');
    expect(toggle()).toHaveTextContent('목록 더 보기 (7건 남음)');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(toggle()).toHaveClass('lg:hidden');
  });

  it('NARROW-02 링크로 연 결재가 접힌 쪽에 있어도 보인다', async () => {
    open('/approvals?box=mine&id=a8');

    await waitFor(() => expect(narrowRows()).toEqual(['a1', 'a2', 'a8']));
    expect(selectedRow()).toEqual([screen.getByTestId('approval-item-a8')]);
    expect(toggle()).toHaveTextContent('7건 남음');
  });

  it('NARROW-03 링크로 연 결재가 목록에 없으면 아래 상세에 있다고 알린다', async () => {
    open('/approvals?box=mine&id=outside');

    await waitFor(() =>
      expect(screen.getByTestId('approval-list-summary')).toHaveTextContent('전체 10건 · 지금 고른 결재는 목록에 없고 아래 상세에 있습니다.'),
    );
    expect(narrowRows()).toEqual(['a1', 'a2', 'a3']);
    expect(selectedRow()).toEqual([]);
    expect(await within(screen.getByTestId('approval-detail')).findByRole('heading', { name: '결재 outside' })).toBeInTheDocument();
  });

  it('NARROW-04 키보드로 펼치면 새로 보인 첫 행으로 가고, 고르면 다시 접히며 초점이 남는다', async () => {
    open('/approvals?box=mine');
    const user = userEvent.setup();
    (await screen.findByTestId('approval-list-toggle')).focus();

    await user.keyboard('{Enter}');
    expect(narrowRows()).toHaveLength(10);
    expect(toggle()).toHaveTextContent('목록 접기');
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('approval-item-a4')).toHaveFocus();

    await user.tab();
    await user.keyboard('{Enter}');
    expect(narrowRows()).toEqual(['a1', 'a2', 'a5']);
    expect(screen.getByTestId('approval-item-a5')).toHaveFocus();
    expect(await within(screen.getByTestId('approval-detail')).findByRole('heading', { name: '결재 a5' })).toBeInTheDocument();
  });

  it('NARROW-05 3건이면 접지 않고, 사용자를 바꾸면 펼친 상태를 남기지 않는다', async () => {
    open('/approvals?box=mine', { qa: PENDING, director: PENDING.slice(0, 5), pm: PENDING.slice(0, 3) });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('approval-list-toggle'));
    expect(narrowRows()).toHaveLength(10);

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'director');
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(narrowRows()).toEqual(['a1', 'a2', 'a3']);
    expect(toggle()).toHaveTextContent('2건 남음');

    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByTestId('approval-list-toggle')).not.toBeInTheDocument();
    expect(screen.getByTestId('approval-list-summary')).toHaveTextContent('전체 3건');
  });
});

describe('표의 가로 스크롤 영역', () => {
  it('NARROW-06 이름이 있고 키보드 초점을 받는다', async () => {
    render(
      <TableScroll label="시험 표" className="border" data-testid="table">
        <table>
          <tbody>
            <tr>
              <td>
                <StatusBadge tone="info" label="진행 중" />
              </td>
            </tr>
          </tbody>
        </table>
      </TableScroll>,
    );
    await userEvent.setup().tab();

    const region = screen.getByRole('region', { name: '시험 표' });
    expect(region).toHaveFocus();
    expect(region).toBe(screen.getByTestId('table'));
    expect(region).toHaveClass('overflow-x-auto', 'border');
  });
});
