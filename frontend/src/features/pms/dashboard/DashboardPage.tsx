import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, FolderKanban, Clock, ShieldAlert, CheckSquare, RefreshCw } from 'lucide-react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import {
  formatPercent,
  PROJECT_STATUS_LABELS,
  ROLE_LABELS,
  STAGE_SHORT,
} from '../../../api/labels';
import type { Dashboard } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';

export const DashboardPage: React.FC = () => {
  const { currentUser, sessionEpoch, getRequestContext, setProjectVersion } = useSession();
  const navigate = useNavigate();

  const [data, setData] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<ApiError | null>(null);
  const epochRef = useRef(sessionEpoch);
  epochRef.current = sessionEpoch;

  const loadDashboard = useCallback(async () => {
    const requestEpoch = epochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await plmApi.getDashboard(getRequestContext());
      if (epochRef.current !== requestEpoch) return;
      setData(res);
      for (const p of res.projects) {
        setProjectVersion(p.id, p.projectVersion);
      }
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== requestEpoch) return;
      setError(
        err instanceof ApiError
          ? err
          : new ApiError(500, { code: 'INTERNAL_ERROR', message: String(err), traceId: '', violations: [] }),
      );
      setData(null);
    } finally {
      if (epochRef.current === requestEpoch) {
        setLoading(false);
      }
    }
  }, [getRequestContext, setProjectVersion]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard, sessionEpoch]);

  const firstOverdueProject = data?.projects.find((p) => p.overdueTaskCount > 0);
  const firstBlockingProject = data?.projects.find((p) => p.blockingCount > 0);

  return (
    <div className="space-y-6" data-testid="dashboard-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e0e0e0] pb-4">
        <div>
          <p className="text-xs text-[#525252]">PLM 홈</p>
          <h1 className="text-xl font-semibold text-[#161616] mt-0.5">
            내 대시보드{currentUser ? ` — ${currentUser.displayName}` : ''}
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="tertiary" size="sm" onClick={() => void loadDashboard()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
          <Link
            to="/projects"
            className="inline-flex items-center gap-1.5 bg-[#0f62fe] text-white px-3.5 py-1.5 text-xs hover:bg-[#0050e6]"
          >
            프로젝트 목록
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>

      <ErrorBanner error={error} onReload={() => void loadDashboard()} />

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
              className="text-left border border-[#e0e0e0] bg-white hover:bg-[#f4f4f4] p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-[#525252]">
                <span className="text-xs font-semibold">진행 중 프로젝트</span>
                <FolderKanban className="w-4 h-4 text-[#0f62fe]" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-2xl font-semibold font-mono-num text-[#161616]">{data.activeCount}</span>
                <span className="text-xs text-[#0f62fe] inline-flex items-center gap-1">
                  목록 보기 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-overdue-tasks"
              onClick={() =>
                navigate(
                  firstOverdueProject
                    ? `/projects/${firstOverdueProject.id}?tab=wbs&filter=overdue`
                    : '/projects?status=ACTIVE',
                )
              }
              className="text-left border border-[#e0e0e0] bg-white hover:bg-[#f4f4f4] p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-[#525252]">
                <span className="text-xs font-semibold">지연 리프 작업</span>
                <Clock className="w-4 h-4 text-[#161616]" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`text-2xl font-semibold font-mono-num ${
                    data.overdueTaskCount > 0 ? 'text-[#da1e28]' : 'text-[#161616]'
                  }`}
                >
                  {data.overdueTaskCount}
                </span>
                <span className="text-xs text-[#0f62fe] inline-flex items-center gap-1">
                  WBS 확인 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-blocking-tickets"
              onClick={() =>
                navigate(
                  firstBlockingProject
                    ? `/tickets?projectId=${encodeURIComponent(firstBlockingProject.id)}&blocking=true`
                    : '/tickets?blocking=true',
                )
              }
              className="text-left border border-[#e0e0e0] bg-white hover:bg-[#f4f4f4] p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-[#525252]">
                <span className="text-xs font-semibold">미해결 차단 티켓</span>
                <ShieldAlert className="w-4 h-4 text-[#da1e28]" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`text-2xl font-semibold font-mono-num ${
                    data.blockingCount > 0 ? 'text-[#da1e28]' : 'text-[#161616]'
                  }`}
                >
                  {data.blockingCount}
                </span>
                <span className="text-xs text-[#0f62fe] inline-flex items-center gap-1">
                  차단 필터 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>

            <button
              type="button"
              data-testid="kpi-pending-approvals"
              onClick={() => navigate('/approvals?box=mine')}
              className="text-left border border-[#e0e0e0] bg-white hover:bg-[#f4f4f4] p-5 transition-colors flex flex-col justify-between gap-3"
            >
              <div className="flex items-center justify-between text-[#525252]">
                <span className="text-xs font-semibold">내 결재 대기</span>
                <CheckSquare className="w-4 h-4 text-[#0f62fe]" aria-hidden="true" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-2xl font-semibold font-mono-num text-[#161616]">{data.pendingMyCount}</span>
                <span className="text-xs text-[#0f62fe] inline-flex items-center gap-1">
                  결재함 이동 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
            </button>
          </section>

          {/* My Projects Table */}
          <section aria-label="내 프로젝트 목록" className="border border-[#e0e0e0] bg-white">
            <div className="px-5 py-3.5 bg-[#f4f4f4] border-b border-[#e0e0e0] flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#161616]">내 프로젝트 ({data.projects.length})</h2>
              <span className="text-xs text-[#525252]">접근 가능한 프로젝트 현황</span>
            </div>

            {data.projects.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  title="접근 가능한 프로젝트가 없습니다."
                  description="새 프로젝트를 생성하거나 프로젝트 멤버로 초대받으면 여기에 표시됩니다."
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-[#e0e0e0] bg-[#f4f4f4] text-xs text-[#525252]">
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
                        className="border-b border-[#e0e0e0] hover:bg-[#f4f4f4] transition-colors"
                      >
                        <td className="py-3 px-4 font-mono-num font-medium whitespace-nowrap">
                          <Link
                            to={`/projects/${p.id}`}
                            className="text-[#0f62fe] hover:underline"
                          >
                            {p.code}
                          </Link>
                        </td>
                        <td className="py-3 px-4 font-medium text-[#161616]">
                          <Link to={`/projects/${p.id}`} className="hover:text-[#0f62fe]">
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
                            <span className="text-xs text-[#525252]">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono-num whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-2 bg-[#e0e0e0] overflow-hidden" aria-hidden="true">
                              <div
                                className="h-full bg-[#0f62fe]"
                                style={{ width: `${Math.min(100, Math.max(0, p.progress))}%` }}
                              />
                            </div>
                            <span>{formatPercent(p.progress)}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono-num whitespace-nowrap text-xs">
                          <span className={p.overdueTaskCount > 0 ? 'text-[#da1e28] font-semibold' : 'text-[#525252]'}>
                            지연 {p.overdueTaskCount}
                          </span>
                          <span className="mx-1.5 text-[#c6c6c6]">/</span>
                          <span className={p.blockingCount > 0 ? 'text-[#da1e28] font-semibold' : 'text-[#525252]'}>
                            차단 {p.blockingCount}
                          </span>
                        </td>
                        <td className="py-3 px-4">
                          <StatusBadge
                            tone={p.myRole === 'PM' ? 'info' : 'neutral'}
                            label={p.myRole ? ROLE_LABELS[p.myRole] : 'ADMIN'}
                          />
                        </td>
                        <td className="py-3 px-4 font-mono-num text-xs text-[#525252] whitespace-nowrap">
                          {p.startDate} ~ {p.endDate}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
};
