import { expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { DashboardProject } from '../src/api/types';
import { SessionProvider } from '../src/context/SessionContext';
import { DashboardPage } from '../src/features/pms/dashboard/DashboardPage';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch } from './httpMocks';

const project = (index: number): DashboardProject => ({
  id: `p-${index}`, code: `NPD-${index}`, name: `프로젝트 ${index}`, ownerId: 'u-pm', status: 'ACTIVE', currentStage: 'PLAN',
  progress: 0, startDate: '2027-01-01', endDate: '2027-12-31', myRole: 'PM', projectVersion: 1, cancelOwnerId: null,
  overdueTaskCount: index === 70 ? 3 : 0, blockingCount: index === 110 ? 2 : 0,
});

const Where = () => <output data-testid="where">{useLocation().pathname + useLocation().search}</output>;

function open(legacy = false, fail = 0) {
  const state = { total: 120, fail };
  const requests: string[] = [];
  stubFetch(
    (req) => {
      if (req.pathname !== '/api/v1/dashboard') return undefined;
      requests.push(req.apiPath);
      if (state.fail) return apiErrorResponse(state.fail, state.fail === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR', '쪽 실패');
      const all = Array.from({ length: state.total }, (_, i) => project(i));
      const totals = { activeCount: state.total, overdueTaskCount: 3, blockingCount: 2, pendingMyCount: 1 };
      if (legacy) return jsonResponse({ ...totals, projects: all });
      const page = Number(req.params.get('page'));
      const size = Number(req.params.get('size'));
      return jsonResponse({
        ...totals, projects: all.slice(page * size, (page + 1) * size), page, size,
        totalProjects: state.total, totalPages: Math.ceil(state.total / size),
        firstOverdueProjectId: 'p-70', firstBlockingProjectId: 'p-110',
      });
    },
    { users: DEFAULT_DEMO_USERS, emptyProjects: true },
  );
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <SessionProvider initialLogin="pm">
        <DashboardPage />
        <Where />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { state, requests, user: userEvent.setup() };
}

it('표만 나누고 집계와 제목의 수는 전체를 보여 준다', async () => {
  const { requests, user } = open();
  await screen.findByText('NPD-0');
  expect(screen.getByRole('heading', { name: '내 프로젝트 (120)' })).toBeInTheDocument();
  await user.click(screen.getByTestId('pdm-list-next'));
  await screen.findByText('NPD-50');
  expect(screen.queryByText('NPD-0')).not.toBeInTheDocument();
  expect(screen.getByTestId('kpi-active-projects')).toHaveTextContent('120');
  expect(screen.getByTestId('pdm-list-next')).toHaveFocus();
  expect(requests.slice(-1)).toEqual(['/dashboard?page=1&size=50']);
});

it.each([
  ['kpi-overdue-tasks', '/projects/p-70?tab=wbs&filter=overdue', false],
  ['kpi-blocking-tickets', '/tickets?projectId=p-110&blocking=true', false],
  ['kpi-overdue-tasks', '/projects/p-70?tab=wbs&filter=overdue', true],
  ['kpi-blocking-tickets', '/tickets?projectId=p-110&blocking=true', true],
])('%s는 지금 쪽에 없는 첫 프로젝트로도 이동한다 (%s, 이전 서버 %s)', async (card, target, legacy) => {
  const { user } = open(legacy);
  await screen.findByText('NPD-0');
  await user.click(screen.getByTestId(card));
  expect(screen.getByTestId('where')).toHaveTextContent(target);
});

it('이전 서버의 전체 목록은 자르지 않는다', async () => {
  open(true);
  expect(await screen.findByText('NPD-119')).toBeInTheDocument();
  expect(screen.queryByTestId('pdm-list-pager')).not.toBeInTheDocument();
});

it('쪽 이동이 실패하면 보던 쪽을 남기고, 권한이 없으면 지운다', async () => {
  const { state, user } = open();
  await screen.findByText('NPD-0');
  state.fail = 500;
  await user.click(screen.getByTestId('pdm-list-next'));
  await screen.findByText('쪽 실패');
  expect(screen.getByText('NPD-0')).toBeInTheDocument();
  expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('1 / 3쪽');
  state.fail = 403;
  await user.click(screen.getByTestId('pdm-list-next'));
  await waitFor(() => expect(screen.queryByText('NPD-0')).not.toBeInTheDocument());
});

it('쪽 이동이 실패하면 오류를 쪽 이동 단추 곁에 보이고, 보이는 범위를 새로 읽은 것처럼 적지 않는다', async () => {
  const { state, user } = open();
  await screen.findByText('NPD-0');
  expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('120');
  state.fail = 500;
  await user.click(screen.getByTestId('pdm-list-next'));
  const alert = (await screen.findByText('쪽 실패')).closest('[role="alert"]');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByRole('region', { name: '내 프로젝트 목록' })).toContainElement(alert as HTMLElement);
  expect(screen.getByTestId('pdm-list-count').textContent).toBe('1 / 3쪽');
  expect(screen.getByTestId('pdm-list-next')).toHaveFocus();

  state.fail = 0;
  await user.click(screen.getByRole('button', { name: '다시 시도' }));
  await screen.findByText('NPD-50');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByTestId('pdm-list-count')).toHaveTextContent('120');
});

it('프로젝트가 줄어 없어진 쪽 대신 마지막 쪽을 보여 준다', async () => {
  const first = open();
  await screen.findByText('NPD-0');
  first.state.total = 30;
  await first.user.click(screen.getByTestId('pdm-list-next'));
  await screen.findByRole('heading', { name: '내 프로젝트 (30)' });
  expect(screen.getByText('NPD-29')).toBeInTheDocument();
  expect(screen.queryByTestId('pdm-list-pager')).not.toBeInTheDocument();
  expect(first.requests.slice(-2)).toEqual(['/dashboard?page=1&size=50', '/dashboard?page=0&size=50']);
});

it('첫 조회가 실패하면 다시 시도할 수 있고, 새로고침이 실패하면 보던 내용을 남긴다', async () => {
  const { state, user } = open(false, 503);
  await screen.findByText('쪽 실패');
  expect(screen.queryByTestId('kpi-active-projects')).not.toBeInTheDocument();
  state.fail = 0;
  await user.click(screen.getByRole('button', { name: '다시 시도' }));
  await screen.findByText('NPD-0');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  state.fail = 503;
  await user.click(screen.getByRole('button', { name: '새로고침' }));
  await screen.findByText('쪽 실패');
  expect(screen.getByText('NPD-0')).toBeInTheDocument();
  state.fail = 403;
  await user.click(screen.getByRole('button', { name: '다시 시도' }));
  await waitFor(() => expect(screen.queryByText('NPD-0')).not.toBeInTheDocument());
});
