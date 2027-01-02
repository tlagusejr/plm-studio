import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Approval, User } from '../src/api/types';
import { jsonResponse, stubFetch } from './httpMocks';
import { FakeBackend, makeApproval, makeProjectState, renderApp } from './lateWriteHarness';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';

describe('Approval comment recovery', () => {
  afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

  function inbox(ids = ['A', 'B']) {
    const backend = new FakeBackend(makeProjectState('pa', 'A', 5));
    backend.approvals = ids.map((id) => makeApproval(id, 'pa', 'u-qa', 'u-pm'));
    backend.install();
    renderApp('/dashboard', 'qa');
    return backend;
  }

  it.each([
    ['ko', '', '반려 사유를 입력하세요. 공백만 입력할 수 없습니다.'],
    ['ko', '   ', '반려 사유를 입력하세요. 공백만 입력할 수 없습니다.'],
    ['en', '', 'Enter a reason for rejection. Spaces alone are not allowed.'],
    ['en', '   ', 'Enter a reason for rejection. Spaces alone are not allowed.'],
  ])('recovers from a blank rejection in %s (%j)', async (locale, blank, message) => {
    const user = userEvent.setup();
    const backend = inbox();
    await user.click(await screen.findByTestId('lang-toggle-ko'));
    await user.click(screen.getByRole('link', { name: '결재함' }));
    expect(await screen.findByRole('tab', { name: '내 결재 (대기)' })).toHaveAttribute('aria-selected', 'true');
    if (locale === 'en') await user.click(screen.getByTestId('lang-toggle-en'));
    const field = await screen.findByRole('textbox', {
      name: locale === 'ko' ? '결재 의견 / 사유 (반려 시 필수)' : 'Comment / reason (required for rejection)',
    });
    await user.click(field);
    if (blank) await user.keyboard(blank);
    await user.tab();
    expect(screen.getByRole('button', { name: locale === 'ko' ? '반려' : 'Reject' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(backend.writes()).toEqual([]);
    expect(field).toHaveFocus();
    expect(field).toHaveValue(blank);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(message);
    expect(screen.getByTestId('reject-validation-error').textContent).toBe(message);
    await user.tab();
    await user.keyboard('{Enter}');
    expect(field).toHaveFocus();
    expect(backend.writes()).toEqual([]);
    await user.keyboard('Need  more detail');
    expect(field).toHaveValue(blank + 'Need  more detail');
    expect(field).not.toHaveAttribute('aria-invalid', 'true');
    expect(field).not.toHaveAccessibleDescription(message);
    expect(field.getAttribute('aria-describedby')?.split(' ') ?? []).not.toContain('reject-validation-error');
    expect(screen.queryByTestId('reject-validation-error')).not.toBeInTheDocument();
    await user.tab();
    await user.keyboard('{Enter}');
    await screen.findByText(/의견: Need\s+more detail/);
    expect(backend.writes()).toEqual([{ method: 'POST', path: '/approvals/A/reject', ifMatch: '"5"' }]);
    expect(backend.approvals[0].steps[0].comment).toBe('Need  more detail');
  });

  it.each(['ko', 'en'])('restores only the selected request by keyboard in %s', async (locale) => {
    const user = userEvent.setup();
    const backend = inbox();
    await user.click(await screen.findByTestId(`lang-toggle-${locale}`));
    await user.click(await screen.findByTestId('kpi-pending-approvals'));
    const field = () => screen.getByTestId('approval-comment-input');
    await user.type(await screen.findByTestId('approval-comment-input'), '  draft  A ');
    await user.tab({ shift: true }); // subject link
    await user.tab({ shift: true }); // list item B
    expect(screen.getByTestId('approval-item-B')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: '결재 B' });
    expect(field()).toHaveValue('');
    await user.type(field(), 'draft B');
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(screen.getByTestId('approval-item-A')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: '결재 A' });
    expect(field()).toHaveValue('  draft  A ');
    expect(screen.getByTestId('approval-item-A')).toHaveFocus();
    expect(backend.writes()).toEqual([]);
  });

  it.each(['ko', 'en'])('keeps focus and drafts separate through the folded list in %s', async (locale) => {
    const user = userEvent.setup();
    const backend = inbox(['A', 'B', 'C', 'D']);
    await user.click(await screen.findByTestId(`lang-toggle-${locale}`));
    await user.click(await screen.findByTestId('kpi-pending-approvals'));
    await user.type(await screen.findByTestId('approval-comment-input'), 'draft A');
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(screen.getByTestId('approval-list-toggle')).toHaveFocus();
    await user.keyboard('{Enter}');
    const row = screen.getByTestId('approval-item-D');
    expect(row).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: '결재 D' });
    expect(row).toHaveFocus();
    expect(row).not.toHaveClass('hidden');
    const field = screen.getByTestId('approval-comment-input');
    expect(field).toHaveValue('');
    await user.click(field);
    await user.tab();
    await user.keyboard('{Enter}');
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription(screen.getByTestId('reject-validation-error').textContent!);
    await user.keyboard('draft D');
    expect(field).not.toHaveAttribute('aria-invalid', 'true');
    expect(backend.writes()).toEqual([]);
  });
});

const USERS: User[] = [
  { id: 'u-eng', login: 'engineer', displayName: '김설계 엔지니어', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
  { id: 'u-dir', login: 'director', displayName: '정임원 본부장', systemRole: 'USER' },
];

const PENDING_APPROVAL: Approval = {
  id: 'app-1',
  projectId: 'p-1',
  projectVersion: 14,
  subjectRef: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'd-1', revisionId: 'r-1' },
  subjectTitle: '요구사항서 v1',
  requesterId: 'u-eng',
  status: 'PENDING',
  currentSeq: 1,
  submittedAt: '2026-12-22T01:40:00Z',
  steps: [
    { seq: 1, approverId: 'u-qa', status: 'PENDING', comment: null, decidedAt: null },
    { seq: 2, approverId: 'u-dir', status: 'WAITING', comment: null, decidedAt: null },
  ],
};

describe('Approval sequential steps & mandatory reject comment validation', () => {
  it('renders sequential steps, blocks blank reject comment without API call, and sends If-Match on valid reject', async () => {
    const user = userEvent.setup();
    const rejectCalls: Array<{ ifMatch: string | null; body: unknown }> = [];

    stubFetch(
      ({ url, method, ifMatch, body }) => {
        if (url.includes('/api/v1/approvals?box=mine')) {
          return jsonResponse({ items: [PENDING_APPROVAL] });
        }
        if (url.endsWith('/api/v1/approvals/app-1') && method === 'GET') {
          return jsonResponse(PENDING_APPROVAL);
        }
        if (url.endsWith('/api/v1/approvals/app-1/reject') && method === 'POST') {
          rejectCalls.push({ ifMatch, body });
          const rejected: Approval = {
            ...PENDING_APPROVAL,
            projectVersion: 15,
            status: 'REJECTED',
            steps: [
              { seq: 1, approverId: 'u-qa', status: 'REJECTED', comment: body.comment, decidedAt: '2026-12-22T02:00:00Z' },
              { seq: 2, approverId: 'u-dir', status: 'CANCELLED', comment: null, decidedAt: null },
            ],
          };
          return jsonResponse({ projectId: 'p-1', projectVersion: 15, result: rejected });
        }
        return undefined;
      },
      { users: USERS, defaultLogin: 'qa', emptyProjects: true },
    );

    render(
      <MemoryRouter initialEntries={['/approvals?box=mine']}>
        <SessionProvider initialLogin="qa">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    // Sequential steps rendered in order
    const step1 = await screen.findByTestId('approval-step-1');
    const step2 = screen.getByTestId('approval-step-2');
    expect(step1).toHaveTextContent('1차 결재');
    expect(step1).toHaveTextContent('결정 대기');
    expect(step2).toHaveTextContent('2차 결재');
    expect(step2).toHaveTextContent('순번 대기');

    // Attempt reject with whitespace-only comment -> blocked client-side
    const commentBox = screen.getByTestId('approval-comment-input');
    await user.type(commentBox, '   ');
    await user.click(screen.getByTestId('reject-approval-btn'));

    expect(screen.getByTestId('reject-validation-error')).toHaveTextContent('반려 사유를 입력하세요. 공백만 입력할 수 없습니다.');
    expect(rejectCalls).toHaveLength(0);

    // Enter valid reason and click reject -> sends If-Match: "14"
    await user.clear(commentBox);
    await user.type(commentBox, '시험 조건 근거가 부족합니다.');
    await user.click(screen.getByTestId('reject-approval-btn'));

    await waitFor(() => {
      expect(rejectCalls).toHaveLength(1);
    });
    expect(rejectCalls[0]).toEqual({
      ifMatch: '"14"',
      body: { comment: '시험 조건 근거가 부족합니다.' },
    });
  });

  it('wraps unbroken long English titles with min-w-0 and uses layout-neutral post-decision notice', async () => {
    const user = userEvent.setup();
    const longTitle = 'SUPERLONGUNBROKENAPPROVALTITLEWITHOUTANYSPACESFORNARROWVIEWPORTCHECK2026';
    const longApproval: Approval = {
      ...PENDING_APPROVAL,
      subjectTitle: longTitle,
    };
    let decided = false;

    stubFetch(
      ({ url, method }) => {
        if (url.includes('/api/v1/approvals?box=mine')) {
          return jsonResponse({ items: decided ? [] : [longApproval] });
        }
        if (url.endsWith('/api/v1/approvals/app-1') && method === 'GET') {
          return jsonResponse(longApproval);
        }
        if (url.endsWith('/api/v1/approvals/app-1/approve') && method === 'POST') {
          decided = true;
          return jsonResponse({
            projectId: 'p-1',
            projectVersion: 15,
            result: {
              ...longApproval,
              projectVersion: 15,
              status: 'APPROVED',
              steps: [
                { seq: 1, approverId: 'u-qa', status: 'APPROVED', comment: null, decidedAt: '2026-12-22T02:00:00Z' },
                { seq: 2, approverId: 'u-dir', status: 'PENDING', comment: null, decidedAt: null },
              ],
            },
          });
        }
        return undefined;
      },
      { users: USERS, defaultLogin: 'qa', emptyProjects: true },
    );

    render(
      <MemoryRouter initialEntries={['/approvals?box=mine']}>
        <SessionProvider initialLogin="qa">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );

    const listItem = await screen.findByTestId('approval-item-app-1');
    const listTitle = listItem.querySelector('span.font-semibold')!;
    expect(listTitle.className).toContain('min-w-0');
    expect(listTitle.className).toContain('break-words');

    const detailHeading = await screen.findByRole('heading', { level: 2, name: longTitle });
    const detail = screen.getByTestId('approval-detail');
    expect(detail.className).toContain('min-w-0');
    expect(detailHeading).toHaveTextContent(longTitle);
    expect(detailHeading.className).toContain('break-words');
    expect(detailHeading.parentElement!.className).toContain('min-w-0');

    // Approve the only pending item -> list becomes empty while decided result remains in detail
    await user.click(screen.getByTestId('approve-approval-btn'));
    expect(await screen.findByText('방금 처리한 결재 결과가 상세 영역에 유지됩니다.')).toBeInTheDocument();
    expect(screen.queryByText(/오른쪽에 유지됩니다/)).not.toBeInTheDocument();
  });
});
