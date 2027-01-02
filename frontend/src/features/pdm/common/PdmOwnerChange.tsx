import React, { useEffect, useState } from 'react';
import { UserCog } from 'lucide-react';
import { PDM_ROLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type { PdmOwnedEntityType, PdmOwner, PdmScope, PdmWriteResponse } from '../../../api/types';
import { Button, ErrorBanner, LoadingState, Modal } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices, useScopedMutation, useScopedQuery } from '../../../hooks';
import { isStaleVersion, toDisplayError } from './pdmHelpers';
import { PdmReadError } from './PdmReadError';
import { useHideDenied } from './useHideDenied';
import { useLateAnswer } from './useLateAnswer';
import { pdmPermissions } from './usePdmScope';

/**
 * 소유자 변경 버튼과 창. MANAGER에게, 그리고 범위 규칙이 MANAGER_ONLY가 아니면 편집 역할인 현재 소유자에게도 보인다.
 * 최종 판정은 서버가 한다. 403에서는 범위를 다시 읽지 않는다. 다시 읽으면 버튼과 함께 거절 이유가 사라진다.
 */
export const PdmOwnerChange: React.FC<{
  scoped: PdmScope;
  entityType: PdmOwnedEntityType;
  entityId: string;
  ownerId: string;
  /** 화면에 보이는 대상을 읽은 scopeVersion. If-Match로 보낸다. */
  version: number;
  disabledReason?: string;
  /** 이미 열린 창 안에서 쓸 때. 창을 겹치지 않고 그 자리에 펼친다. */
  inline?: boolean;
  /** 저장됐거나(true) 버전 충돌로 거절됐다(false). 어느 쪽이든 다시 읽는다. */
  onChanged: (saved: boolean) => Promise<void> | void;
  /** 보낸 변경의 답을 화면이 함께 지켜본다. 대상을 떠나 이 부품이 사라진 뒤에도 저장을 안다. */
  watchAnswer?: <R>(answer: Promise<R>) => Promise<R>;
  /** 대상을 떠난 뒤 저장됐다. 범위 버전이 올랐으므로 지금 화면을 다시 읽는다. watchAnswer를 쓰는 화면은 넘기지 않는다. */
  onLateScopeChange?: () => void;
}> = ({ scoped, entityType, entityId, ownerId, version, disabledReason, inline, onChanged, watchAnswer = (answer) => answer, onLateScopeChange }) => {
  const { currentUser, userDisplayName, sessionEpoch } = useSession();
  const [open, setOpen] = useState(false);
  const [nextOwnerId, setNextOwnerId] = useState('');
  const { selectable, memberLabel, rechooseMessage, recheckAfter } = useMemberChoices();

  useEffect(() => {
    setOpen(false);
    setNextOwnerId('');
  }, [scoped.id, entityType, entityId, sessionEpoch]);

  const membersQuery = useHideDenied(useScopedQuery({
    scopeId: scoped.id,
    targetId: `owner-candidates:${entityType}:${entityId}`,
    enabled: open,
    load: (ctx) => pdmApi.listScopeMembers(scoped.id, ctx),
  }));
  const lateAnswer = useLateAnswer(onLateScopeChange);
  const change = useScopedMutation<string, PdmWriteResponse<PdmOwner>>({
    scopeId: scoped.id,
    targetId: `owner-change:${entityType}:${entityId}`,
    send: (next, baseVersion, ctx) =>
      lateAnswer(watchAnswer(pdmApi.putOwner(scoped.id, entityType, entityId, { ownerId: next }, baseVersion, ctx)), ctx),
    onLateScopeChange,
  });

  if (!pdmPermissions(scoped, currentUser?.id).canChangeOwner(ownerId)) return null;

  const candidates = selectable(
    (membersQuery.data?.items ?? []).filter(
      (m) => m.userId !== ownerId && (m.role === 'MANAGER' || (m.role === 'EDITOR' && entityType !== 'SCOPE')),
    ),
    nextOwnerId,
  );
  const rechooseOwner = rechooseMessage([nextOwnerId]);
  const close = () => {
    setOpen(false);
    setNextOwnerId('');
    change.clearError();
  };
  const submit = async () => {
    const outcome = await change.run(nextOwnerId, version);
    if (outcome.kind === 'applied') {
      close();
      await onChanged(true);
    } else if (outcome.kind === 'failed') {
      recheckAfter(outcome.error);
      if (isStaleVersion(outcome.error)) await onChanged(false);
    }
  };

  const form = (
    <div className="space-y-4">
      <PdmReadError query={membersQuery} failed="멤버 목록을 불러오지 못했습니다." />
      <ErrorBanner error={toDisplayError(change.error)} onDismiss={change.clearError} />
      <ErrorBanner error={rechooseOwner} />
      <p className="text-xs text-carbon-ink-muted">현재 소유자 {userDisplayName(ownerId)}</p>
      {membersQuery.status === 'loading' ? (
        <LoadingState label="멤버를 불러오는 중입니다..." />
      ) : (
        <div>
          <label htmlFor="pdm-owner-change-select" className="block text-xs font-semibold text-carbon-ink mb-1">
            새 소유자
          </label>
          <select
            id="pdm-owner-change-select"
            data-testid="pdm-owner-change-select"
            value={nextOwnerId}
            onChange={(e) => setNextOwnerId(e.target.value)}
            className="carbon-input"
          >
            <option value="">
              {membersQuery.data === null ? '불러오지 못함' : candidates.length === 0 ? '넘길 수 있는 멤버 없음' : '멤버 선택'}
            </option>
            {candidates.map((m) => (
              <option key={m.userId} value={m.userId}>
                {memberLabel(m)} ({PDM_ROLE_LABELS[m.role]})
              </option>
            ))}
          </select>
        </div>
      )}
      <p className="text-xs text-carbon-ink-muted">
        넘기면 새 소유자만 초안을 고칠 수 있습니다. 누가 누구에게 넘겼는지 감사 기록에 남습니다.
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="tertiary" size="md" onClick={close}>
          취소
        </Button>
        <Button
          variant="primary"
          size="md"
          data-testid="pdm-owner-change-submit"
          disabled={!nextOwnerId || membersQuery.data === null || change.pending || rechooseOwner !== null}
          onClick={() => void submit()}
        >
          {change.pending ? '바꾸는 중...' : '소유자 변경'}
        </Button>
      </div>
    </div>
  );

  return (
    <>
      <Button
        variant="tertiary"
        size="sm"
        data-testid="pdm-owner-change-btn"
        disabled={!!disabledReason}
        disabledReason={disabledReason}
        onClick={() => setOpen(true)}
      >
        <UserCog className="w-3.5 h-3.5" aria-hidden="true" />
        소유자 변경
      </Button>
      {inline ? (
        open && (
          <div
            role="group"
            aria-label="소유자 변경"
            className="w-full border border-carbon-hairline bg-carbon-surface-1 p-3"
            data-testid="pdm-owner-change-panel"
          >
            {form}
          </div>
        )
      ) : (
        <Modal open={open} title="소유자 변경" onClose={close} testId="pdm-owner-change-modal">
          {form}
        </Modal>
      )}
    </>
  );
};
