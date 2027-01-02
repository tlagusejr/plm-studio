import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trash2, UserPlus, Ban, Save } from 'lucide-react';
import { plmApi, type ApiError } from '../../../api/client';
import { formatUtcDateTime, ROLE_LABELS } from '../../../api/labels';
import type { Member, Project, ProjectRole, Violation } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices } from '../../../hooks';
import { LoadFailed } from '../common/readNotices';
import { useProjectQuery } from '../common/useProjectQuery';
import { useProjectSave } from '../common/useProjectSave';
import { RESTRICTED_ITEMS_TEXT } from '../gates/GatePdmTargets';
import { PdmLinkCard } from '../../../slots/pdm/PdmLinkCard';

/** 감사 기록 표에 그리는 최대 행 수. */
const AUDIT_ROWS = 50;

interface OverviewTabProps {
  project: Project;
  members: Member[];
  membersVersion: number;
  reloadToken: number;
  explicitReloadToken: number;
  isPm: boolean;
  /** 취소 권한을 가진 PM인지. 소유자를 다른 PM이 바꿨다면 소유자와 다를 수 있다. */
  canCancelProject: boolean;
  isReadOnly: boolean;
  onRemoteVersionDetected: (version: number) => void;
  onReloadAll: (options?: { explicit?: boolean }) => Promise<void>;
  onNavigateViolation: (v: Violation) => void;
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  project,
  members,
  membersVersion,
  reloadToken,
  explicitReloadToken,
  isPm,
  canCancelProject,
  isReadOnly,
  onRemoteVersionDetected,
  onReloadAll,
  onNavigateViolation,
}) => {
  const { demoUsers, sessionEpoch, userDisplayName, isInactiveUser } = useSession();
  const { memberLabel, recheckAfter } = useMemberChoices();

  // Form fields bound strictly to the rendered snapshot's version (formBaseVersion)
  const [name, setName] = useState(project.name);
  const [startDate, setStartDate] = useState(project.startDate);
  const [endDate, setEndDate] = useState(project.endDate);
  const [formBaseVersion, setFormBaseVersion] = useState<number>(project.projectVersion);

  const [addUserId, setAddUserId] = useState('');
  const [addRole, setAddRole] = useState<ProjectRole>('MEMBER');
  const [nextOwner, setNextOwner] = useState<Member | null>(null);

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBaseVersion, setCancelBaseVersion] = useState<number>(project.projectVersion);
  const [cancelReason, setCancelReason] = useState('');

  const [actionError, setActionError] = useState<ApiError | string | null>(null);

  // 셋은 서로를 막지 않는다. 창을 닫았다 다시 열어도 앞선 저장이 끝날 때까지 누를 수 없게 startForm을 부르지 않는다.
  const saveOptions = { setError: setActionError, reload: () => onReloadAll() };
  const metaSave = useProjectSave(saveOptions);
  const memberSave = useProjectSave(saveOptions);
  const cancelSave = useProjectSave(saveOptions);

  // Snapshot that the current draft started from; dirty drafts keep both input values and formBaseVersion
  const baseSnapshotRef = useRef({
    name: project.name,
    startDate: project.startDate,
    endDate: project.endDate,
  });
  const formValuesRef = useRef({ name, startDate, endDate });
  const draftSeqRef = useRef(0);
  const lastProjectIdRef = useRef(project.id);
  const lastExplicitReloadRef = useRef(explicitReloadToken);
  formValuesRef.current = { name, startDate, endDate };

  const syncFormToProject = useCallback((p: Project) => {
    setName(p.name);
    setStartDate(p.startDate);
    setEndDate(p.endDate);
    setFormBaseVersion(p.projectVersion);
    baseSnapshotRef.current = {
      name: p.name,
      startDate: p.startDate,
      endDate: p.endDate,
    };
    formValuesRef.current = {
      name: p.name,
      startDate: p.startDate,
      endDate: p.endDate,
    };
  }, []);

  // Sync form inputs only on project switch, explicit user reload, or when the draft has no unsaved edits —
  // never wipe dirty inputs or silently bump If-Match formBaseVersion on background/member reloads.
  useEffect(() => {
    const isProjectChanged = project.id !== lastProjectIdRef.current;
    const isExplicitReload = explicitReloadToken !== lastExplicitReloadRef.current;
    lastProjectIdRef.current = project.id;
    lastExplicitReloadRef.current = explicitReloadToken;

    const cur = formValuesRef.current;
    const base = baseSnapshotRef.current;
    const isDirty =
      cur.name !== base.name ||
      cur.startDate !== base.startDate ||
      cur.endDate !== base.endDate;

    if (isProjectChanged || isExplicitReload || !isDirty) {
      syncFormToProject(project);
    }
  }, [project, reloadToken, explicitReloadToken, syncFormToProject]);

  useEffect(() => {
    setNextOwner(null);
    setCancelOpen(false);
    setActionError(null);
  }, [sessionEpoch]);

  // 둘을 따로 읽어 한쪽의 실패가 다른 쪽을 가리지 않게 한다.
  // 잠시 다시 읽지 못하면 오류를 띄우지 않고 마지막 기록을 남긴다. 한 번도 읽지 못했거나 거절됐을 때만 그 자리에서 알린다.
  const reloadKey = `${project.projectVersion}:${reloadToken}`;
  // Never silently overwrite editable snapshot projectVersion from auxiliary GETs!
  const onLoaded = (res: { projectVersion: number }) => {
    if (res.projectVersion > project.projectVersion) onRemoteVersionDetected(res.projectVersion);
  };
  const auditQuery = useProjectQuery({
    projectId: project.id,
    targetId: 'audit',
    reloadKey,
    dropDenied: true,
    load: (ctx) => plmApi.listAudit(project.id, ctx),
    onLoaded,
  });
  const linkQuery = useProjectQuery({
    projectId: project.id,
    targetId: 'links',
    reloadKey,
    dropDenied: true,
    load: (ctx) => plmApi.listLinks(project.id, ctx),
    onLoaded,
  });
  const auditRef = useRef<HTMLElement>(null);
  const loadingAudit = auditQuery.loading;
  const auditFailed = auditQuery.status === 'error' && auditQuery.data === null;
  const audits = auditQuery.data?.items ?? [];
  const auditsRestricted = auditQuery.data?.hasRestrictedItems ?? false;

  const handleSaveMeta = (e: React.FormEvent) => {
    e.preventDefault();
    const saveDraftSeq = draftSeqRef.current;
    void metaSave.save(
      (ctx) => plmApi.updateProject(project.id, { name: name.trim(), startDate, endDate }, formBaseVersion, ctx),
      {
        onSaved: (res) => {
          if (draftSeqRef.current === saveDraftSeq) syncFormToProject({ ...res.result, projectVersion: res.projectVersion });
        },
      },
    );
  };

  const handleCancelProject = (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelReason.trim()) {
      setActionError('프로젝트 취소 사유를 입력하세요.');
      return;
    }
    void cancelSave.save((ctx) => plmApi.cancelProject(project.id, { reason: cancelReason.trim() }, cancelBaseVersion, ctx), {
      onSaved: () => {
        setCancelOpen(false);
        setCancelReason('');
      },
    });
  };

  const handlePutMember = (userId: string, role: ProjectRole) =>
    memberSave.save((ctx) => plmApi.putMember(project.id, userId, { role }, membersVersion, ctx), {
      onSaved: () => setAddUserId(''),
      onFailed: recheckAfter,
    });

  const handleChangeOwner = async (userId: string) => {
    await memberSave.save((ctx) => plmApi.putProjectOwner(project.id, { ownerId: userId }, membersVersion, ctx), {
      onFailed: recheckAfter,
    });
    setNextOwner(null);
  };

  const handleDeleteMember = (userId: string) =>
    memberSave.save((ctx) => plmApi.deleteMember(project.id, userId, membersVersion, ctx));

  const nonMemberUsers = useMemo(() => {
    const existing = new Set(members.map((m) => m.userId));
    return demoUsers.filter((u) => !existing.has(u.id));
  }, [demoUsers, members]);
  const selectedAddUserAvailable = nonMemberUsers.some((u) => u.id === addUserId);

  return (
    <div className="space-y-6" data-testid="overview-tab">
      <ErrorBanner
        error={actionError}
        onDismiss={() => setActionError(null)}
        onReload={() => {
          setActionError(null);
          void onReloadAll({ explicit: true });
        }}
        onViolationClick={onNavigateViolation}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Project Meta & Period */}
        <section className="border border-carbon-hairline bg-carbon-canvas p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-carbon-hairline pb-3">
            <h2 className="text-sm font-semibold text-carbon-ink">프로젝트 기본 정보 및 기간</h2>
            {canCancelProject && !isReadOnly && (
              <Button
                variant="danger"
                size="sm"
                data-testid="open-cancel-project-btn"
                onClick={() => {
                  setActionError(null);
                  setCancelBaseVersion(project.projectVersion);
                  setCancelOpen(true);
                }}
              >
                <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                프로젝트 취소
              </Button>
            )}
          </div>

          <form onSubmit={handleSaveMeta} className="space-y-4">
            <div className="grid grid-cols-2 gap-3 text-xs bg-carbon-surface-1 border border-carbon-hairline p-3">
              <div>
                <span className="text-carbon-ink-muted block">프로젝트 코드</span>
                <span className="font-mono-num font-semibold text-carbon-ink">{project.code}</span>
              </div>
              <div>
                <span className="text-carbon-ink-muted block">소유 PM</span>
                <span className="font-medium text-carbon-ink">{userDisplayName(project.ownerId)}</span>
                {project.cancelOwnerId && (
                  <span className="text-carbon-ink-muted block" data-testid="project-cancel-owner">
                    취소 권한 {userDisplayName(project.cancelOwnerId)}
                  </span>
                )}
              </div>
            </div>

            <div>
              <label htmlFor="overview-project-name" className="block text-xs font-semibold text-carbon-ink mb-1">
                프로젝트명
              </label>
              <input
                id="overview-project-name"
                data-testid="overview-project-name"
                type="text"
                value={name}
                disabled={!isPm || isReadOnly}
                onChange={(e) => {
                  draftSeqRef.current += 1;
                  setName(e.target.value);
                }}
                className="carbon-input"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="overview-start-date" className="block text-xs font-semibold text-carbon-ink mb-1">
                  시작일
                </label>
                <input
                  id="overview-start-date"
                  data-testid="overview-start-date"
                  type="date"
                  value={startDate}
                  disabled={!isPm || isReadOnly}
                  onChange={(e) => {
                    draftSeqRef.current += 1;
                    setStartDate(e.target.value);
                  }}
                  className="carbon-input font-mono-num"
                />
              </div>
              <div>
                <label htmlFor="overview-end-date" className="block text-xs font-semibold text-carbon-ink mb-1">
                  종료일
                </label>
                <input
                  id="overview-end-date"
                  data-testid="overview-end-date"
                  type="date"
                  value={endDate}
                  disabled={!isPm || isReadOnly}
                  onChange={(e) => {
                    draftSeqRef.current += 1;
                    setEndDate(e.target.value);
                  }}
                  className="carbon-input font-mono-num"
                />
              </div>
            </div>

            {isPm && !isReadOnly ? (
              <div className="flex justify-end">
                <Button type="submit" variant="primary" size="sm" disabled={metaSave.saving} data-testid="save-project-meta-btn">
                  <Save className="w-3.5 h-3.5" aria-hidden="true" />
                  {metaSave.saving ? '저장 중...' : '변경 저장'}
                </Button>
              </div>
            ) : (
              <p className="text-xs text-carbon-ink-muted">
                {isReadOnly
                  ? '완료 또는 취소된 프로젝트는 읽기 전용입니다.'
                  : 'PM 권한이 있는 멤버만 프로젝트 정보와 기간을 수정할 수 있습니다.'}
              </p>
            )}
          </form>
        </section>

        {/* Member Management */}
        <section className="border border-carbon-hairline bg-carbon-canvas p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-carbon-hairline pb-3">
            <h2 className="text-sm font-semibold text-carbon-ink">프로젝트 멤버 ({members.length})</h2>
            <span className="text-xs text-carbon-ink-muted">역할별 접근·쓰기 제어</span>
          </div>
          <p className="text-xs text-carbon-ink-muted" data-testid="project-owner-change-policy">
            소유자는 항상 PM이며 PM이면 누구나 바꿀 수 있습니다.
          </p>

          {isPm && !isReadOnly && (
            <div className="flex flex-wrap gap-2 bg-carbon-surface-1 border border-carbon-hairline p-3">
              <select
                aria-label="멤버로 추가할 사용자"
                data-testid="member-add-user-select"
                value={selectedAddUserAvailable ? addUserId : ''}
                onChange={(e) => setAddUserId(e.target.value)}
                className="carbon-input flex-1 min-w-[150px] bg-carbon-canvas"
              >
                <option value="">사용자 선택...</option>
                {nonMemberUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName} ({u.login})
                  </option>
                ))}
              </select>
              <select
                aria-label="멤버 역할"
                data-testid="member-add-role-select"
                value={addRole}
                onChange={(e) => setAddRole(e.target.value as ProjectRole)}
                className="carbon-input w-32 bg-carbon-canvas"
              >
                <option value="MEMBER">담당자</option>
                <option value="APPROVER">결재자</option>
                <option value="VIEWER">조회자</option>
                <option value="PM">PM</option>
              </select>
              <Button
                variant="secondary"
                size="sm"
                data-testid="member-add-btn"
                disabled={!selectedAddUserAvailable || memberSave.saving}
                onClick={() => void handlePutMember(addUserId, addRole)}
              >
                <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
                추가
              </Button>
            </div>
          )}

          <TableScroll label="멤버 표">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                  <th className="py-2 px-3 font-semibold">이름</th>
                  <th className="py-2 px-3 font-semibold">역할</th>
                  {isPm && !isReadOnly && <th className="py-2 px-3 font-semibold text-right">관리</th>}
                </tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const isOwner = m.userId === project.ownerId;
                  return (
                    <tr key={m.userId} className="border-b border-carbon-hairline" data-testid={`member-row-${m.userId}`}>
                      <td className="py-2.5 px-3 font-medium text-carbon-ink">
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <span>{memberLabel(m)}</span>
                          {isOwner && (
                            <span className="text-[11px] text-carbon-accent border border-carbon-accent px-1 whitespace-nowrap">
                              소유자
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        {isPm && !isReadOnly && !isOwner ? (
                          <select
                            aria-label={`${m.displayName} 역할 변경`}
                            data-testid={`member-role-select-${m.userId}`}
                            value={m.role}
                            disabled={memberSave.saving}
                            onChange={(e) => void handlePutMember(m.userId, e.target.value as ProjectRole)}
                            className="bg-carbon-surface-1 border border-carbon-hairline-medium px-2 py-1 text-xs"
                          >
                            <option value="PM">PM</option>
                            <option value="MEMBER">담당자 (MEMBER)</option>
                            <option value="APPROVER">결재자 (APPROVER)</option>
                            <option value="VIEWER">조회자 (VIEWER)</option>
                          </select>
                        ) : (
                          <StatusBadge
                            tone={m.role === 'PM' ? 'info' : 'neutral'}
                            label={ROLE_LABELS[m.role]}
                          />
                        )}
                      </td>
                      {isPm && !isReadOnly && (
                        <td className="py-2.5 px-3 text-right">
                          {isOwner && project.cancelOwnerId && canCancelProject && !isInactiveUser(m.userId) ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={memberSave.saving}
                              data-testid="project-give-cancel-btn"
                              onClick={() => setNextOwner(m)}
                              aria-label={`${m.displayName}에게 취소 권한 넘기기`}
                            >
                              취소 권한 넘기기
                            </Button>
                          ) : isOwner ? (
                            <span className="text-carbon-ink-muted">고정</span>
                          ) : (
                            <div className="flex justify-end gap-1">
                              {m.role === 'PM' && !isInactiveUser(m.userId) && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={memberSave.saving}
                                  data-testid={`member-make-owner-${m.userId}`}
                                  onClick={() => setNextOwner(m)}
                                  aria-label={`${m.displayName}에게 소유자 넘기기`}
                                >
                                  소유자로 변경
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={memberSave.saving}
                                onClick={() => void handleDeleteMember(m.userId)}
                                aria-label={`${m.displayName} 해제`}
                                className="text-carbon-error"
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                해제
                              </Button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroll>
        </section>
      </div>

      {/* PDM Link Card */}
      <PdmLinkCard
        links={linkQuery.data?.items ?? []}
        loading={linkQuery.loading}
        failed={linkQuery.status === 'error' && linkQuery.data === null}
        error={linkQuery.error}
        onRetry={linkQuery.reload}
      />

      {/* Audit Log */}
      <section ref={auditRef} tabIndex={-1} className="border border-carbon-hairline bg-carbon-canvas" aria-label="최근 감사 로그">
        <div className="px-5 py-3.5 bg-carbon-surface-1 border-b border-carbon-hairline flex items-center justify-between">
          <h2 className="text-sm font-semibold text-carbon-ink">최근 감사 기록{auditQuery.data && ` (${audits.length})`}</h2>
          <span className="text-xs text-carbon-ink-muted">최신순 최대 200건</span>
        </div>

        <LoadFailed
          title="감사 기록을 불러오지 못했습니다."
          show={auditFailed}
          error={auditQuery.error}
          onRetry={auditQuery.reload}
          onDone={() => auditRef.current?.focus()}
        />
        {loadingAudit ? (
          <div className="p-4">
            <LoadingState label="감사 기록을 불러오는 중입니다..." />
          </div>
        ) : auditFailed || (audits.length === 0 && auditsRestricted) ? null : audits.length === 0 ? (
          <div className="p-4">
            <EmptyState title="감사 기록이 없습니다." />
          </div>
        ) : (
          <TableScroll label="감사 기록 표">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                  <th className="py-2 px-3 font-semibold">시각 (UTC)</th>
                  <th className="py-2 px-3 font-semibold">행위자</th>
                  <th className="py-2 px-3 font-semibold">액션</th>
                  <th className="py-2 px-3 font-semibold">대상</th>
                  <th className="py-2 px-3 font-semibold">상태 전이</th>
                  <th className="py-2 px-3 font-semibold">Trace ID</th>
                </tr>
              </thead>
              <tbody>
                {audits.slice(0, AUDIT_ROWS).map((a) => (
                  <tr key={a.id} className="border-b border-carbon-hairline hover:bg-carbon-hover">
                    <td className="py-2 px-3 font-mono-num whitespace-nowrap text-carbon-ink-muted">
                      {formatUtcDateTime(a.occurredAt)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">{userDisplayName(a.actorId)}</td>
                    <td className="py-2 px-3 font-mono-num font-semibold text-carbon-ink whitespace-nowrap">
                      {a.action}
                    </td>
                    <td className="py-2 px-3 font-mono-num text-carbon-ink-muted whitespace-nowrap">
                      {a.subjectRef.entityType}:{a.subjectRef.entityId.slice(0, 8)}
                    </td>
                    <td className="py-2 px-3 font-mono-num text-carbon-ink-muted">
                      {a.beforeState || a.afterState ? `${a.beforeState ?? '—'} → ${a.afterState ?? '—'}` : '—'}
                    </td>
                    <td className="py-2 px-3 font-mono-num text-carbon-ink-muted whitespace-nowrap">
                      {a.traceId ? a.traceId.slice(0, 8) : 'seed'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
        {!loadingAudit && (audits.length > AUDIT_ROWS || auditsRestricted) && (
          <div className="px-5 py-3 space-y-1 text-xs text-carbon-ink-muted">
            {audits.length > AUDIT_ROWS && (
              <p>
                {audits.length}건 중 최근 {AUDIT_ROWS}건
              </p>
            )}
            {auditsRestricted && <p>{RESTRICTED_ITEMS_TEXT}</p>}
          </div>
        )}
      </section>

      {/* Cancel Project Modal */}
      <Modal
        open={nextOwner !== null}
        title={nextOwner?.userId === project.ownerId ? '취소 권한 넘기기' : '소유자 변경'}
        onClose={() => setNextOwner(null)}
        testId="project-owner-change-modal"
      >
        <div className="space-y-4">
          <p className="text-sm text-carbon-ink">
            {nextOwner?.userId === project.ownerId
              ? `소유자 ${nextOwner.displayName}에게 프로젝트 취소 권한을 넘깁니다.`
              : `소유자를 ${userDisplayName(project.ownerId)}에서 ${nextOwner?.displayName ?? ''}(으)로 바꿉니다.`}
          </p>
          <p className="text-xs text-carbon-ink-muted">
            {canCancelProject || nextOwner?.userId === project.cancelOwnerId
              ? `이제 ${nextOwner?.displayName ?? ''}만 프로젝트를 취소할 수 있습니다.`
              : `프로젝트 취소 권한은 ${userDisplayName(project.cancelOwnerId ?? project.ownerId)}에게 남습니다.`}{' '}
            이전 소유자는 PM으로 남고, 변경은 감사 기록에 남습니다.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="tertiary" onClick={() => setNextOwner(null)}>
              닫기
            </Button>
            <Button
              variant="primary"
              disabled={memberSave.saving}
              data-testid="project-owner-change-submit"
              onClick={() => nextOwner && void handleChangeOwner(nextOwner.userId)}
            >
              {memberSave.saving ? '바꾸는 중...' : nextOwner?.userId === project.ownerId ? '취소 권한 넘기기' : '소유자 변경'}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={cancelOpen}
        title="프로젝트 취소"
        subtitle="취소된 프로젝트는 즉시 읽기 전용으로 전환되며 되돌릴 수 없습니다. 대기 결재가 있으면 취소할 수 없습니다."
        onClose={() => setCancelOpen(false)}
        testId="cancel-project-modal"
      >
        <form onSubmit={handleCancelProject} className="space-y-4">
          <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} onViolationClick={onNavigateViolation} />
          <div>
            <label htmlFor="cancel-reason-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              취소 사유 *
            </label>
            <textarea
              id="cancel-reason-input"
              data-testid="cancel-reason-input"
              required
              rows={3}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="프로젝트 취소 사유를 입력하세요..."
              className="carbon-input"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="tertiary" onClick={() => setCancelOpen(false)}>
              닫기
            </Button>
            <Button type="submit" variant="danger" disabled={cancelSave.saving} data-testid="confirm-cancel-project-btn">
              {cancelSave.saving ? '취소 처리 중...' : '프로젝트 취소 확정'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
