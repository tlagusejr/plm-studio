import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, RefreshCw, Undo2, XCircle, ArrowRight } from 'lucide-react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import {
  APPROVAL_STATUS_LABELS,
  formatUtcDateTime,
  STEP_STATUS_LABELS,
} from '../../../api/labels';
import type { Approval, ApprovalBox, ApprovalStatus, ApprovalStepStatus } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';

function approvalTone(st: ApprovalStatus): BadgeTone {
  switch (st) {
    case 'APPROVED':
      return 'success';
    case 'PENDING':
      return 'warning';
    case 'REJECTED':
      return 'error';
    case 'WITHDRAWN':
      return 'neutral';
  }
}

function stepTone(st: ApprovalStepStatus): BadgeTone {
  switch (st) {
    case 'APPROVED':
      return 'success';
    case 'PENDING':
      return 'warning';
    case 'REJECTED':
      return 'error';
    case 'WAITING':
      return 'info';
    case 'CANCELLED':
      return 'neutral';
  }
}

export const ApprovalsPage: React.FC = () => {
  const { currentUser, sessionEpoch, getRequestContext, setProjectVersion, userDisplayName } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();

  const box: ApprovalBox = searchParams.get('box') === 'sent' ? 'sent' : 'mine';
  const paramId = searchParams.get('id');

  const [items, setItems] = useState<Approval[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(paramId);
  const [detail, setDetail] = useState<Approval | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [comment, setComment] = useState('');
  const [validationMsg, setValidationMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);

  const epochRef = useRef(sessionEpoch);
  epochRef.current = sessionEpoch;

  useEffect(() => {
    setComment('');
    setValidationMsg(null);
    setError(null);
    setDetail(null);
  }, [sessionEpoch, box]);

  const loadList = useCallback(async () => {
    const reqEpoch = epochRef.current;
    setLoadingList(true);
    setError(null);
    try {
      const res = await plmApi.listApprovals(box, getRequestContext());
      if (epochRef.current !== reqEpoch) return;
      setItems(res.items);
      for (const a of res.items) {
        setProjectVersion(a.projectId, a.projectVersion);
      }
      if (res.items.length > 0) {
        setSelectedId((prev) => {
          if (paramId && res.items.some((i) => i.id === paramId)) return paramId;
          if (prev && res.items.some((i) => i.id === prev)) return prev;
          return res.items[0].id;
        });
      } else {
        setSelectedId(null);
        setDetail(null);
      }
    } catch (err) {
      if (isAbortError(err) || epochRef.current !== reqEpoch) return;
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      if (epochRef.current === reqEpoch) setLoadingList(false);
    }
  }, [box, getRequestContext, paramId, setProjectVersion]);

  const loadDetail = useCallback(
    async (id: string) => {
      const reqEpoch = epochRef.current;
      setLoadingDetail(true);
      try {
        const res = await plmApi.getApproval(id, getRequestContext());
        if (epochRef.current !== reqEpoch) return;
        setDetail(res);
        setProjectVersion(res.projectId, res.projectVersion);
      } catch (err) {
        if (isAbortError(err) || epochRef.current !== reqEpoch) return;
        setError(err instanceof ApiError ? err : String(err));
      } finally {
        if (epochRef.current === reqEpoch) setLoadingDetail(false);
      }
    },
    [getRequestContext, setProjectVersion],
  );

  useEffect(() => {
    void loadList();
  }, [loadList, sessionEpoch]);

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId);
    }
  }, [selectedId, loadDetail, sessionEpoch]);

  const activeApproval = detail ?? items.find((i) => i.id === selectedId) ?? null;

  const canDecide = useMemo(() => {
    if (!activeApproval || !currentUser || activeApproval.status !== 'PENDING') return false;
    return activeApproval.steps.some(
      (s) => s.seq === activeApproval.currentSeq && s.status === 'PENDING' && s.approverId === currentUser.id,
    );
  }, [activeApproval, currentUser]);

  const canWithdraw = useMemo(() => {
    if (!activeApproval || !currentUser) return false;
    return activeApproval.status === 'PENDING' && activeApproval.requesterId === currentUser.id;
  }, [activeApproval, currentUser]);

  const handleAction = async (action: 'approve' | 'reject' | 'withdraw') => {
    if (!activeApproval) return;
    setValidationMsg(null);
    setError(null);

    if (action === 'reject' && !comment.trim()) {
      setValidationMsg('반려 사유는 필수입니다. 공백 없이 사유를 입력하세요.');
      return;
    }

    setBusy(true);
    try {
      const ctx = getRequestContext();
      const version = activeApproval.projectVersion;
      const res =
        action === 'approve'
          ? await plmApi.approveApproval(activeApproval.id, { comment: comment.trim() || null }, version, ctx)
          : action === 'reject'
            ? await plmApi.rejectApproval(activeApproval.id, { comment: comment.trim() }, version, ctx)
            : await plmApi.withdrawApproval(activeApproval.id, { comment: comment.trim() || null }, version, ctx);

      setProjectVersion(res.projectId, res.projectVersion);
      setDetail(res.result);
      setComment('');
      await loadList();
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof ApiError ? err : String(err));
    } finally {
      setBusy(false);
    }
  };

  const subjectLink = (a: Approval): string => {
    if (a.subjectRef.entityType === 'GATE') return `/projects/${a.projectId}?tab=gates`;
    if (a.subjectRef.entityType === 'DELIVERABLE') {
      return `/projects/${a.projectId}?tab=deliverables&highlight=${encodeURIComponent(a.subjectRef.entityId)}`;
    }
    return `/projects/${a.projectId}`;
  };

  return (
    <div className="space-y-5" data-testid="approvals-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e0e0e0] pb-4">
        <div>
          <p className="text-xs text-[#525252]">PMS 공통 결재 엔진</p>
          <h1 className="text-xl font-semibold text-[#161616] mt-0.5">결재함</h1>
        </div>
        <Button variant="tertiary" size="sm" onClick={() => void loadList()}>
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          새로고침
        </Button>
      </div>

      {/* Tabs: mine / sent */}
      <div className="border-b border-[#e0e0e0] flex" role="tablist" aria-label="결재함 구분">
        {(
          [
            { key: 'mine', label: '내 결재 (대기)' },
            { key: 'sent', label: '내 상신 (전체)' },
          ] as const
        ).map((t) => {
          const active = box === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`approvals-tab-${t.key}`}
              onClick={() => setSearchParams({ box: t.key })}
              className={`px-5 py-3 text-sm border-b-2 transition-colors ${
                active
                  ? 'border-b-[#0f62fe] text-[#161616] font-semibold bg-white'
                  : 'border-b-transparent text-[#525252] hover:text-[#161616] hover:bg-[#f4f4f4]'
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <ErrorBanner
        error={error}
        onDismiss={() => setError(null)}
        onReload={() => {
          setError(null);
          void loadList();
          if (selectedId) void loadDetail(selectedId);
        }}
      />

      {loadingList ? (
        <LoadingState label="결재 목록을 불러오는 중입니다..." />
      ) : items.length === 0 ? (
        <EmptyState
          title={box === 'mine' ? '현재 처리할 대기 결재가 없습니다.' : '상신한 결재 이력이 없습니다.'}
          description="게이트 또는 산출물 개정을 상신하면 순차 결재가 여기에 표시됩니다."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Approval List */}
          <div className="lg:col-span-5 border border-[#e0e0e0] bg-white divide-y divide-[#e0e0e0]">
            {items.map((a) => {
              const selected = a.id === selectedId;
              return (
                <button
                  key={a.id}
                  type="button"
                  data-testid={`approval-item-${a.id}`}
                  onClick={() => {
                    setValidationMsg(null);
                    setError(null);
                    setSelectedId(a.id);
                  }}
                  className={`w-full text-left p-4 transition-colors space-y-1.5 ${
                    selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-semibold text-sm text-[#161616]">{a.subjectTitle}</span>
                    <StatusBadge tone={approvalTone(a.status)} label={APPROVAL_STATUS_LABELS[a.status]} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#525252]">
                    <span className="font-mono-num">
                      {a.subjectRef.entityType} · {a.currentSeq}/{a.steps.length}단계
                    </span>
                    <span className="font-mono-num">{formatUtcDateTime(a.submittedAt)}</span>
                  </div>
                  <p className="text-xs text-[#525252]">상신자: {userDisplayName(a.requesterId)}</p>
                </button>
              );
            })}
          </div>

          {/* Approval Detail & Decision */}
          <section className="lg:col-span-7 border border-[#e0e0e0] bg-white p-5 space-y-5" data-testid="approval-detail">
            {loadingDetail && !activeApproval ? (
              <LoadingState label="결재 상세 정보를 불러오는 중입니다..." />
            ) : activeApproval ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e0e0e0] pb-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono-num text-xs bg-[#f4f4f4] border border-[#e0e0e0] px-1.5 py-0.5 text-[#161616]">
                        {activeApproval.subjectRef.entityType}
                      </span>
                      <StatusBadge
                        tone={approvalTone(activeApproval.status)}
                        label={APPROVAL_STATUS_LABELS[activeApproval.status]}
                      />
                    </div>
                    <h2 className="text-lg font-semibold text-[#161616] mt-1.5">{activeApproval.subjectTitle}</h2>
                    <p className="text-xs text-[#525252] mt-1">
                      상신자: {userDisplayName(activeApproval.requesterId)} · 상신 시각:{' '}
                      <span className="font-mono-num">{formatUtcDateTime(activeApproval.submittedAt)}</span> · 버전:{' '}
                      <span className="font-mono-num">v{activeApproval.projectVersion}</span>
                    </p>
                  </div>

                  <Link
                    to={subjectLink(activeApproval)}
                    className="text-xs text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                  >
                    대상 화면 이동 <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </Link>
                </div>

                {/* Sequential Steps */}
                <div className="space-y-2.5">
                  <h3 className="text-xs font-semibold text-[#161616]">순차 결재선 ({activeApproval.steps.length}단계)</h3>
                  <ol className="space-y-2" data-testid="approval-steps-list">
                    {[...activeApproval.steps]
                      .sort((a, b) => a.seq - b.seq)
                      .map((step) => (
                        <li
                          key={step.seq}
                          data-testid={`approval-step-${step.seq}`}
                          className={`border p-3 text-xs flex flex-wrap items-start justify-between gap-2 ${
                            step.status === 'PENDING'
                              ? 'border-[#161616] bg-[#fcf4d6]/40'
                              : 'border-[#e0e0e0] bg-[#f4f4f4]'
                          }`}
                        >
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono-num font-semibold text-[#161616]">{step.seq}차 결재</span>
                              <span className="font-medium text-[#161616]">{userDisplayName(step.approverId)}</span>
                            </div>
                            {step.comment && (
                              <p className="text-[#161616] bg-white border border-[#e0e0e0] px-2.5 py-1.5">
                                의견: {step.comment}
                              </p>
                            )}
                          </div>
                          <div className="text-right space-y-1">
                            <StatusBadge tone={stepTone(step.status)} label={STEP_STATUS_LABELS[step.status]} />
                            {step.decidedAt && (
                              <p className="font-mono-num text-[11px] text-[#525252]">
                                {formatUtcDateTime(step.decidedAt)}
                              </p>
                            )}
                          </div>
                        </li>
                      ))}
                  </ol>
                </div>

                {/* Decision / Withdraw Box */}
                {(canDecide || canWithdraw) && (
                  <div className="border-t border-[#e0e0e0] pt-4 space-y-3">
                    <div>
                      <label htmlFor="approval-comment-input" className="block text-xs font-semibold text-[#161616] mb-1">
                        결재 의견 / 사유 (반려 시 필수)
                      </label>
                      <textarea
                        id="approval-comment-input"
                        data-testid="approval-comment-input"
                        rows={3}
                        value={comment}
                        onChange={(e) => {
                          setComment(e.target.value);
                          if (validationMsg) setValidationMsg(null);
                        }}
                        placeholder="승인/회수 의견 또는 반려 사유를 입력하세요..."
                        className={`carbon-input ${validationMsg ? 'carbon-input-error' : ''}`}
                      />
                      {validationMsg && (
                        <p role="alert" data-testid="reject-validation-error" className="text-xs text-[#da1e28] mt-1 font-medium">
                          {validationMsg}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {canWithdraw && (
                        <Button
                          variant="secondary"
                          size="md"
                          disabled={busy}
                          data-testid="withdraw-approval-btn"
                          onClick={() => void handleAction('withdraw')}
                        >
                          <Undo2 className="w-4 h-4" aria-hidden="true" />
                          결재 회수
                        </Button>
                      )}
                      {canDecide && (
                        <>
                          <Button
                            variant="danger"
                            size="md"
                            disabled={busy}
                            data-testid="reject-approval-btn"
                            onClick={() => void handleAction('reject')}
                          >
                            <XCircle className="w-4 h-4" aria-hidden="true" />
                            반려
                          </Button>
                          <Button
                            variant="primary"
                            size="md"
                            disabled={busy}
                            data-testid="approve-approval-btn"
                            onClick={() => void handleAction('approve')}
                          >
                            <Check className="w-4 h-4" aria-hidden="true" />
                            승인
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </section>
        </div>
      )}
    </div>
  );
};
