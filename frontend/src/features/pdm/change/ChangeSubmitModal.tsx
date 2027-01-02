import React, { useEffect, useState } from 'react';
import type { RequestContext } from '../../../api/client';
import { pdmApi } from '../../../api/pdm';
import type { PdmItemsResponse, PdmMember } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices, useScopedMutation, useScopedQuery } from '../../../hooks';
import { MAX_APPROVERS } from '../../pms/common/useApproverSelection';
import { PdmReadError } from '../common/PdmReadError';
import { toDisplayError } from '../common/pdmHelpers';
import { useHideDenied } from '../common/useHideDenied';

export interface ChangeSubmitModalProps {
  /** 제목과 testid에 쓴다. */
  entity: 'ECO' | 'ECR';
  entityId: string;
  scopeId: string;
  open: boolean;
  onClose: () => void;
  /** 상신하고 반려되면 어떻게 되는지 알리는 문구. */
  description: string;
  /** If-Match로 보낼 버전. null이면 상신을 막는다. */
  baseVersion: number | null;
  missingVersionMessage: string;
  /** baseVersion을 다시 읽는 중. 낡은 버전으로 보내지 않게 상신을 막는다. */
  reloading?: boolean;
  /** 충돌 뒤 상세 재조회 실패 오류. 모달 안에서도 실패를 알린다. */
  detailError?: unknown;
  onReloadDetail?: () => Promise<void>;
  /** 결재자마다 사용자 ID와 역할도 보여 준다. */
  showMemberDetail?: boolean;
  listTestId?: string;
  send: (payload: { approverIds: string[] }, version: number, ctx: RequestContext) => Promise<unknown>;
  /** 상신이 거절됐다. 어떤 오류에서 다시 읽을지는 화면이 정한다. */
  onRejected: (error: unknown) => Promise<void>;
  onSubmitted: () => Promise<void>;
  /** useScopedMutation의 onLateScopeChange. */
  onLateScopeChange?: () => void;
}

/** ECO와 ECR의 결재 상신 창. 거절돼도 고른 결재자와 순서는 그대로 둔다. */
export const ChangeSubmitModal: React.FC<ChangeSubmitModalProps> = ({
  entity,
  entityId,
  scopeId,
  open,
  onClose,
  description,
  baseVersion,
  missingVersionMessage,
  reloading = false,
  detailError,
  onReloadDetail,
  showMemberDetail = false,
  listTestId,
  send,
  onRejected,
  onSubmitted,
  onLateScopeChange,
}) => {
  const key = entity.toLowerCase();
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const { selectable, memberLabel, rechooseMessage, recheckAfter } = useMemberChoices();
  const [selected, setSelected] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const membersQuery = useHideDenied(useScopedQuery<PdmItemsResponse<PdmMember>>({
    scopeId,
    targetId: `${key}-approvers`,
    enabled: open,
    load: (ctx) => pdmApi.listScopeMembers(scopeId, ctx),
  }));
  const mutation = useScopedMutation({ scopeId, targetId: `${key}-submit:${entityId}`, send, onLateScopeChange });

  useEffect(() => {
    setSelected([]);
    setFormError(null);
    if (!open) mutation.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionEpoch, entityId]);

  const approvers = selectable(
    (membersQuery.data?.items ?? []).filter((m) => m.role === 'APPROVER'),
    ...selected,
  );
  const rechooseApprovers = rechooseMessage(selected);

  const submit = async () => {
    setFormError(null);
    if (baseVersion === null) {
      setFormError(missingVersionMessage);
      return;
    }
    if (selected.length === 0) {
      setFormError('결재자를 한 명 이상 선택하세요.');
      return;
    }
    const outcome = await mutation.run({ approverIds: selected }, baseVersion);
    if (outcome.kind === 'applied') {
      await onSubmitted();
    } else if (outcome.kind === 'failed') {
      recheckAfter(outcome.error);
      await onRejected(outcome.error);
    }
  };

  return (
    <Modal
      open={open}
      title={`${entity} 결재 상신`}
      subtitle="지정된 APPROVER만 결재할 수 있으며 자기결재는 금지됩니다."
      onClose={onClose}
      testId={`pdm-${key}-submit-modal`}
    >
      <div className="space-y-4">
        <PdmReadError query={membersQuery} failed="결재자 목록을 불러오지 못했습니다." />
        <ErrorBanner error={toDisplayError(detailError)} onReload={() => void onReloadDetail?.()} onRetry={onReloadDetail} />
        <ErrorBanner error={toDisplayError(mutation.error)} />
        <ErrorBanner error={rechooseApprovers} />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid={`pdm-${key}-submit-error`}>
            {formError}
          </p>
        )}
        <p className="text-xs text-carbon-ink-muted">{description}</p>
        <p className="text-xs font-semibold text-carbon-ink">결재자 선택 (클릭 순서가 결재 순번입니다 · 최대 {MAX_APPROVERS}명)</p>
        {membersQuery.status === 'loading' ? (
          <LoadingState label="결재자 목록을 불러오는 중입니다..." />
        ) : membersQuery.data === null ? null : approvers.length === 0 ? (
          <EmptyState title="지정 가능한 결재자가 없습니다." description="MANAGER가 범위 멤버를 APPROVER로 지정해야 합니다." />
        ) : (
          <ul className="border border-carbon-hairline divide-y divide-carbon-hairline" data-testid={listTestId}>
            {approvers.map((member) => {
              const self = member.userId === currentUser?.id;
              const inputId = `pdm-${key}-approver-${member.userId}`;
              return (
                <li key={member.userId} className={showMemberDetail ? 'p-2.5 flex items-center justify-between gap-2' : 'p-2.5'}>
                  <label htmlFor={inputId} className="flex items-center gap-2 text-xs text-carbon-ink min-w-0">
                    <input
                      id={inputId}
                      type="checkbox"
                      data-testid={inputId}
                      checked={selected.includes(member.userId)}
                      disabled={self}
                      onChange={(e) =>
                        setSelected((prev) => {
                          if (!e.target.checked) return prev.filter((id) => id !== member.userId);
                          return prev.length >= MAX_APPROVERS ? prev : [...prev, member.userId];
                        })
                      }
                    />
                    <span className="min-w-0 break-words">
                      {memberLabel(member)}
                      {showMemberDetail && <> ({member.userId})</>}
                      {self ? ' · 자기결재 불가' : ''}
                    </span>
                  </label>
                  {showMemberDetail && (
                    <span className="text-[11px] text-carbon-ink-muted whitespace-nowrap shrink-0">APPROVER</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-[11px] text-carbon-ink-muted">
          {selected.length > 0
            ? `선택된 결재자: ${selected.map((id) => userDisplayName(id)).join(' → ')}`
            : '선택한 순서대로 순차 결재가 진행됩니다.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={
              mutation.pending ||
              reloading ||
              baseVersion === null ||
              rechooseApprovers !== null ||
              // 고른 뒤 결재자 읽기가 거절돼 목록이 보이지 않는다.
              (selected.length > 0 && membersQuery.data === null)
            }
            data-testid={`pdm-${key}-submit-confirm`}
            onClick={() => void submit()}
          >
            {mutation.pending ? '상신 중...' : '결재 상신'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
