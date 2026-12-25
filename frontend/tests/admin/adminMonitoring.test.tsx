import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  MonitoringErrorsResponse,
  MonitoringSlowRequestsResponse,
  MonitoringSummary,
} from '../../src/api/monitoring';
import { apiErrorResponse, jsonResponse, stubFetch } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

interface MonitoringCall {
  method: string;
  path: string;
  user: string | null;
}

class FakeMonitoringServer {
  roleByLogin: Record<string, 'ADMIN' | 'USER'> = {
    admin: 'ADMIN',
    pm: 'USER',
  };
  summary: MonitoringSummary = {
    status: 'UP',
    generatedAt: '2026-12-26T01:00:00Z',
    uptimeSeconds: 3665,
    jvm: {
      heapUsedBytes: 128 * 1024 * 1024,
      heapMaxBytes: 512 * 1024 * 1024,
      heapUsagePercent: 25.0,
      liveThreads: 42,
      peakThreads: 55,
      availableProcessors: 4,
    },
    dbPool: {
      poolName: 'HikariPool-1',
      activeConnections: 2,
      idleConnections: 8,
      totalConnections: 10,
      maxConnections: 10,
      pendingThreads: 0,
    },
    http: {
      totalRequests: 1234,
      serverErrorRequests: 2,
      slowRequests: 3,
      recentErrorCount: 1,
      recentSlowRequestCount: 1,
    },
    slowRequestThresholdMs: 1000,
    ringBufferCapacity: 100,
  };
  errors: MonitoringErrorsResponse = {
    items: [
      {
        occurredAt: '2026-12-26T00:59:10Z',
        traceId: '11111111-2222-3333-4444-555555555555',
        requestId: 'req-err-1',
        method: 'POST',
        path: '/api/v1/projects',
        status: 500,
        errorCode: 'INTERNAL_ERROR',
        exceptionType: 'IllegalStateException',
        userId: 'u-pm',
      },
    ],
    capacity: 100,
    totalRecorded: 1,
  };
  slowRequests: MonitoringSlowRequestsResponse = {
    items: [
      {
        occurredAt: '2026-12-26T00:58:20Z',
        traceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        requestId: 'req-slow-1',
        method: 'GET',
        path: '/api/v1/pdm/scopes/s1/boms/b1/tree',
        status: 200,
        durationMs: 1420,
        userId: 'u-admin',
      },
    ],
    thresholdMs: 1000,
    capacity: 100,
    totalRecorded: 1,
  };
  calls: MonitoringCall[] = [];
  private overrides: Array<{ method: string; path: RegExp; take: (respond: () => Response) => Promise<Response> }> = [];

  install(): this {
    stubFetch(
      (req) => {
        const call: MonitoringCall = { method: req.method, path: req.apiPath, user: req.demoUser };
        this.calls.push(call);
        const idx = this.overrides.findIndex((o) => o.method === call.method && o.path.test(call.path));
        if (idx >= 0) {
          return this.overrides.splice(idx, 1)[0].take(() => this.respond(call));
        }
        return this.respond(call);
      },
      { users: false },
    );
    return this;
  }

  failNext(method: string, path: RegExp, status: number, code: string) {
    this.overrides.push({
      method,
      path,
      take: () => Promise.resolve(apiErrorResponse(status, code, code, [], 'trace-err')),
    });
  }

  hold(method: string, path: RegExp) {
    let finish: (() => void) | null = null;
    this.overrides.push({
      method,
      path,
      take: (respond) => new Promise((resolve) => {
        finish = () => resolve(respond());
      }),
    });
    return {
      arrived: () => finish !== null,
      release: async () => {
        if (!finish) throw new Error(`요청이 오지 않음: ${method} ${path}`);
        finish();
        await settle();
      },
    };
  }

  monitoringCalls() {
    return this.calls.filter((c) => c.path.startsWith('/admin/monitoring'));
  }

  private respond(call: MonitoringCall): Response {
    const users = [
      { id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: this.roleByLogin.admin },
      { id: 'u-pm', login: 'pm', displayName: 'PM 사용자', systemRole: this.roleByLogin.pm },
    ];
    if (call.path === '/demo/users') {
      return jsonResponse({ items: users, inactiveItems: [] });
    }
    const me = users.find((u) => u.login === call.user);
    if (!me) return apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.');
    if (call.path === '/me') return jsonResponse(me);
    if (!call.path.startsWith('/admin/monitoring')) return jsonResponse({ items: [], projects: [] });
    if (me.systemRole !== 'ADMIN') return apiErrorResponse(403, 'FORBIDDEN', '관리자만 접근할 수 있습니다.');
    if (call.path === '/admin/monitoring/summary') return jsonResponse(this.summary);
    if (call.path.startsWith('/admin/monitoring/errors')) return jsonResponse(this.errors);
    if (call.path.startsWith('/admin/monitoring/slow-requests')) return jsonResponse(this.slowRequests);
    return apiErrorResponse(404, 'NOT_FOUND', '없음');
  }
}

describe('관리자 운영·모니터링 화면', () => {
  it('MON-01 요약 카드와 최근 오류(traceId 포함)·느린 요청 표를 렌더링한다', async () => {
    const server = new FakeMonitoringServer().install();
    renderApp('/admin/monitoring', 'admin');

    expect(await screen.findByTestId('monitoring-summary-cards')).toBeInTheDocument();
    expect(screen.getByTestId('monitoring-status-badge')).toHaveTextContent('상태: UP');
    expect(screen.getByTestId('monitoring-card-uptime')).toHaveTextContent('1시간 1분 5초');
    expect(screen.getByTestId('monitoring-card-jvm')).toHaveTextContent('128.0 MiB / 512.0 MiB');
    expect(screen.getByTestId('monitoring-card-jvm')).toHaveTextContent('스레드 42');
    expect(screen.getByTestId('monitoring-card-db')).toHaveTextContent('활성 2 / 최대 10');
    expect(screen.getByTestId('monitoring-card-http')).toHaveTextContent('총 1,234건');

    const errorTable = screen.getByRole('region', { name: '최근 5xx 오류 표' });
    expect(within(errorTable).getByText('11111111-2222-3333-4444-555555555555')).toBeInTheDocument();
    expect(within(errorTable).getByText('/api/v1/projects')).toBeInTheDocument();
    expect(within(errorTable).getByText('IllegalStateException')).toBeInTheDocument();

    const slowTable = screen.getByRole('region', { name: '최근 느린 요청 표' });
    expect(within(slowTable).getByText('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBeInTheDocument();
    expect(within(slowTable).getByText('1,420 ms')).toBeInTheDocument();

    expect(server.monitoringCalls().map((c) => c.path)).toEqual([
      '/admin/monitoring/summary',
      '/admin/monitoring/errors?limit=50',
      '/admin/monitoring/slow-requests?limit=50',
    ]);
  });

  it('MON-02 새로고침 버튼으로 최신 모니터링 데이터를 다시 불러온다', async () => {
    const server = new FakeMonitoringServer().install();
    renderApp('/admin/monitoring', 'admin');
    expect(await screen.findByTestId('monitoring-card-http')).toHaveTextContent('총 1,234건');

    server.summary = {
      ...server.summary,
      http: { ...server.summary.http, totalRequests: 2500, serverErrorRequests: 5 },
    };

    await userEvent.setup().click(screen.getByTestId('monitoring-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('monitoring-card-http')).toHaveTextContent('총 2,500건'));
    expect(screen.getByTestId('monitoring-card-http')).toHaveTextContent('5xx 오류 5건');
    expect(server.monitoringCalls()).toHaveLength(6);
  });

  it('MON-03 비관리자(USER)가 /admin/monitoring에 접근하면 차단하고 모니터링 API를 0회 호출한다', async () => {
    const server = new FakeMonitoringServer().install();
    renderApp('/admin/monitoring', 'pm');

    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await settle();
    expect(screen.queryByTestId('admin-monitoring-page')).not.toBeInTheDocument();
    expect(server.monitoringCalls()).toEqual([]);
  });

  it('MON-04 /me 로딩 중에는 모니터링 API를 호출하지 않는다', async () => {
    const server = new FakeMonitoringServer();
    const me = server.hold('GET', /^\/me$/);
    server.install();
    renderApp('/admin/monitoring', 'admin');
    await settle();

    expect(screen.getByText('사용자 정보를 확인하는 중입니다...')).toBeInTheDocument();
    expect(server.monitoringCalls()).toEqual([]);

    await me.release();
    expect(await screen.findByTestId('monitoring-summary-cards')).toBeInTheDocument();
  });

  it('MON-05 보는 중에 403이 돌아오면 즉시 화면을 치우고 관리자 전용 안내를 보인다', async () => {
    const server = new FakeMonitoringServer().install();
    renderApp('/admin/monitoring', 'admin');
    expect(await screen.findByTestId('monitoring-summary-cards')).toBeInTheDocument();

    server.roleByLogin.admin = 'USER';
    await userEvent.setup().click(screen.getByTestId('monitoring-refresh-btn'));

    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByTestId('monitoring-summary-cards')).not.toBeInTheDocument();
  });

  it('MON-06 500 오류 발생 시 빈 상태 대신 오류 배너와 재시도 버튼을 보인다', async () => {
    const server = new FakeMonitoringServer();
    server.errors = { items: [], capacity: 100, totalRecorded: 0 };
    server.failNext('GET', /^\/admin\/monitoring\/errors/, 500, 'INTERNAL_ERROR');
    server.install();
    renderApp('/admin/monitoring', 'admin');

    const retryBtn = await screen.findByRole('button', { name: '최근 오류 다시 읽기' });
    expect(screen.queryByText('기록된 5xx 오류가 없습니다.')).not.toBeInTheDocument();

    await userEvent.setup().click(retryBtn);
    expect(await screen.findByText('기록된 5xx 오류가 없습니다.')).toBeInTheDocument();
  });

  it('MON-07 데이터가 있는 상태에서 새로고침하는 동안(refreshing) 버튼 비활성화와 회전 아이콘을 표시한다', async () => {
    const server = new FakeMonitoringServer().install();
    renderApp('/admin/monitoring', 'admin');
    expect(await screen.findByTestId('monitoring-summary-cards')).toBeInTheDocument();

    const refreshBtn = screen.getByTestId('monitoring-refresh-btn');
    expect(refreshBtn).toBeEnabled();

    const heldSummary = server.hold('GET', /^\/admin\/monitoring\/summary$/);
    await userEvent.setup().click(refreshBtn);
    await waitFor(() => expect(heldSummary.arrived()).toBe(true));

    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn.querySelector('svg')).toHaveClass('animate-spin');

    await heldSummary.release();
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    expect(refreshBtn.querySelector('svg')).not.toHaveClass('animate-spin');
  });
});
