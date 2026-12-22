import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Lock } from 'lucide-react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import {
  formatPercent,
  PROJECT_STATUS_LABELS,
  ROLE_LABELS,
  STAGE_LABELS,
} from '../../../api/labels';
import type { Gate, Member, Project, Violation } from '../../../api/types';
import { ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { DeliverablesTab } from '../deliverables/DeliverablesTab';
import { GatesTab } from '../gates/GatesTab';
import { TicketsPanel } from '../tickets/TicketsPanel';
import { WbsTab } from '../wbs/WbsTab';
import { OverviewTab } from './OverviewTab';

export type ProjectTabKey = 'overview' | 'gates' | 'wbs' | 'deliverables' | 'tickets';

const VALID_TABS: ProjectTabKey[] = ['overview', 'gates', 'wbs', 'deliverables', 'tickets'];

const TAB_LABELS: Record<ProjectTabKey, string> = {
  overview: '개요',
  gates: '게이트 보드',
  wbs: 'WBS · 간트',
  deliverables: '산출물',
  tickets: '이슈 / 리스크',
};

export const ProjectDetailPage: React.FC = () => {
  const { id: projectId = '', tab: pathTab } = useParams<{ id: string; tab?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const { currentUser, sessionEpoch, getRequestContext, setProjectVersion, refreshProjects } = useSession();

  const rawTab = pathTab ?? searchParams.get('tab') ?? 'overview';
  const activeTab: ProjectTabKey = VALID_TABS.includes(rawTab as ProjectTabKey)
    ? (rawTab as ProjectTabKey)
    : 'overview';
  const highlightId = searchParams.get('highlight');
  const filterParam = searchParams.get('filter');

  const [project, setProject] = useState<Project | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [gates, setGates] = useState<Gate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const epochRef = useRef(sessionEpoch);
  epochRef.current = sessionEpoch;

  const loadAll = useCallback(async () => {
    if (!projectId) return;
    const reqEpoch = epochRef.current;
    setLoading(true);
    setError(null);
    try {
      const ctx = getRequestContext();
      const [proj, memRes, gateRes] = await Promise.all([
        plmApi.getProject(projectId, ctx),
        plmApi.listMembers(projectId, ctx),
        plmApi.listGates(projectId, ctx),
      ]);
      if (epochRef.current !== reqEpoch) return;
      setProject(proj);
      setMembers(memRes.items);
      setGates(gateRes.items);
      setProjectVersion(proj.id, proj.projectVersion);
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== reqEpoch) return;
      setProject(null);
      setError(
        err instanceof ApiError
          ? err
          : new ApiError(500, { code: 'INTERNAL_ERROR', message: String(err), traceId: '', violations: [] }),
      );
    } finally {
      if (epochRef.current === reqEpoch) setLoading(false);
    }
  }, [projectId, getRequestContext, setProjectVersion]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, sessionEpoch]);

  const handleTabChange = (nextTab: ProjectTabKey, extra?: { highlight?: string }) => {
    const nextParams = new URLSearchParams();
    nextParams.set('tab', nextTab);
    if (extra?.highlight) nextParams.set('highlight', extra.highlight);
    if (pathTab) {
      navigate(`/projects/${projectId}?${nextParams.toString()}`);
    } else {
      setSearchParams(nextParams);
    }
  };

  const handleVersionUpdated = useCallback(
    (ver: number) => {
      setProjectVersion(projectId, ver);
      setProject((prev) => (prev ? { ...prev, projectVersion: ver } : prev));
    },
    [projectId, setProjectVersion],
  );

  const handleNavigateViolation = (v: Violation) => {
    if (
      v.code === 'DELIVERABLE_NOT_APPROVED' ||
      v.code === 'DELIVERABLE_APPROVAL_PENDING' ||
      v.code === 'REQUIRED_DELIVERABLE_MISSING' ||
      v.code === 'EVIDENCE_CHANGED'
    ) {
      handleTabChange('deliverables', v.entityId ? { highlight: v.entityId } : undefined);
      return;
    }
    if (v.code === 'BLOCKING_TICKET_OPEN') {
      handleTabChange('tickets', v.entityId ? { highlight: v.entityId } : undefined);
      return;
    }
    if (v.code === 'TASK_OUT_OF_RANGE') {
      handleTabChange('wbs', v.entityId ? { highlight: v.entityId } : undefined);
      return;
    }
  };

  if (loading && !project) {
    return <LoadingState label="프로젝트 상세 정보를 불러오는 중입니다..." />;
  }

  if (error && !project) {
    return (
      <div className="space-y-4" data-testid="project-detail-error">
        <Link to="/projects" className="text-xs text-[#0f62fe] hover:underline inline-flex items-center gap-1">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          프로젝트 목록으로 돌아가기
        </Link>
        <ErrorBanner error={error} onReload={() => void loadAll()} />
      </div>
    );
  }

  if (!project) return null;

  const isPm = project.myRole === 'PM';
  const isMember = project.myRole === 'MEMBER';
  const isOwnerPm = isPm && currentUser?.id === project.ownerId;
  const isReadOnly = project.status !== 'ACTIVE';

  return (
    <div className="space-y-5" data-testid="project-detail-page">
      {/* Header */}
      <div className="border-b border-[#e0e0e0] pb-4 space-y-3">
        <Link to="/projects" className="text-xs text-[#0f62fe] hover:underline inline-flex items-center gap-1">
          <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          프로젝트 목록
        </Link>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono-num text-xs font-semibold bg-[#f4f4f4] border border-[#161616] px-2 py-0.5">
                {project.code}
              </span>
              <StatusBadge
                tone={project.status === 'ACTIVE' ? 'info' : project.status === 'COMPLETED' ? 'success' : 'error'}
                label={PROJECT_STATUS_LABELS[project.status]}
              />
              {project.currentStage && (
                <StatusBadge tone="neutral" label={STAGE_LABELS[project.currentStage]} />
              )}
              <StatusBadge
                tone={isPm ? 'info' : 'neutral'}
                label={project.myRole ? `내 역할: ${ROLE_LABELS[project.myRole]}` : 'ADMIN 조회'}
              />
            </div>
            <h1 className="text-xl font-semibold text-[#161616] mt-2">{project.name}</h1>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs bg-[#f4f4f4] border border-[#e0e0e0] px-4 py-2.5">
            <div>
              <span className="text-[#525252] block">기간</span>
              <span className="font-mono-num font-semibold text-[#161616]">
                {project.startDate} ~ {project.endDate}
              </span>
            </div>
            <div className="border-l border-[#e0e0e0] pl-4">
              <span className="text-[#525252] block">전체 진척</span>
              <span className="font-mono-num font-semibold text-[#161616]" data-testid="project-header-progress">
                {formatPercent(project.progress)}
              </span>
            </div>
            <div className="border-l border-[#e0e0e0] pl-4">
              <span className="text-[#525252] block">버전</span>
              <span className="font-mono-num font-semibold text-[#161616]" data-testid="project-header-version">
                v{project.projectVersion}
              </span>
            </div>
          </div>
        </div>

        {isReadOnly && (
          <div
            data-testid="project-readonly-banner"
            className="border border-[#161616] bg-[#f4f4f4] px-3.5 py-2 text-xs text-[#161616] flex items-center gap-2"
          >
            <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>
              이 프로젝트는 <strong>{PROJECT_STATUS_LABELS[project.status]}</strong> 상태이므로 읽기 전용입니다. 모든
              변경 액션이 비활성화되었습니다.
            </span>
          </div>
        )}
      </div>

      {/* Carbon Horizontal Tabs */}
      <div className="border-b border-[#e0e0e0] flex overflow-x-auto" role="tablist" aria-label="프로젝트 하위 탭">
        {VALID_TABS.map((tabKey) => {
          const selected = activeTab === tabKey;
          return (
            <button
              key={tabKey}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`project-tab-${tabKey}`}
              onClick={() => handleTabChange(tabKey)}
              className={`px-4 sm:px-5 py-3 text-sm whitespace-nowrap border-b-2 transition-colors ${
                selected
                  ? 'border-b-[#0f62fe] text-[#161616] font-semibold bg-white'
                  : 'border-b-transparent text-[#525252] hover:text-[#161616] hover:bg-[#f4f4f4]'
              }`}
            >
              {TAB_LABELS[tabKey]}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div>
        {activeTab === 'overview' && (
          <OverviewTab
            project={project}
            members={members}
            isPm={isPm}
            isOwnerPm={isOwnerPm}
            isReadOnly={isReadOnly}
            onProjectUpdated={(updated) => {
              setProject(updated);
              void refreshProjects();
            }}
            onVersionUpdated={handleVersionUpdated}
            onReloadAll={async () => {
              await loadAll();
              await refreshProjects();
            }}
          />
        )}

        {activeTab === 'gates' && (
          <GatesTab
            project={project}
            gates={gates}
            members={members}
            isPm={isPm}
            isReadOnly={isReadOnly}
            onVersionUpdated={handleVersionUpdated}
            onReloadAll={async () => {
              await loadAll();
              await refreshProjects();
            }}
            onNavigateViolation={handleNavigateViolation}
          />
        )}

        {activeTab === 'wbs' && (
          <WbsTab
            project={project}
            members={members}
            isPm={isPm}
            isMember={isMember}
            isReadOnly={isReadOnly}
            highlightTaskId={highlightId}
            overdueOnly={filterParam === 'overdue'}
            onVersionUpdated={handleVersionUpdated}
            onReloadProject={async () => {
              await loadAll();
              await refreshProjects();
            }}
          />
        )}

        {activeTab === 'deliverables' && (
          <DeliverablesTab
            project={project}
            gates={gates}
            members={members}
            isPm={isPm}
            isMember={isMember}
            isReadOnly={isReadOnly}
            highlightDeliverableId={highlightId}
            onVersionUpdated={handleVersionUpdated}
            onReloadProject={loadAll}
          />
        )}

        {activeTab === 'tickets' && (
          <TicketsPanel
            project={project}
            gates={gates}
            members={members}
            isPm={isPm}
            isMember={isMember}
            isReadOnly={isReadOnly}
            highlightTicketId={highlightId}
            onVersionUpdated={handleVersionUpdated}
            onReloadProject={loadAll}
          />
        )}
      </div>
    </div>
  );
};
