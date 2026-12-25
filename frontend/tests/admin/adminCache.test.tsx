import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CacheEntryStats, CacheStatsResponse } from '../../src/api/cache';
import type { Audit } from '../../src/api/types';
import { apiErrorResponse, jsonResponse, stubFetch } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';
import { FakeAdminServer } from './adminHarness';

interface CacheCall {
  method: string;
  path: string;
  user: string | null;
  body: any;
}

function makeEntry(name: string, over: Partial<CacheEntryStats> = {}): CacheEntryStats {
  return {
    name,
    description: `${name} 설명`,
    estimatedSize: 7,
    hitCount: 40,
    missCount: 10,
    hitRate: 0.8,
    evictionCount: 1,
    ttlSeconds: 300,
    maxSize: 2000,
    warmupStatus: 'SUCCEEDED',
    lastWarmedAt: '2026-12-26T01:00:00Z',
    lastWarmupLoadedCount: 7,
    lastWarmupDurationMs: 12,
    lastWarmupError: null,
    ...over,
  };
}

class FakeCacheServer {
  roleByLogin: Record<string, 'ADMIN' | 'USER'> = {
    admin: 'ADMIN',
    admin2: 'ADMIN',
    pm: 'USER',
  };
  stats: CacheStatsResponse = {
    provider: 'caffeine',
    enabled: true,
    warmupEnabled: true,
    generatedAt: '2026-12-26T01:05:00Z',
    caches: [
      makeEntry('active-actor-by-login', { description: '로그인별 활성 행위자(Actor) 조회 캐시', estimatedSize: 7, hitCount: 80, missCount: 20, hitRate: 0.8 }),
      makeEntry('user-view-by-login', { description: '로그인별 사용자 요약(UserView) 조회 캐시', estimatedSize: 7, hitCount: 20, missCount: 5, hitRate: 0.8 }),
      makeEntry('user-list-active', { description: '활성 사용자 전체 목록 캐시', estimatedSize: 1, hitCount: 10, missCount: 0, hitRate: 1.0, maxSize: 16 }),
      makeEntry('common-code-by-group', {
        description: '공통코드 그룹별 조회 캐시 (2단계 예약)',
        estimatedSize: 0,
        hitCount: 0,
        missCount: 0,
        hitRate: 0.0,
        evictionCount: 0,
        ttlSeconds: 1800,
        warmupStatus: 'NEVER',
        lastWarmedAt: null,
        lastWarmupLoadedCount: 0,
        lastWarmupDurationMs: 0,
      }),
    ],
  };
  calls: CacheCall[] = [];
  private overrides: Array<{ method: string; path: RegExp; take: (respond: () => Response) => Promise<Response> }> = [];

  install(): this {
    stubFetch(
      (req) => {
        const call: CacheCall = { method: req.method, path: req.apiPath, user: req.demoUser, body: req.body };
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
      take: () => Promise.resolve(apiErrorResponse(status, code, code, [], 'trace-cache-err')),
    });
  }

  hold(method: string, path: RegExp, { frozen = false } = {}) {
    let finish: (() => void) | null = null;
    this.overrides.push({
      method,
      path,
      take: (respond) => {
        const early = frozen ? respond() : null;
        return new Promise((resolve) => {
          finish = () => resolve(early ?? respond());
        });
      },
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

  cacheCalls() {
    return this.calls.filter((c) => c.path.startsWith('/admin/cache'));
  }

  private respond(call: CacheCall): Response {
    const users = [
      { id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: this.roleByLogin.admin },
      { id: 'u-admin2', login: 'admin2', displayName: '부관리자', systemRole: this.roleByLogin.admin2 },
      { id: 'u-pm', login: 'pm', displayName: 'PM 사용자', systemRole: this.roleByLogin.pm },
    ];
    if (call.path === '/demo/users') {
      return jsonResponse({ items: users, inactiveItems: [] });
    }
    const me = users.find((u) => u.login === call.user);
    if (!me) return apiErrorResponse(401, 'UNAUTHENTICATED', '인증이 필요합니다.');
    if (call.path === '/me') return jsonResponse(me);
    if (!call.path.startsWith('/admin/cache')) return jsonResponse({ items: [], projects: [] });
    if (me.systemRole !== 'ADMIN') return apiErrorResponse(403, 'FORBIDDEN', '관리자만 접근할 수 있습니다.');

    if (call.path === '/admin/cache/stats' && call.method === 'GET') {
      return jsonResponse(this.stats);
    }

    if (call.path === '/admin/cache/evict' && call.method === 'POST') {
      const target = call.body?.cacheName as string | undefined;
      if (target) {
        this.stats = {
          ...this.stats,
          caches: this.stats.caches.map((c) => (c.name === target ? { ...c, estimatedSize: 0 } : c)),
        };
        return jsonResponse({
          provider: this.stats.provider,
          target,
          evictedCaches: [target],
          occurredAt: '2026-12-26T01:06:00Z',
        });
      }
      this.stats = {
        ...this.stats,
        caches: this.stats.caches.map((c) => ({ ...c, estimatedSize: 0 })),
      };
      return jsonResponse({
        provider: this.stats.provider,
        target: 'ALL',
        evictedCaches: this.stats.caches.map((c) => c.name),
        occurredAt: '2026-12-26T01:06:00Z',
      });
    }

    if (call.path === '/admin/cache/warmup' && call.method === 'POST') {
      const target = call.body?.cacheName as string | undefined;
      if (target) {
        this.stats = {
          ...this.stats,
          caches: this.stats.caches.map((c) =>
            c.name === target
              ? { ...c, estimatedSize: 7, warmupStatus: 'SUCCEEDED', lastWarmedAt: '2026-12-26T01:07:00Z', lastWarmupLoadedCount: 7 }
              : c,
          ),
        };
        return jsonResponse({
          provider: this.stats.provider,
          target,
          warmedCaches: [target],
          failedCaches: [],
          skippedCaches: [],
          totalLoadedCount: 7,
          occurredAt: '2026-12-26T01:07:00Z',
        });
      }
      this.stats = {
        ...this.stats,
        caches: this.stats.caches.map((c) =>
          c.name === 'common-code-by-group'
            ? c
            : { ...c, estimatedSize: c.name === 'user-list-active' ? 1 : 7, warmupStatus: 'SUCCEEDED', lastWarmedAt: '2026-12-26T01:07:00Z', lastWarmupLoadedCount: 7 },
        ),
      };
      return jsonResponse({
        provider: this.stats.provider,
        target: 'ALL',
        warmedCaches: ['active-actor-by-login', 'user-view-by-login', 'user-list-active'],
        failedCaches: [],
        skippedCaches: ['common-code-by-group'],
        totalLoadedCount: 7,
        occurredAt: '2026-12-26T01:07:00Z',
      });
    }

    return apiErrorResponse(404, 'NOT_FOUND', '없음');
  }
}

describe('관리자 캐시 관리 화면', () => {
  it('CACHE-01 프로바이더 배지, 요약 카드, 캐시 현황 표를 렌더링한다', async () => {
    const server = new FakeCacheServer().install();
    renderApp('/admin/cache', 'admin');

    expect(await screen.findByTestId('cache-summary-cards')).toBeInTheDocument();
    expect(screen.getByTestId('cache-provider-badge')).toHaveTextContent('프로바이더: CAFFEINE');
    expect(screen.getByTestId('cache-warmup-enabled-badge')).toHaveTextContent('기동 워밍업: 활성');
    expect(screen.getByTestId('cache-card-size')).toHaveTextContent('15건');
    expect(screen.getByTestId('cache-card-hit-rate')).toHaveTextContent('81.5%');

    const table = screen.getByRole('region', { name: '캐시 현황 표' });
    expect(within(table).getByTestId('cache-row-active-actor-by-login')).toHaveTextContent('80 / 20');
    expect(within(table).getByTestId('cache-row-common-code-by-group')).toHaveTextContent('미실행');
    expect(server.cacheCalls().map((c) => `${c.method} ${c.path}`)).toEqual(['GET /admin/cache/stats']);
  });

  it('CACHE-02 단건 초기화·전체 초기화·워밍업 실행 후 stats를 자동 갱신한다', async () => {
    const server = new FakeCacheServer().install();
    const user = userEvent.setup();
    renderApp('/admin/cache', 'admin');
    expect(await screen.findByTestId('cache-summary-cards')).toBeInTheDocument();

    // 단건 초기화
    await user.click(screen.getByTestId('cache-evict-active-actor-by-login'));
    expect(await screen.findByTestId('cache-action-notice')).toHaveTextContent("캐시 'active-actor-by-login'을(를) 초기화했습니다.");
    await waitFor(() => expect(screen.getByTestId('cache-row-active-actor-by-login')).toHaveTextContent('0 / 2,000'));
    expect(screen.getByTestId('cache-row-user-view-by-login')).toHaveTextContent('7 / 2,000');

    // 전체 초기화
    await user.click(screen.getByTestId('cache-evict-all-btn'));
    expect(await screen.findByTestId('cache-action-notice')).toHaveTextContent('전체 캐시(4개)를 초기화했습니다.');
    await waitFor(() => expect(screen.getByTestId('cache-card-size')).toHaveTextContent('0건'));

    // 전체 워밍업 재실행
    await user.click(screen.getByTestId('cache-warmup-all-btn'));
    expect(await screen.findByTestId('cache-action-notice')).toHaveTextContent('전체 워밍업을 실행했습니다 (성공 3개, 실패 0개, 건너뜀 1개, 적재 7건).');
    await waitFor(() => expect(screen.getByTestId('cache-card-size')).toHaveTextContent('15건'));
    expect(server.cacheCalls().filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
      '/admin/cache/evict',
      '/admin/cache/evict',
      '/admin/cache/warmup',
    ]);
  });

  it('CACHE-03 비관리자(USER)가 /admin/cache에 접근하면 차단하고 캐시 API를 0회 호출한다', async () => {
    const server = new FakeCacheServer().install();
    renderApp('/admin/cache', 'pm');
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await settle();
    expect(screen.queryByTestId('admin-cache-page')).not.toBeInTheDocument();
    expect(server.cacheCalls()).toEqual([]);
  });

  it('CACHE-04 /me 로딩 중에는 캐시 API를 호출하지 않고, 보는 중 403 시 즉시 차단한다', async () => {
    const server = new FakeCacheServer();
    const me = server.hold('GET', /^\/me$/);
    server.install();
    const user = userEvent.setup();
    renderApp('/admin/cache', 'admin');
    await settle();

    expect(screen.getByText('사용자 정보를 확인하는 중입니다...')).toBeInTheDocument();
    expect(server.cacheCalls()).toEqual([]);

    await me.release();
    expect(await screen.findByTestId('cache-summary-cards')).toBeInTheDocument();

    server.roleByLogin.admin = 'USER';
    await user.click(screen.getByTestId('cache-evict-all-btn'));
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-cache-page')).not.toBeInTheDocument();
  });

  it('CACHE-05 새로고침(refreshing) 중 버튼 비활성화와 회전 아이콘을 표시한다', async () => {
    const server = new FakeCacheServer().install();
    renderApp('/admin/cache', 'admin');
    expect(await screen.findByTestId('cache-summary-cards')).toBeInTheDocument();

    const refreshBtn = screen.getByTestId('cache-refresh-btn');
    const held = server.hold('GET', /^\/admin\/cache\/stats$/);
    await userEvent.setup().click(refreshBtn);
    await waitFor(() => expect(held.arrived()).toBe(true));

    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn.querySelector('svg')).toHaveClass('animate-spin');

    await held.release();
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    expect(refreshBtn.querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('CACHE-06 사용자 전환 중 도착한 늦은 stats·초기화 응답은 폐기되어 새 화면을 오염시키지 않는다', async () => {
    const server = new FakeCacheServer().install();
    const user = userEvent.setup();
    renderApp('/admin/cache', 'admin');
    expect(await screen.findByTestId('cache-summary-cards')).toBeInTheDocument();

    // 초기화 요청이 진행 중일 때 비관리자(pm)로 전환한다.
    const heldEvict = server.hold('POST', /^\/admin\/cache\/evict$/);
    await user.click(screen.getByTestId('cache-evict-all-btn'));
    await waitFor(() => expect(heldEvict.arrived()).toBe(true));

    const callsBeforeSwitch = server.cacheCalls().length;
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();

    await heldEvict.release();
    expect(screen.queryByTestId('cache-action-notice')).not.toBeInTheDocument();
    expect(screen.getByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(server.cacheCalls()).toHaveLength(callsBeforeSwitch);

    // 다른 ADMIN(admin2)으로 전환 후, 이전 stats 응답(frozen: caffeine)이 늦게 와도 최신 stats(redis)만 유지한다.
    const lateStats = server.hold('GET', /^\/admin\/cache\/stats$/, { frozen: true });
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'admin2');
    await waitFor(() => expect(lateStats.arrived()).toBe(true));

    server.stats = { ...server.stats, provider: 'redis' };
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'admin');
    await waitFor(() => expect(screen.getByTestId('cache-provider-badge')).toHaveTextContent('프로바이더: REDIS'));

    await lateStats.release();
    expect(screen.getByTestId('cache-provider-badge')).toHaveTextContent('프로바이더: REDIS');
  });

  it('CACHE-07 변경 기록 화면(/admin/audit)에서 CORE/CACHE 초기화·워밍업 이력이 한국어 라벨로 표시된다', async () => {
    const server = new FakeAdminServer();
    const cacheAudit = (
      id: string,
      action: string,
      entityId: string,
      afterState: string,
    ): Audit => ({
      id,
      actorId: 'id-admin',
      action,
      subjectRef: { module: 'CORE', entityType: 'CACHE', entityId, revisionId: null },
      beforeState: 'provider=caffeine',
      afterState,
      occurredAt: '2026-12-26T02:00:00Z',
      traceId: 'trace-cache-audit',
    });
    server.audit = [
      cacheAudit('ca4', 'CACHE_WARMUP_ALL', 'ALL', 'warmed=3, failed=0, skipped=3, loaded=7'),
      cacheAudit('ca3', 'CACHE_WARMUP', 'active-actor-by-login', 'warmed=1, failed=0, skipped=0, loaded=7'),
      cacheAudit('ca2', 'CACHE_EVICT_ALL', 'ALL', 'caches=active-actor-by-login,user-view-by-login'),
      cacheAudit('ca1', 'CACHE_EVICT', 'active-actor-by-login', 'caches=active-actor-by-login'),
    ];
    server.install();

    renderApp('/admin/audit', 'admin');
    await screen.findByRole('region', { name: '변경 기록 표' });

    const cells = (id: string) =>
      within(screen.getByTestId(`admin-audit-row-${id}`))
        .getAllByRole('cell')
        .map((c) => c.textContent);

    expect(cells('ca4').slice(2)).toEqual([
      '캐시 전체 (ALL)',
      '전체 캐시 워밍업: 성공 3개, 실패 0개, 건너뜀 3개, 적재 7건',
    ]);
    expect(cells('ca3').slice(2)).toEqual([
      '캐시 (active-actor-by-login)',
      '캐시 워밍업: 성공 1개, 실패 0개, 건너뜀 0개, 적재 7건',
    ]);
    expect(cells('ca2').slice(2)).toEqual(['캐시 전체 (ALL)', '전체 캐시 초기화']);
    expect(cells('ca1').slice(2)).toEqual([
      '캐시 (active-actor-by-login)',
      '캐시 초기화 (active-actor-by-login)',
    ]);
  });
});
