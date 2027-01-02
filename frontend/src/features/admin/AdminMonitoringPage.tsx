import React, { useState } from 'react';
import { ClientErrorPanel } from './ClientErrorPanel';
import { RefreshCw } from 'lucide-react';
import { formatUtcDateTime } from '../../api/labels';
import {
  monitoringApi,
  type MonitoringErrorsResponse,
  type MonitoringSlowRequestsResponse,
  type MonitoringSummary,
} from '../../api/monitoring';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge, TableScroll } from '../../components/CarbonUI';
import { useScopedQuery } from '../../hooks';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { useForbidden } from './useForbidden';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0초';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}일`);
  if (hours > 0 || days > 0) parts.push(`${hours}시간`);
  if (mins > 0 || hours > 0 || days > 0) parts.push(`${mins}분`);
  parts.push(`${secs}초`);
  return parts.join(' ');
}

export const AdminMonitoringPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const summaryQuery = useScopedQuery<MonitoringSummary>({
    scopeId: null,
    targetId: 'admin-monitoring-summary',
    load: monitoringApi.getSummary,
  });
  const errorsQuery = useScopedQuery<MonitoringErrorsResponse>({
    scopeId: null,
    targetId: 'admin-monitoring-errors',
    load: (ctx) => monitoringApi.listErrors(ctx, 50),
  });
  const slowQuery = useScopedQuery<MonitoringSlowRequestsResponse>({
    scopeId: null,
    targetId: 'admin-monitoring-slow',
    load: (ctx) => monitoringApi.listSlowRequests(ctx, 50),
  });

  const [showClientErrors, setShowClientErrors] = useState(false);
  const clientQuery = useScopedQuery({
    scopeId: null,
    targetId: 'admin-monitoring-client-errors',
    enabled: showClientErrors,
    load: monitoringApi.listClientErrors,
  });

  useForbidden(onForbidden, summaryQuery.error, errorsQuery.error, slowQuery.error, clientQuery.error);

  const isBusy = (status: string) => status === 'loading' || status === 'refreshing';
  const refreshing = isBusy(summaryQuery.status) || isBusy(errorsQuery.status) || isBusy(slowQuery.status) || isBusy(clientQuery.status);

  const refreshOrigin = React.useRef<HTMLButtonElement | null>(null);
  React.useLayoutEffect(() => {
    if (refreshing) return;
    const button = refreshOrigin.current;
    refreshOrigin.current = null;
    if (button?.isConnected && document.activeElement === document.body) button.focus();
  }, [refreshing]);

  const handleRefresh = (event: React.MouseEvent<HTMLButtonElement>) => {
    refreshOrigin.current = event.currentTarget === document.activeElement ? event.currentTarget : null;
    void summaryQuery.reload();
    void errorsQuery.reload();
    void slowQuery.reload();
    void clientQuery.reload();
  };

  const summary = summaryQuery.data;
  const errors = errorsQuery.data;
  const slow = slowQuery.data;

  return (
    <div className="space-y-6" data-testid="admin-monitoring-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-carbon-ink">운영·모니터링</h2>
          <p className="text-xs text-carbon-ink-muted mt-0.5">
            서버 상태, JVM·DB 커넥션 풀 요약, 최근 5xx 오류 및 느린 요청 버퍼를 확인합니다.
            {summary && (
              <span className="ml-2 font-mono-num">기준 시각: {formatUtcDateTime(summary.generatedAt)}</span>
            )}
          </p>
        </div>
        <Button
          variant="tertiary"
          size="sm"
          onClick={handleRefresh}
          disabled={refreshing}
          data-testid="monitoring-refresh-btn"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
          새로고침
        </Button>
      </div>

      {/* 요약 섹션 */}
      <section aria-labelledby="monitoring-summary-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 id="monitoring-summary-heading" className="text-sm font-semibold text-carbon-ink">
            시스템 요약
          </h3>
          {summary && (
            <StatusBadge
              tone={summary.status === 'UP' ? 'success' : 'warning'}
              label={`상태: ${summary.status}`}
              testId="monitoring-status-badge"
            />
          )}
        </div>

        {summaryQuery.error !== null && (
          <div className="space-y-2">
            <ErrorBanner error={toDisplayError(summaryQuery.error)} />
            <Button variant="tertiary" size="sm" onClick={() => void summaryQuery.reload()}>
              요약 다시 읽기
            </Button>
          </div>
        )}

        {summaryQuery.status === 'loading' && !summary ? (
          <LoadingState label="시스템 요약을 불러오는 중입니다..." />
        ) : (
          summary && (
            <div
              className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
              data-testid="monitoring-summary-cards"
            >
              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="monitoring-card-uptime">
                <p className="text-xs text-carbon-ink-muted">서버 업타임</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">{formatUptime(summary.uptimeSeconds)}</p>
                <p className="text-xs text-carbon-ink-muted">CPU 코어 {summary.jvm.availableProcessors}개</p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="monitoring-card-jvm">
                <p className="text-xs text-carbon-ink-muted">JVM 힙 / 스레드</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  {formatBytes(summary.jvm.heapUsedBytes)} / {formatBytes(summary.jvm.heapMaxBytes)}
                </p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">
                  사용률 {summary.jvm.heapUsagePercent.toFixed(1)}% · 스레드 {summary.jvm.liveThreads} (최대 {summary.jvm.peakThreads})
                </p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="monitoring-card-db">
                <p className="text-xs text-carbon-ink-muted">DB 커넥션 풀</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  활성 {summary.dbPool.activeConnections} / 최대 {summary.dbPool.maxConnections}
                </p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">
                  유휴 {summary.dbPool.idleConnections} · 전체 {summary.dbPool.totalConnections} · 대기 {summary.dbPool.pendingThreads}
                </p>
              </div>

              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-1.5" data-testid="monitoring-card-http">
                <p className="text-xs text-carbon-ink-muted">HTTP 요청 요약</p>
                <p className="text-lg font-semibold font-mono-num text-carbon-ink">
                  총 {summary.http.totalRequests.toLocaleString()}건
                </p>
                <p className="text-xs text-carbon-ink-muted font-mono-num">
                  5xx 오류 {summary.http.serverErrorRequests}건 · 느린 요청({summary.slowRequestThresholdMs}ms+) {summary.http.slowRequests}건
                </p>
              </div>
            </div>
          )
        )}
      </section>

      <ClientErrorPanel open={showClientErrors} toggle={() => setShowClientErrors(!showClientErrors)} query={clientQuery} />

      {/* 최근 5xx 오류 표 */}
      <section aria-labelledby="monitoring-errors-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="monitoring-errors-heading" className="text-sm font-semibold text-carbon-ink">
            최근 5xx 오류
          </h3>
          {errors && (
            <p className="text-xs text-carbon-ink-muted font-mono-num">
              표시 {errors.items.length}건 · 누적 {errors.totalRecorded}건 (버퍼 최대 {errors.capacity}건)
            </p>
          )}
        </div>

        {errorsQuery.error !== null && (
          <div className="space-y-2">
            <ErrorBanner error={toDisplayError(errorsQuery.error)} />
            <Button variant="tertiary" size="sm" onClick={() => void errorsQuery.reload()}>
              최근 오류 다시 읽기
            </Button>
          </div>
        )}

        {errorsQuery.status === 'loading' && !errors ? (
          <LoadingState label="최근 5xx 오류를 불러오는 중입니다..." />
        ) : errors && errors.items.length === 0 ? (
          <EmptyState title="기록된 5xx 오류가 없습니다." />
        ) : (
          errors && (
            <TableScroll label="최근 5xx 오류 표" className="border border-carbon-hairline bg-carbon-canvas">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                    <th className="py-2.5 px-4 font-semibold">시각 (UTC)</th>
                    <th className="py-2.5 px-4 font-semibold">메서드 / 경로</th>
                    <th className="py-2.5 px-4 font-semibold">상태 / 코드</th>
                    <th className="py-2.5 px-4 font-semibold">예외 유형</th>
                    <th className="py-2.5 px-4 font-semibold">traceId</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.items.map((item, idx) => (
                    <tr
                      key={`${item.traceId}-${idx}`}
                      className="border-b border-carbon-hairline"
                      data-testid={`monitoring-error-row-${idx}`}
                    >
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                        {formatUtcDateTime(item.occurredAt)}
                      </td>
                      <td className="cell-name py-3 px-4 font-mono-num text-xs">
                        <span className="font-semibold text-carbon-ink mr-1.5">{item.method}</span>
                        <span className="break-all">{item.path}</span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <StatusBadge tone="error" label={`${item.status} ${item.errorCode}`} />
                      </td>
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink whitespace-nowrap">
                        {item.exceptionType}
                      </td>
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                        {item.traceId}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )
        )}
      </section>

      {/* 최근 느린 요청 표 */}
      <section aria-labelledby="monitoring-slow-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="monitoring-slow-heading" className="text-sm font-semibold text-carbon-ink">
            최근 느린 요청
          </h3>
          {slow && (
            <p className="text-xs text-carbon-ink-muted font-mono-num">
              기준 {slow.thresholdMs}ms 이상 · 표시 {slow.items.length}건 · 누적 {slow.totalRecorded}건 (버퍼 최대 {slow.capacity}건)
            </p>
          )}
        </div>

        {slowQuery.error !== null && (
          <div className="space-y-2">
            <ErrorBanner error={toDisplayError(slowQuery.error)} />
            <Button variant="tertiary" size="sm" onClick={() => void slowQuery.reload()}>
              느린 요청 다시 읽기
            </Button>
          </div>
        )}

        {slowQuery.status === 'loading' && !slow ? (
          <LoadingState label="최근 느린 요청을 불러오는 중입니다..." />
        ) : slow && slow.items.length === 0 ? (
          <EmptyState title="기록된 느린 요청이 없습니다." />
        ) : (
          slow && (
            <TableScroll label="최근 느린 요청 표" className="border border-carbon-hairline bg-carbon-canvas">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                    <th className="py-2.5 px-4 font-semibold">시각 (UTC)</th>
                    <th className="py-2.5 px-4 font-semibold">메서드 / 경로</th>
                    <th className="py-2.5 px-4 font-semibold">상태</th>
                    <th className="py-2.5 px-4 font-semibold">소요 시간</th>
                    <th className="py-2.5 px-4 font-semibold">traceId</th>
                  </tr>
                </thead>
                <tbody>
                  {slow.items.map((item, idx) => (
                    <tr
                      key={`${item.traceId}-${idx}`}
                      className="border-b border-carbon-hairline"
                      data-testid={`monitoring-slow-row-${idx}`}
                    >
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                        {formatUtcDateTime(item.occurredAt)}
                      </td>
                      <td className="cell-name py-3 px-4 font-mono-num text-xs">
                        <span className="font-semibold text-carbon-ink mr-1.5">{item.method}</span>
                        <span className="break-all">{item.path}</span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <StatusBadge
                          tone={item.status >= 500 ? 'error' : item.status >= 400 ? 'warning' : 'info'}
                          label={String(item.status)}
                        />
                      </td>
                      <td className="py-3 px-4 font-mono-num text-xs font-semibold text-carbon-ink whitespace-nowrap">
                        {item.durationMs.toLocaleString()} ms
                      </td>
                      <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                        {item.traceId}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )
        )}
      </section>
    </div>
  );
};
