import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, FolderKanban, Clock, ShieldAlert, CheckSquare, RefreshCw } from 'lucide-react';
import { isAbortError, plmApi, toApiError, type ApiError } from '../../../api/client';
import {
  formatPercent,
  PROJECT_STATUS_LABELS,
  ROLE_LABELS,
  STAGE_SHORT,
} from '../../../api/labels';
import type { DashboardPage as DashboardData } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, isTemporaryFailure, LoadingState, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { PdmListPager } from '../../pdm/common/PdmListPager';

export const DashboardPage: React.FC = () => {
  const { currentUser, sessionEpoch, getRequestContext } = useSession();
  const navigate = useNavigate();

  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  /** 프로젝트 표의 다른 쪽을 부르는 중. 지표와 지금 표는 그대로 둔다. */
  const [moving, setMoving] = useState<boolean>(false);
  const requestRef = useRef(0);
  const [error, setError] = useState<ApiError | null>(null);
  /** 부르지 못한 쪽. 오류를 쪽 이동 단추 곁에 보인다. */
  const [failedPage, setFailedPage] = useState<number | null>(null);
  const movedToRef = useRef(0);
  const epochRef = useRef(sessionEpoch);
  epochRef.current = sessionEpoch;

  const loadDashboard = useCallback(async (page = 0, move = false) => {
    const requestEpoch = epochRef.current;
    const request = ++requestRef.current;
    const isCurrent = () => epochRef.current === requestEpoch && requestRef.current === request;
    setLoading(!move);
    setMoving(move);
    if (move) movedToRef.current = page;
    setError(null);
    setFailedPage(null);
    try {
      let res = await plmApi.getDashboardPage(page, getRequestContext());
      // 그사이 프로젝트가 줄어 없어진 쪽이면 마지막 쪽을 보여 준다.
      if (isCurrent() && res.totalPages > 0 && res.page >= res.totalPages) {
        res = await plmApi.getDashboardPage(res.totalPages - 1, getRequestContext());
      }
      if (!isCurrent()) return;
      setData(res);
    } catch (err) {
      if (isAbortError(err) || !isCurrent()) return;
      const failure = toApiError(err);
      setError(failure);
      // 쪽 이동이 실패했거나 잠시 읽지 못했으면 보던 내용을 그대로 둔다. 권한이 없어졌으면 남기지 않는다.
      if (failure.status === 401 || failure.status === 403 || (!move && !isTemporaryFailure(failure))) setData(null);
      else if (move) setFailedPage(page);
    } finally {
      if (isCurrent()) {
        setLoading(false);
        setMoving(false);
      }
    }
  }, [getRequestContext]);

  useEffect(() => {
    setData(null);
    void loadDashboard();
  }, [loadDashboard, sessionEpoch]);

  const retry = () => loadDashboard(data?.page ?? 0);
  const reload = () => void retry();

  return (
    <div className="space-y-6" data-testid="dashboard-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-carbon-hairline pb-4">
        <div>
          <p className="text-xs text-carbon-ink-muted">PLM 홈</p>
          <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">
            내 대시보드{currentUser ? ` — ${currentUser.displayName}` : ''}
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="tertiary" size="sm" onClick={reload}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
          <Link
            to="/projects"
            className="inline-flex items-center gap-1.5 bg-carbon-primary text-carbon-on-fill px-3.5 py-1.5 text-xs hover:bg-carbon-primary-hover"
          >
            프로젝트 목록
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>

      <ErrorBanner error={failedPage === null ? error : null} onReload={reload} onRetry={retry} />

      {loading ? (
        <LoadingState label="대시보드 집계 데이터를 불러오는 중입니다..." />
      ) : data ? (
        <>
          {/* 4 KPI Cards */}
          <section aria-label="핵심 운영 지표" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <button
              type="button"
              data-testid="kpi-active-projects"
              onClick={() => navigate('/projects?status=ACTIVE')}
              className="text-left border border-carbon-hairline bg-carbon-canvas hover:bg-carbon-hover p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-carbon-ink-muted">
                <span className="text-xs font-semibold">진행 중 프로젝트</span>
                <FolderKanban className="w-4 h-4 text-carbon-accent" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-2xl font-semibold font-mono-num text-carbon-ink">{data.activeCount}</span>
                <span className="text-xs text-carbon-accent inline-flex items-center gap-1">
                  목록 보기 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-overdue-tasks"
              onClick={() =>
                navigate(
                  data.firstOverdueProjectId
                    ? `/projects/${data.firstOverdueProjectId}?tab=wbs&filter=overdue`
                    : '/projects?status=ACTIVE',
                )
              }
              className="text-left border border-carbon-hairline bg-carbon-canvas hover:bg-carbon-hover p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-carbon-ink-muted">
                <span className="text-xs font-semibold">지연 리프 작업</span>
                <Clock className="w-4 h-4 text-carbon-ink" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`text-2xl font-semibold font-mono-num ${
                    data.overdueTaskCount > 0 ? 'text-carbon-error' : 'text-carbon-ink'
                  }`}
                >
                  {data.overdueTaskCount}
                </span>
                <span className="text-xs text-carbon-accent inline-flex items-center gap-1">
                  WBS 확인 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-blocking-tickets"
              onClick={() =>
                navigate(
                  data.firstBlockingProjectId
                    ? `/tickets?projectId=${encodeURIComponent(data.firstBlockingProjectId)}&blocking=true`
                    : '/tickets?blocking=true',
                )
              }
              className="text-left border border-carbon-hairline bg-carbon-canvas hover:bg-carbon-hover p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-carbon-ink-muted">
                <span className="text-xs font-semibold">미해결 차단 티켓</span>
                <ShieldAlert className="w-4 h-4 text-carbon-error" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`text-2xl font-semibold font-mono-num ${
                    data.blockingCount > 0 ? 'text-carbon-error' : 'text-carbon-ink'
                  }`}
                >
                  {data.blockingCount}
                </span>
                <span className="text-xs text-carbon-accent inline-flex items-center gap-1">
                  차단 필터 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-pending-approvals"
              onClick={() => navigate('/approvals?box=mine')}
              className="text-left border border-carbon-hairline bg-carbon-canvas hover:bg-carbon-hover p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-carbon-ink-muted">
                <span className="text-xs font-semibold">내 결재 대기</span>
                <CheckSquare className="w-4 h-4 text-carbon-accent" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-2xl font-semibold font-mono-num text-carbon-ink">{data.pendingMyCount}</span>
                <span className="text-xs text-carbon-accent inline-flex items-center gap-1">
                  결재함 이동 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>
          </section>

          {/* My Projects Table */}
          <section aria-label="내 프로젝트 목록" className="border border-carbon-hairline bg-carbon-canvas">
            <div className="px-5 py-3.5 bg-carbon-surface-1 border-b border-carbon-hairline flex items-center justify-between">
              <h2 className="text-sm font-semibold text-carbon-ink">내 프로젝트 ({data.totalProjects})</h2>
              <span className="text-xs text-carbon-ink-muted">접근 가능한 프로젝트 현황</span>
            </div>

            {data.projects.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  title="접근 가능한 프로젝트가 없습니다."
                  description="새 프로젝트를 생성하거나 프로젝트 멤버로 초대받으면 여기에 표시됩니다."
                />
              </div>
            ) : (
              <TableScroll label="프로젝트 현황 표">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-carbon-hairline bg-carbon-surface-1 text-xs text-carbon-ink-muted">
                      <th className="py-2.5 px-4 font-semibold">코드</th>
                      <th className="py-2.5 px-4 font-semibold">프로젝트명</th>
                      <th className="py-2.5 px-4 font-semibold">상태</th>
                      <th className="py-2.5 px-4 font-semibold">현재 단계</th>
                      <th className="py-2.5 px-4 font-semibold">진척률</th>
                      <th className="py-2.5 px-4 font-semibold">지연 / 차단</th>
                      <th className="py-2.5 px-4 font-semibold">내 역할</th>
                      <th className="py-2.5 px-4 font-semibold">기간</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.projects.map((p) => (
                      <tr
                        key={p.id}
                        className="border-b border-carbon-hairline hover:bg-carbon-hover transition-colors"
                      >
                        <td className="py-3 px-4 font-mono-num font-medium whitespace-nowrap">
                          <Link
                            to={`/projects/${p.id}`}
                            className="text-carbon-accent hover:underline"
                          >
                            {p.code}
                          </Link>
                        </td>
                        <td className="cell-name py-3 px-4 font-medium text-carbon-ink">
                          <Link to={`/projects/${p.id}`} className="hover:text-carbon-accent">
                            {p.name}
                          </Link>
                        </td>
                        <td className="py-3 px-4">
                          <StatusBadge
                            tone={
                              p.status === 'ACTIVE'
                                ? 'info'
                                : p.status === 'COMPLETED'
                                  ? 'success'
                                  : 'error'
                            }
                            label={PROJECT_STATUS_LABELS[p.status]}
                          />
                        </td>
                        <td className="py-3 px-4">
                          {p.currentStage ? (
                            <StatusBadge tone="neutral" label={`${STAGE_SHORT[p.currentStage]} (${p.currentStage})`} />
                          ) : (
                            <span className="text-xs text-carbon-ink-muted">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono-num whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-2 bg-carbon-surface-2 overflow-hidden" aria-hidden="true">
                              <div
                                className="h-full bg-carbon-accent"
                                style={{ width: `${Math.min(100, Math.max(0, p.progress))}%` }}
                              />
                            </div>
                            <span>{formatPercent(p.progress)}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono-num whitespace-nowrap text-xs">
                          <span className={p.overdueTaskCount > 0 ? 'text-carbon-error font-semibold' : 'text-carbon-ink-muted'}>
                            지연 {p.overdueTaskCount}
                          </span>
                          <span className="mx-1.5 text-carbon-separator">/</span>
                          <span className={p.blockingCount > 0 ? 'text-carbon-error font-semibold' : 'text-carbon-ink-muted'}>
                            차단 {p.blockingCount}
                          </span>
                        </td>
                        <td className="py-3 px-4">
                          <StatusBadge
                            tone={p.myRole === 'PM' ? 'info' : 'neutral'}
                            label={p.myRole ? ROLE_LABELS[p.myRole] : 'ADMIN'}
                          />
                        </td>
                        <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                          {p.startDate} ~ {p.endDate}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            )}
            <ErrorBanner
              error={failedPage === null ? null : error}
              onReload={reload}
              onRetry={() => loadDashboard(movedToRef.current, true)}
            />
            {data.totalPages > 1 && (
              <PdmListPager
                paging={{
                  info: { page: data.page, size: data.size, totalItems: data.totalProjects, totalPages: data.totalPages },
                  loading: moving,
                  failed: failedPage !== null,
                  changed: false,
                  goTo: (page) => void loadDashboard(page, true),
                }}
                selectedHidden={false}
              />
            )}
          </section>
        </>
      ) : null}
    </div>
  );
};
