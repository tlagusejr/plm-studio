import React, { useEffect, useState } from 'react';
import { Flame, RefreshCw, Trash2 } from 'lucide-react';
import {
  cacheApi,
  type CacheEvictResult,
  type CacheStatsResponse,
  type CacheWarmupResult,
  type CacheWarmupStatus,
} from '../../api/cache';
import { formatUtcDateTime } from '../../api/labels';
import {
  Button,
  EmptyState,
  ErrorBanner,
  LoadingState,
  StatusBadge,
  TableScroll,
  type BadgeTone,
} from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';
import { useScopedMutation, useScopedQuery } from '../../hooks';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { useForbidden } from './useForbidden';

type CacheActionInput =
  | { kind: 'evict'; cacheName?: string }
  | { kind: 'warmup'; cacheName?: string };

type CacheActionOutput =
  | { kind: 'evict'; result: CacheEvictResult }
  | { kind: 'warmup'; result: CacheWarmupResult };

function formatTtl(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0초';
  if (seconds % 3600 === 0) return `${seconds / 3600}시간`;
  if (seconds % 60 === 0) return `${seconds / 60}분`;
  return `${seconds}초`;
}

function formatPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate < 0) return '0.0%';
  return `${(rate * 100).toFixed(1)}%`;
}

function providerTone(provider: string, enabled: boolean): BadgeTone {
  if (!enabled || provider === 'none') return 'neutral';
  if (provider === 'redis') return 'info';
  return 'success';
}

function warmupMeta(status: CacheWarmupStatus): { tone: BadgeTone; label: string } {
  switch (status) {
    case 'SUCCEEDED':
      return { tone: 'success', label: '성공' };
    case 'FAILED':
      return { tone: 'error', label: '실패' };
    case 'SKIPPED':
      return { tone: 'warning', label: '건너뜀' };
    case 'NEVER':
    default:
      return { tone: 'neutral', label: '미실행' };
  }
}

function buildActionNotice(output: CacheActionOutput): string {
  if (output.kind === 'evict') {
    const { target, evictedCaches } = output.result;
    return target === 'ALL'
      ? `전체 캐시(${evictedCaches.length}개)를 초기화했습니다.`
      : `캐시 '${target}'을(를) 초기화했습니다.`;
  }
  const { target, warmedCaches, failedCaches, skippedCaches, totalLoadedCount } = output.result;
  if (failedCaches.length > 0) {
    const summary = target === 'ALL'
      ? `전체 워밍업 결과는 성공 ${warmedCaches.length}개, 실패 ${failedCaches.length}개, 건너뜀 ${skippedCaches.length}개, 적재 ${totalLoadedCount}건입니다.`
      : '캐시 워밍업에 실패했습니다.';
    return `${summary} 미리 적재하지 못한 캐시(${failedCaches.join(', ')})는 다음 조회 때 값을 읽습니다.`;
  }
  if (target === 'ALL') {
    return `전체 워밍업을 실행했습니다 (성공 ${warmedCaches.length}개, 실패 ${failedCaches.length}개, 건너뜀 ${skippedCaches.length}개, 적재 ${totalLoadedCount}건).`;
  }
  if (skippedCaches.length > 0) {
    return `캐시 '${target}'에는 등록된 워밍업 대상이 없어 건너뛰었습니다.`;
  }
  return `캐시 '${target}' 워밍업을 완료했습니다 (적재 ${totalLoadedCount}건).`;
}

export const AdminCachePage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const { sessionEpoch } = useSession();
  const [notice, setNotice] = useState<CacheActionOutput | null>(null);
  const warning = notice?.kind === 'warmup' && notice.result.failedCaches.length > 0;

  const statsQuery = useScopedQuery<CacheStatsResponse>({
    scopeId: null,
    targetId: 'admin-cache-stats',
    load: cacheApi.getStats,
  });

  const actionMutation = useScopedMutation<CacheActionInput, CacheActionOutput>({
    scopeId: null,
    targetId: 'admin-cache-action',
    send: async (input, _version, ctx) => {
      if (input.kind === 'evict') {
        return { kind: 'evict', result: await cacheApi.evict(input.cacheName, ctx) };
      }
      return { kind: 'warmup', result: await cacheApi.warmup(input.cacheName, ctx) };
    },
  });

  useForbidden(onForbidden, statsQuery.error, actionMutation.error);

  useEffect(() => {
    setNotice(null);
  }, [sessionEpoch]);

  const refreshing = statsQuery.status === 'loading' || statsQuery.status === 'refreshing';
  const busy = actionMutation.pending;
  const stats = statsQuery.data;

  const runAction = async (input: CacheActionInput) => {
    setNotice(null);
    actionMutation.clearError();
    const outcome = await actionMutation.run(input, 0);
    if (outcome.kind === 'applied') {
      setNotice(outcome.result);
      void statsQuery.reload();
    }
  };

  const totals = stats
    ? stats.caches.reduce(
        (acc, c) => ({
          size: acc.size + c.estimatedSize,
          hits: acc.hits + c.hitCount,
          misses: acc.misses + c.missCount,
          evictions: acc.evictions + c.evictionCount,
        }),
        { size: 0, hits: 0, misses: 0, evictions: 0 },
      )
    : null;

  const overallHitRate =
    totals && totals.hits + totals.misses > 0 ? totals.hits / (totals.hits + totals.misses) : 0;

  return (
    <div className="space-y-6" data-testid="admin-cache-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-carbon-ink">캐시 관리</h2>
            {stats && (
              <>
                <StatusBadge
                  tone={providerTone(stats.provider, stats.enabled)}
                  label={`프로바이더: ${stats.provider.toUpperCase()}`}
                  testId="cache-provider-badge"
                />
                <StatusBadge
                  tone={stats.warmupEnabled ? 'info' : 'neutral'}
                  label={`기동 워밍업: ${stats.warmupEnabled ? '활성' : '비활성'}`}
                  testId="cache-warmup-enabled-badge"
                />
              </>
            )}
          </div>
          <p className="text-xs text-carbon-ink-muted">
            캐시 슬롯별 적재 크기, 히트율, 방출 수, 마지막 워밍업 상태를 확인하고 수동 초기화 또는 워밍업을 실행합니다.
            {stats && (
              <span className="ml-2 font-mono-num">기준 시각: {formatUtcDateTime(stats.generatedAt)}</span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="tertiary"
            size="sm"
            onClick={() => void statsQuery.reload()}
            disabled={refreshing}
            data-testid="cache-refresh-btn"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            새로고침
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void runAction({ kind: 'warmup' })}
            disabled={busy || !stats?.enabled}
            disabledReason={!stats?.enabled ? '캐시 프로바이더가 비활성(none) 상태입니다.' : undefined}
            data-testid="cache-warmup-all-btn"
          >
            <Flame className="w-3.5 h-3.5" aria-hidden="true" />
            전체 워밍업
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => void runAction({ kind: 'evict' })}
            disabled={busy || !stats?.enabled}
            disabledReason={!stats?.enabled ? '캐시 프로바이더가 비활성(none) 상태입니다.' : undefined}
            data-testid="cache-evict-all-btn"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            전체 초기화
          </Button>
        </div>
      </div>

      {notice && (
        <div
          role={warning ? 'alert' : 'status'}
          data-testid="cache-action-notice"
          className={`border border-l-4 p-3 text-sm text-carbon-ink [overflow-wrap:anywhere] ${
            warning ? 'border-carbon-hairline-strong border-l-carbon-warning bg-carbon-warning-surface' : 'border-carbon-success bg-carbon-canvas'
          }`}
        >
          {buildActionNotice(notice)}
        </div>
      )}

      {actionMutation.error !== null && (
        <ErrorBanner error={toDisplayError(actionMutation.error)} onDismiss={actionMutation.clearError} />
      )}

      {statsQuery.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toDisplayError(statsQuery.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void statsQuery.reload()} data-testid="cache-stats-retry">
            캐시 현황 다시 읽기
          </Button>
        </div>
      )}

      {stats && !stats.enabled && (
        <div
          role="status"
          data-testid="cache-disabled-notice"
          className="border border-carbon-hairline-medium border-l-4 border-l-carbon-neutral bg-carbon-surface-1 px-4 py-3 text-xs text-carbon-ink"
        >
          현재 캐시 프로바이더가 <strong className="font-mono-num">none</strong>으로 설정되어 캐시가 비활성 상태입니다.
          운영·로컬 환경에서는 <code className="font-mono-num">plm.cache.provider=caffeine</code>을 사용하세요.
        </div>
      )}

      {statsQuery.status === 'loading' && !stats ? (
        <LoadingState label="캐시 현황을 불러오는 중입니다..." />
      ) : (
        stats &&
        totals && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4" data-testid="cache-summary-cards">
              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="cache-card-size">
                <p className="text-xs text-carbon-ink-muted">총 캐시 항목</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  {totals.size.toLocaleString()}건
                </p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">등록 슬롯 {stats.caches.length}개</p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="cache-card-hit-rate">
                <p className="text-xs text-carbon-ink-muted">전체 히트율</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">{formatPercent(overallHitRate)}</p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">
                  히트 {totals.hits.toLocaleString()} · 미스 {totals.misses.toLocaleString()}
                </p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="cache-card-evictions">
                <p className="text-xs text-carbon-ink-muted">누적 방출 수</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  {totals.evictions.toLocaleString()}건
                </p>
                <p className="text-xs text-carbon-ink-muted">TTL 만료·크기 제한 방출 누적</p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="cache-card-warmup">
                <p className="text-xs text-carbon-ink-muted">워밍업 성공 슬롯</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  {stats.caches.filter((c) => c.warmupStatus === 'SUCCEEDED').length} / {stats.caches.length}
                </p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">
                  실패 {stats.caches.filter((c) => c.warmupStatus === 'FAILED').length}개
                </p>
              </div>
            </div>

            {stats.caches.length === 0 ? (
              <EmptyState title="등록된 캐시 슬롯이 없습니다." />
            ) : (
              <TableScroll label="캐시 현황 표" className="border border-carbon-hairline bg-carbon-canvas">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                      <th className="py-2.5 px-4 font-semibold">캐시 슬롯</th>
                      <th className="py-2.5 px-4 font-semibold">항목 / 한도</th>
                      <th className="py-2.5 px-4 font-semibold">히트 / 미스</th>
                      <th className="py-2.5 px-4 font-semibold">히트율</th>
                      <th className="py-2.5 px-4 font-semibold">방출</th>
                      <th className="py-2.5 px-4 font-semibold">마지막 워밍업</th>
                      <th className="py-2.5 px-4 font-semibold text-right">작업</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.caches.map((entry) => {
                      const warmup = warmupMeta(entry.warmupStatus);
                      return (
                        <tr
                          key={entry.name}
                          className="border-b border-carbon-hairline hover:bg-carbon-hover"
                          data-testid={`cache-row-${entry.name}`}
                        >
                          <td className="cell-name py-3 px-4">
                            <div className="font-mono-num text-xs font-semibold text-carbon-ink">{entry.name}</div>
                            <div className="text-xs text-carbon-ink-muted mt-0.5">{entry.description}</div>
                          </td>
                          <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink whitespace-nowrap">
                            <div>
                              {entry.estimatedSize.toLocaleString()} / {entry.maxSize.toLocaleString()}
                            </div>
                            <div className="text-carbon-ink-muted">TTL {formatTtl(entry.ttlSeconds)}</div>
                          </td>
                          <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink whitespace-nowrap">
                            {entry.hitCount.toLocaleString()} / {entry.missCount.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 font-mono-num text-xs font-semibold text-carbon-ink whitespace-nowrap">
                            {formatPercent(entry.hitRate)}
                          </td>
                          <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                            {entry.evictionCount.toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-xs whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <StatusBadge tone={warmup.tone} label={warmup.label} />
                              {entry.warmupStatus === 'SUCCEEDED' && (
                                <span className="font-mono-num text-carbon-ink-muted">
                                  {entry.lastWarmupLoadedCount}건 ({entry.lastWarmupDurationMs}ms)
                                </span>
                              )}
                              {entry.warmupStatus === 'FAILED' && entry.lastWarmupError && (
                                <span className="font-mono-num text-carbon-error">{entry.lastWarmupError}</span>
                              )}
                            </div>
                            {entry.lastWarmedAt && (
                              <div className="font-mono-num text-carbon-ink-muted mt-1">
                                {formatUtcDateTime(entry.lastWarmedAt)}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                variant="tertiary"
                                size="sm"
                                disabled={busy || !stats.enabled}
                                aria-label={`${entry.name} 캐시 워밍업`}
                                data-testid={`cache-warmup-${entry.name}`}
                                onClick={() => void runAction({ kind: 'warmup', cacheName: entry.name })}
                              >
                                워밍업
                              </Button>
                              <Button
                                variant="tertiary"
                                size="sm"
                                disabled={busy || !stats.enabled}
                                aria-label={`${entry.name} 캐시 초기화`}
                                data-testid={`cache-evict-${entry.name}`}
                                onClick={() => void runAction({ kind: 'evict', cacheName: entry.name })}
                              >
                                초기화
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableScroll>
            )}
          </>
        )
      )}
    </div>
  );
};
