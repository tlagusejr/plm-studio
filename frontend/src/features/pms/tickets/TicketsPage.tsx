import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import { createLinkedAbortController } from '../../../api/dateUtils';
import type { Gate, Member, Project, TicketFilter, TicketKind, TicketStatus } from '../../../api/types';
import { EmptyState, ErrorBanner, LoadingState, RemoteUpdateBanner } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { TicketsPanel } from './TicketsPanel';

export const TicketsPage: React.FC = () => {
  const { projects, sessionEpoch, getRequestContext } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();

  const paramProjectId = searchParams.get('projectId') ?? '';
  const selectedProjectId = paramProjectId || projects[0]?.id || '';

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
    const baseCtx = getRequestContext();
    const { controller, cleanup } = createLinkedAbortController(baseCtx.signal);
    const ctx = { demoUser: baseCtx.demoUser, signal: controller.signal };

    activeAbortRef.current = () => {
      controller.abort();
      cleanup();
    };

    setError(null);
    try {
      const [p, g, m] = await Promise.all([
        plmApi.getProject(reqProjectId, ctx),
        plmApi.listGates(reqProjectId, ctx),
        plmApi.listMembers(reqProjectId, ctx),
      ]);
      if (
        loadSeqRef.current !== seq ||
        epochRef.current !== reqEpoch ||
        projectIdRef.current !== reqProjectId
      ) {
        return;
      }
      setProject(p);
      setGates(g.items);
      setMembers(m.items);
      const maxOther = Math.max(g.projectVersion, m.projectVersion);
      setRemoteDetectedVersion(maxOther > p.projectVersion ? maxOther : null);
    } catch (err) {
      if (
        isAbortError(err) ||
        loadSeqRef.current !== seq ||
        epochRef.current !== reqEpoch ||
        projectIdRef.current !== reqProjectId
      ) {
        return;
      }
      setError(
        err instanceof ApiError
          ? err
          : new ApiError(500, { code: 'INTERNAL_ERROR', message: String(err), traceId: '', violations: [] }),
      );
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
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e0e0e0] pb-4">
        <div>
          <p className="text-xs text-[#525252]">PMS</p>
          <h1 className="text-xl font-semibold text-[#161616] mt-0.5">이슈 / 리스크 관리</h1>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="tickets-project-select" className="text-xs font-semibold text-[#525252]">
            대상 프로젝트
          </label>
          <select
            id="tickets-project-select"
            data-testid="tickets-project-select"
            value={selectedProjectId}
            onChange={(e) => {
              const next = new URLSearchParams(searchParams);
              next.set('projectId', e.target.value);
              setSearchParams(next);
            }}
            className="bg-[#f4f4f4] border border-[#161616] px-3 py-1.5 text-xs text-[#161616]"
          >
            {projects.length === 0 ? (
              <option value="">접근 가능한 프로젝트 없음</option>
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

      <ErrorBanner error={error} onReload={() => void loadSelectedProject()} />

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

      {!selectedProjectId ? (
        <EmptyState title="선택된 프로젝트가 없습니다." description="접근 가능한 프로젝트가 있어야 티켓을 관리할 수 있습니다." />
      ) : !project || project.id !== selectedProjectId ? (
        <LoadingState label="프로젝트 티켓 정보를 불러오는 중입니다..." />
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
