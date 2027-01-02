import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle, ShieldAlert, Send, RefreshCw, BookmarkCheck } from 'lucide-react';
import { isAbortError, plmApi, toApiError, type ApiError } from '../../../api/client';
import {
  formatUtcDateTime,
  GATE_STATUS_LABELS,
  STAGE_LABELS,
  VIOLATION_LABELS,
} from '../../../api/labels';
import type { Gate, GateCheck, Member, Project, Violation } from '../../../api/types';
import { isNavigableViolation } from '../../../api/violations';
import { Button, ErrorBanner, Modal, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { toBannerError } from '../common/bannerError';
import { MAX_APPROVERS, useApproverSelection } from '../common/useApproverSelection';
import { useProjectSave } from '../common/useProjectSave';
import { GateBaselinePanel } from './GateBaselinePanel';
import { GatePdmTargets } from './GatePdmTargets';

export interface GateDateDraft {
  gateId: string;
  baseVersion: number;
  dueDate: string;
  pending?: symbol;
  conflict?: ApiError;
}

interface GatesTabProps {
  canEditDate: boolean;
  onDateSettled: (pending: symbol, failure?: ApiError) => void;
  dateDraft: GateDateDraft | null;
  onDateDraftChange: (draft: GateDateDraft | null) => void;
  project: Project;
  gates: Gate[];
  gatesVersion: number;
  members: Member[];
  isPm: boolean;
  isReadOnly: boolean;
  onRemoteVersionDetected: (version: number) => void;
  onReloadAll: () => Promise<void>;
  onNavigateViolation: (v: Violation) => void;
}

function gateTone(status: Gate['status']): BadgeTone {
  switch (status) {
    case 'PASSED':
      return 'success';
    case 'IN_REVIEW':
      return 'warning';
    case 'OPEN':
      return 'info';
    case 'LOCKED':
      return 'neutral';
  }
}

export const GatesTab: React.FC<GatesTabProps> = ({
  canEditDate,
  onDateSettled,
  dateDraft,
  onDateDraftChange,
  project,
  gates,
  gatesVersion,
  members,
  isPm,
  isReadOnly,
  onRemoteVersionDetected,
  onReloadAll,
  onNavigateViolation,
}) => {
  const { currentUser, sessionEpoch, getRequestContext } = useSession();

  const [checkResults, setCheckResults] = useState<Record<string, GateCheck>>({});
  const [checkingGateId, setCheckingGateId] = useState<string | null>(null);
  const [submitGate, setSubmitGate] = useState<Gate | null>(null);
  const [submitBaseVersion, setSubmitBaseVersion] = useState<number>(gatesVersion);
  // 폼을 연 순간의 게이트와 버전. 목록을 다시 읽어도 열린 창은 바뀌지 않는다.
  const [dueDateForm, setDueDateForm] = useState<{ gate: Gate; baseVersion: number } | null>(null);
  const [dueDate, setDueDate] = useState('');
  const {
    approverIds: selectedApprovers,
    setApproverIds: setSelectedApprovers,
    eligibleApprovers,
    toggleApprover,
    approverLabel,
    rechooseApprovers,
    recheckAfter,
  } = useApproverSelection(members, currentUser?.id);
  const [error, setError] = useState<ApiError | string | null>(null);
  const form = useProjectSave({ setError, reload: onReloadAll });
  const pendingCheck = useRef<{ showError: boolean } | null>(null);

  // 직접 열거나 자동 복구한 창의 오류는 해당 폼만 바꾼다. 점검 결과는 보드에 그대로 반영한다.
  const silencePendingCheckError = () => {
    if (pendingCheck.current) pendingCheck.current.showError = false;
  };

  const startForm = () => {
    silencePendingCheckError();
    onDateDraftChange(null);
    form.startForm();
  };

  const dueDateRestriction = (gate?: Gate) => {
    if (!canEditDate) return '프로젝트 PM만 예정일을 변경할 수 있습니다.';
    if (isReadOnly) return '완료되거나 취소된 프로젝트의 예정일은 변경할 수 없습니다.';
    if (!gate) return '대상 게이트를 찾을 수 없습니다.';
    if (gate.status === 'PASSED') return '통과한 게이트의 예정일은 변경할 수 없습니다.';
    return null;
  };

  useEffect(() => {
    setSubmitGate(null);
    setDueDateForm(null);
    setSelectedApprovers([]);
    setCheckResults({});
    setError(null);
  }, [sessionEpoch, project.id]);

  // 상세 복구와 PATCH 응답 중 어느 쪽이 먼저 끝나도, 거절이 확정된 뒤에만 다시 연다.
  useEffect(() => {
    if (!dateDraft) return;
    const gate = gates.find((item) => item.id === dateDraft.gateId);
    if (!gate || dueDateRestriction(gate)) {
      onDateDraftChange(null);
    } else if (!dueDateForm && !dateDraft.pending) {
      silencePendingCheckError();
      setDueDateForm({ gate, baseVersion: dateDraft.baseVersion });
      setDueDate(dateDraft.dueDate);
      setError(dateDraft.conflict ?? null);
    }
  }, [dateDraft, dueDateForm, gates, canEditDate, isReadOnly]);

  // 게이트 목록이 새로 읽히면(PDM 새 발행본 등으로 프로젝트 버전이 같더라도) 예전 점검 결과를 비운다.
  useLayoutEffect(() => {
    setCheckResults({});
    setCheckingGateId(null);
    return () => {
      pendingCheck.current = null;
    };
  }, [gates, sessionEpoch, project.id]);

  const handleCheckGate = async (gate: Gate) => {
    const request = { showError: true };
    pendingCheck.current = request;
    setError(null);
    setCheckingGateId(gate.id);
    try {
      const res = await plmApi.checkGate(project.id, gate.id, getRequestContext());
      if (pendingCheck.current !== request) return;
      // Auxiliary check GET never silently overwrites editable project/gates version
      if (res.projectVersion > gatesVersion) {
        onRemoteVersionDetected(res.projectVersion);
      }
      setCheckResults((prev) => ({ ...prev, [gate.id]: res }));
    } catch (err) {
      if (pendingCheck.current !== request || !request.showError || isAbortError(err)) return;
      setError(toBannerError(err));
    } finally {
      if (pendingCheck.current === request) {
        pendingCheck.current = null;
        setCheckingGateId(null);
      }
    }
  };

  const handleSubmitGate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!submitGate) return;
    if (selectedApprovers.length === 0) {
      setError('최소 1명의 결재자를 선택하세요.');
      return;
    }
    void form.save(
      (ctx) => plmApi.submitGate(project.id, submitGate.id, { approverIds: selectedApprovers }, submitBaseVersion, ctx),
      {
        onSaved: (_, isSameForm) => {
          if (!isSameForm) return;
          setSubmitGate(null);
          setSelectedApprovers([]);
        },
        onFailed: recheckAfter,
      },
    );
  };

  const restriction = dueDateRestriction(gates.find((gate) => gate.id === dueDateForm?.gate.id));
  const dateDisabled = form.saving || restriction !== null;

  const closeDueDateForm = () => {
    onDateDraftChange(null);
    setDueDateForm(null);
  };

  const handleSaveDueDate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!dueDateForm || dateDisabled) return;
    const pending = Symbol();
    onDateDraftChange({ gateId: dueDateForm.gate.id, baseVersion: dueDateForm.baseVersion, dueDate, pending });
    void form.save(
      // 새 폼을 열면 공용 훅이 이전 폼의 실패를 무시한다. 권한 거절은 같은 방문 전체에 적용한다.
      (ctx) => plmApi.updateGate(project.id, dueDateForm.gate.id, { dueDate }, dueDateForm.baseVersion, ctx)
        .catch((err) => {
          onDateSettled(pending, toApiError(err));
          throw err;
        }),
      {
        onSaved: (_, isSameForm) => {
          onDateSettled(pending);
          if (isSameForm) setDueDateForm(null);
        },
      },
    );
  };

  const sortedGates = useMemo(() => [...gates].sort((a, b) => a.seq - b.seq), [gates]);

  return (
    <div className="space-y-5" data-testid="gates-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-carbon-ink">단계별 게이트 보드 (PLAN → DESIGN → VERIFY → LAUNCH)</h2>
          <p className="text-xs text-carbon-ink-muted mt-0.5">
            필수 산출물 승인 및 차단 티켓 해소가 완료되어야 게이트 상신 및 통과가 가능합니다. 위반 항목을 클릭하면 해당 화면으로 이동합니다.
          </p>
        </div>
      </div>

      <ErrorBanner
        error={error}
        onDismiss={() => setError(null)}
        onReload={() => {
          setError(null);
          void onReloadAll();
        }}
        onViolationClick={onNavigateViolation}
      />

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {sortedGates.map((gate) => {
          const check = checkResults[gate.id];
          // 확인한 뒤 PDM 대상 등을 바꿔 게이트를 새로 읽었으면 예전 확인 결과를 쓰지 않는다.
          const violations = check && check.projectVersion >= gatesVersion ? check.violations : gate.violations;
          const isCurrent = gate.status === 'OPEN' || gate.status === 'IN_REVIEW';

          return (
            <article
              key={gate.id}
              data-testid={`gate-card-${gate.stage}`}
              className={`border flex flex-col justify-between bg-carbon-canvas ${
                gate.status === 'OPEN'
                  ? 'border-carbon-accent border-t-4'
                  : gate.status === 'PASSED'
                    ? 'border-carbon-success border-t-4'
                    : gate.status === 'IN_REVIEW'
                      ? 'border-carbon-hairline-strong border-t-4 border-t-carbon-warning'
                      : 'border-carbon-hairline'
              }`}
            >
              <div className="p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-mono-num text-carbon-ink-muted">GATE {gate.seq}</p>
                    <h3 className="text-base font-semibold text-carbon-ink">{STAGE_LABELS[gate.stage]}</h3>
                  </div>
                  <StatusBadge
                    tone={gateTone(gate.status)}
                    iconType={gate.status === 'LOCKED' ? 'lock' : gate.status === 'IN_REVIEW' ? 'clock' : undefined}
                    label={GATE_STATUS_LABELS[gate.status]}
                  />
                </div>

                <div className="text-xs space-y-1 border-t border-carbon-hairline pt-2.5 text-carbon-ink-muted">
                  <div className="flex items-center justify-between gap-2">
                    <span>예정일</span>
                    <span className="flex items-center gap-2">
                      <span className="font-mono-num text-carbon-ink">{gate.dueDate}</span>
                      {!dueDateRestriction(gate) && (
                        <button
                          type="button"
                          data-testid={`edit-gate-due-btn-${gate.stage}`}
                          aria-label={`${STAGE_LABELS[gate.stage]} 게이트 예정일 변경`}
                          onClick={() => {
                            startForm();
                            setDueDate(gate.dueDate);
                            setDueDateForm({ gate, baseVersion: gatesVersion });
                          }}
                          className="px-1.5 py-0.5 text-carbon-accent hover:underline"
                        >
                          변경
                        </button>
                      )}
                    </span>
                  </div>
                  {gate.passedAt && (
                    <div className="flex justify-between">
                      <span>통과 시각</span>
                      <span className="font-mono-num text-carbon-success">{formatUtcDateTime(gate.passedAt)}</span>
                    </div>
                  )}
                </div>

                {/* Passed Baseline Badge */}
                {gate.status === 'PASSED' && gate.baselineId && (
                  <div
                    data-testid={`gate-baseline-${gate.stage}`}
                    className="border border-carbon-success bg-carbon-surface-1 p-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center gap-1.5 text-carbon-success font-semibold">
                      <BookmarkCheck className="w-3.5 h-3.5" aria-hidden="true" />
                      불변 베이스라인 스냅샷 확정
                    </div>
                    <p className="font-mono-num text-carbon-ink break-all">
                      baselineId: {gate.baselineId}
                    </p>
                    <GateBaselinePanel
                      projectId={project.id}
                      gateId={gate.id}
                      gateLabel={STAGE_LABELS[gate.stage]}
                      knownVersion={gatesVersion}
                      onRemoteVersionDetected={onRemoteVersionDetected}
                    />
                  </div>
                )}

                {/* Active Approval Request */}
                {gate.activeRequestId && (
                  <div className="bg-carbon-surface-1 border border-carbon-hairline p-2.5 text-xs flex items-center justify-between gap-2">
                    <span className="text-carbon-ink font-medium">결재 진행 중</span>
                    <Link
                      to={`/approvals?box=sent&id=${encodeURIComponent(gate.activeRequestId)}`}
                      className="text-carbon-accent hover:underline inline-flex items-center gap-1"
                    >
                      결재 보기 <ArrowRight className="w-3 h-3" />
                    </Link>
                  </div>
                )}

                {isCurrent && (
                  <GatePdmTargets
                    projectId={project.id}
                    gate={gate}
                    gatesVersion={gatesVersion}
                    violations={violations}
                    canEdit={gate.status === 'OPEN' && isPm && !isReadOnly}
                    onRemoteVersionDetected={onRemoteVersionDetected}
                    onReloadAll={onReloadAll}
                  />
                )}

                {/* Violations / Readiness */}
                {isCurrent && (
                  <div className="border-t border-carbon-hairline pt-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-carbon-ink">통과 조건 점검</span>
                      {violations.length === 0 ? (
                        <span className="text-xs text-carbon-success font-semibold inline-flex items-center gap-1">
                          <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                          통과 가능
                        </span>
                      ) : (
                        <span className="text-xs text-carbon-error font-semibold inline-flex items-center gap-1">
                          <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                          미충족 {violations.length}건
                        </span>
                      )}
                    </div>

                    {violations.length > 0 && (
                      <ul className="space-y-1.5" data-testid={`gate-violations-${gate.stage}`}>
                        {violations.map((v, idx) => (
                          <li key={`${v.code}-${v.entityId ?? idx}`} className="border border-carbon-error bg-carbon-canvas p-2 text-xs">
                            <p className="font-mono-num text-[11px] font-semibold text-carbon-error">
                              {VIOLATION_LABELS[v.code] ?? v.code}
                            </p>
                            <p className="text-carbon-ink mt-0.5">{v.message}</p>
                            {isNavigableViolation(v) && (
                              <button
                                type="button"
                                data-testid={`violation-deeplink-${v.code}${v.entityId ? `-${v.entityId}` : ''}`}
                                onClick={() => onNavigateViolation(v)}
                                className="mt-1.5 text-carbon-accent hover:underline inline-flex items-center gap-1 font-medium"
                              >
                                해당 항목으로 이동 <ArrowRight className="w-3 h-3" aria-hidden="true" />
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {/* Card Actions */}
              {isCurrent && (
                <div className="border-t border-carbon-hairline p-3 bg-carbon-surface-1 flex flex-wrap gap-2">
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid={`check-gate-btn-${gate.stage}`}
                    disabled={checkingGateId === gate.id}
                    onClick={() => void handleCheckGate(gate)}
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    조건 재확인
                  </Button>
                  {gate.status === 'OPEN' && isPm && !isReadOnly && (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid={`open-submit-gate-btn-${gate.stage}`}
                      onClick={() => {
                        startForm();
                        setSelectedApprovers([]);
                        setSubmitBaseVersion(gatesVersion);
                        setSubmitGate(gate);
                      }}
                    >
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                      게이트 상신
                    </Button>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>

      <Modal
        open={dueDateForm !== null}
        title={dueDateForm ? `${STAGE_LABELS[dueDateForm.gate.stage]} 게이트 예정일 변경` : '게이트 예정일 변경'}
        subtitle="이 게이트의 예정일만 바뀝니다. 프로젝트 기간을 줄이려면 새 기간을 벗어나는 게이트의 예정일을 먼저 옮기세요."
        onClose={closeDueDateForm}
        testId="gate-due-date-modal"
      >
        <form onSubmit={handleSaveDueDate} className="space-y-4">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
          {restriction && <p role="alert" className="text-sm text-carbon-error">{restriction}</p>}
          {form.saving && <p role="status" className="text-xs">예정일을 저장 중입니다.</p>}
          <div>
            <label htmlFor="gate-due-date-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              예정일 *
            </label>
            <input
              id="gate-due-date-input"
              data-testid="gate-due-date-input"
              type="date"
              disabled={dateDisabled}
              required
              min={project.startDate}
              max={project.endDate}
              value={dueDate}
              onChange={(e) => {
                if (!dueDateForm || dateDisabled) return;
                setDueDate(e.target.value);
                onDateDraftChange({
                  gateId: dueDateForm.gate.id,
                  baseVersion: dueDateForm.baseVersion,
                  dueDate: e.target.value,
                  conflict: dateDraft?.conflict,
                });
              }}
              aria-describedby="gate-due-date-range"
              className="carbon-input font-mono-num"
            />
            <p id="gate-due-date-range" className="mt-1 text-xs text-carbon-ink-muted">
              프로젝트 기간 {project.startDate} ~ {project.endDate} 안에서 고르세요.
            </p>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={closeDueDateForm}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={dateDisabled} data-testid="save-gate-due-btn">
              {form.saving ? '저장 중...' : '예정일 저장'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Submit Gate Modal */}
      <Modal
        open={Boolean(submitGate)}
        title={submitGate ? `${STAGE_LABELS[submitGate.stage]} 게이트 상신` : '게이트 상신'}
        subtitle={`활성 APPROVER 멤버 중 1~${MAX_APPROVERS}명의 결재 순서를 지정하세요. 자기결재와 중복 선택은 금지됩니다.`}
        onClose={() => setSubmitGate(null)}
        testId="submit-gate-modal"
      >
        <form onSubmit={handleSubmitGate} className="space-y-4">
          <ErrorBanner error={error} onDismiss={() => setError(null)} onViolationClick={onNavigateViolation} />
          <ErrorBanner error={rechooseApprovers} />

          {eligibleApprovers.length === 0 ? (
            <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 text-xs text-carbon-ink-muted">
              선택 가능한 활성 APPROVER 멤버가 없습니다. 프로젝트 개요 탭에서 결재자(APPROVER)를 먼저 추가하세요.
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-carbon-ink">결재자 선택 (클릭 순서가 결재 순번입니다 · 최대 {MAX_APPROVERS}명)</p>
              <div className="border border-carbon-hairline divide-y divide-carbon-hairline">
                {eligibleApprovers.map((m) => {
                  const idx = selectedApprovers.indexOf(m.userId);
                  const checked = idx >= 0;
                  return (
                    <label
                      key={m.userId}
                      className={`flex items-center justify-between px-3 py-2.5 cursor-pointer text-sm ${
                        checked ? 'bg-carbon-selected' : 'bg-carbon-canvas hover:bg-carbon-hover'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleApprover(m.userId)}
                          data-testid={`gate-approver-checkbox-${m.userId}`}
                        />
                        <span className="font-medium text-carbon-ink">{approverLabel(m)}</span>
                      </span>
                      {checked ? (
                        <StatusBadge tone="info" label={`${idx + 1}차 결재`} />
                      ) : (
                        <span className="text-xs text-carbon-ink-muted">APPROVER</span>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setSubmitGate(null)}>
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={form.saving || selectedApprovers.length === 0 || rechooseApprovers !== null}
              data-testid="confirm-submit-gate-btn"
            >
              {form.saving ? '상신 중...' : '결재 상신'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
