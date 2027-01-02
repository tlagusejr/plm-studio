import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { isAbortError, plmApi, toApiError, type ApiError } from '../../../api/client';
import { createLinkedAbortController } from '../../../api/dateUtils';
import type { Gate, Member, Project, TicketFilter, TicketKind, TicketStatus } from '../../../api/types';
import { EmptyState, ErrorBanner, isTemporaryFailure, LoadingState, RemoteUpdateBanner } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { LoadFailed } from '../common/readNotices';
import { TicketsPanel } from './TicketsPanel';

export const TicketsPage: React.FC = () => {
  const { projects, projectsStatus, projectsError, refreshProjects, sessionEpoch, getRequestContext } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();

  const paramProjectId = searchParams.get('projectId') ?? '';
  const selectedProjectId = paramProjectId || projects[0]?.id || '';

  const projectsUnread = projectsStatus === 'error' && projects.length === 0;
  const projectSelectRef = useRef<HTMLSelectElement>(null);

  const [project, setProject] = useState<Project | null>(null);
  const [gates, setGates] = useState<Gate[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [remoteDetectedVersion, setRemoteDetectedVersion] = useState<number | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  const epochRef = useRef(sessionEpoch);
  const projectIdRef = useRef(selectedProjectId);
  const loadSeqRef = useRef(0);
  const activeAbortRef = useRef<(() => void) | null>(null);

  epochRef.current = sessionEpoch;
  projectIdRef.current = selectedProjectId;

  const loadSelectedProject = useCallback(async () => {
    // TicketsPanel also calls this when a write completes; by then the user may be on another project or session
    if (epochRef.current !== sessionEpoch || projectIdRef.current !== selectedProjectId) return;
    activeAbortRef.current?.();

    if (!selectedProjectId) {
      setProject(null);
      setGates([]);
      setMembers([]);
      return;
    }
    const reqEpoch = epochRef.current;
    const reqProjectId = selectedProjectId;
    const seq = ++loadSeqRef.current;
    const isCurrent = () =>
      loadSeqRef.current === seq &&
      epochRef.current === reqEpoch &&
      projectIdRef.current === reqProjectId;
    const baseCtx = getRequestContext();
    const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
    const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };

    activeAbortRef.current = () => {
      controller.abort();
      cleanup();
    };

    setError(null);
    try {
      const reads = [
        plmApi.getProject(reqProjectId, ctx),
        plmApi.listGates(reqProjectId, ctx),
        plmApi.listMembers(reqProjectId, ctx),
      ] as const;
      // 일시적인 실패가 먼저 와도 권한이 없다는 답을 놓치지 않게 셋을 모두 기다린다.
      const failures = (await Promise.allSettled(reads)).flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
      if (!isCurrent()) return;
      if (failures.length > 0) throw failures.find((err) => !isTemporaryFailure(err)) ?? failures[0];
      const [p, g, m] = await Promise.all(reads);
      setProject(p);
      setGates(g.items);
      setMembers(m.items);
      const maxOther = Math.max(g.projectVersion, m.projectVersion);
      setRemoteDetectedVersion(maxOther > p.projectVersion ? maxOther : null);
    } catch (err) {
      if (isAbortError(err) || !isCurrent()) return;
      const failure = toApiError(err);
      setError(failure);
      setRemoteDetectedVersion(null);
      // 잠시 읽지 못한 것이면 보던 티켓을 남긴다. 다른 프로젝트로 옮겼으면 이미 지웠다.
      if (isTemporaryFailure(failure)) return;
      setProject(null);
      setGates([]);
      setMembers([]);
    } finally {
      cleanup();
    }
  }, [selectedProjectId, sessionEpoch, getRequestContext]);

  const handleRemoteVersionDetected = useCallback(
    (version: number) => {
      if (epochRef.current !== sessionEpoch || projectIdRef.current !== selectedProjectId) return;
      setRemoteDetectedVersion((prev) => (prev === null || version > prev ? version : prev));
    },
    [sessionEpoch, selectedProjectId],
  );

  // Immediately clear stale project data and buttons on user or project switch
  useEffect(() => {
    setProject(null);
    setGates([]);
    setMembers([]);
    setRemoteDetectedVersion(null);
    setError(null);

    void loadSelectedProject();

    return () => {
      activeAbortRef.current?.();
      activeAbortRef.current = null;
    };
  }, [loadSelectedProject, sessionEpoch, selectedProjectId]);

  const initialFilter = useMemo<TicketFilter>(() => {
    const f: TicketFilter = {};
    const k = searchParams.get('kind');
    if (k === 'ISSUE' || k === 'RISK') f.kind = k as TicketKind;
    const s = searchParams.get('status');
    if (s === 'OPEN' || s === 'IN_PROGRESS' || s === 'RESOLVED' || s === 'CLOSED') f.status = s as TicketStatus;
    const g = searchParams.get('gateId');
    if (g) f.gateId = g;
    const b = searchParams.get('blocking');
    if (b === 'true') f.blocking = true;
    else if (b === 'false') f.blocking = false;
    return f;
  }, [searchParams]);

  return (
    <div className="space-y-5" data-testid="tickets-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-carbon-hairline pb-4">
        <div>
          <p className="text-xs text-carbon-ink-muted">PMS</p>
          <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">이슈 / 리스크 관리</h1>
        </div>

        <div className="flex items-center gap-2 min-w-0 max-w-full">
          <label htmlFor="tickets-project-select" className="text-xs font-semibold text-carbon-ink-muted shrink-0">
            대상 프로젝트
          </label>
          <select
            ref={projectSelectRef}
            id="tickets-project-select"
            data-testid="tickets-project-select"
            value={selectedProjectId}
            onChange={(e) => {
              const next = new URLSearchParams(searchParams);
              next.set('projectId', e.target.value);
              setSearchParams(next);
            }}
            className="min-w-0 bg-carbon-surface-1 border border-carbon-hairline-strong px-3 py-1.5 text-xs text-carbon-ink"
          >
            {projects.length === 0 ? (
              <option value="">
                {projectsUnread
                  ? '프로젝트 목록을 불러오지 못함'
                  : projectsStatus === 'loading'
                    ? '프로젝트 목록을 불러오는 중...'
                    : '접근 가능한 프로젝트 없음'}
              </option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} — {p.name}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {/* 사용자가 바뀌면 앞선 사용자의 다시 시도도 함께 내린다. */}
      <LoadFailed
        key={sessionEpoch}
        title="프로젝트 목록을 불러오지 못했습니다."
        show={projectsUnread}
        error={projectsError}
        onRetry={refreshProjects}
        onDone={() => projectSelectRef.current?.focus()}
      />
      <ErrorBanner error={error} onReload={() => void loadSelectedProject()} onRetry={loadSelectedProject} />

      {project && (
        <RemoteUpdateBanner
          currentVersion={project.projectVersion}
          detectedVersion={remoteDetectedVersion}
          onReload={() => {
            setRemoteDetectedVersion(null);
            void loadSelectedProject();
          }}
          onDismiss={() => setRemoteDetectedVersion(null)}
        />
      )}

      {!selectedProjectId && projectsStatus !== 'ready' ? (
        projectsStatus === 'loading' && <LoadingState label="프로젝트 목록을 불러오는 중입니다..." />
      ) : !selectedProjectId ? (
        <EmptyState title="선택된 프로젝트가 없습니다." description="접근 가능한 프로젝트가 있어야 티켓을 관리할 수 있습니다." />
      ) : !project || project.id !== selectedProjectId ? (
        !error && <LoadingState label="프로젝트 티켓 정보를 불러오는 중입니다..." />
      ) : (
        <TicketsPanel
          key={`${sessionEpoch}:${project.id}`}
          project={project}
          gates={gates}
          members={members}
          isPm={project.myRole === 'PM'}
          isMember={project.myRole === 'MEMBER'}
          isReadOnly={project.status !== 'ACTIVE'}
          initialFilter={initialFilter}
          onRemoteVersionDetected={handleRemoteVersionDetected}
          onReloadProject={loadSelectedProject}
        />
      )}
    </div>
  );
};
