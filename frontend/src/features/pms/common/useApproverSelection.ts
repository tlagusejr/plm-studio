import { useMemo, useState } from 'react';
import type { Member } from '../../../api/types';
import { useMemberChoices } from '../../../hooks';

/** 한 결재 요청의 결재자 수 한도. 서버의 결재 엔진과 같다. */
export const MAX_APPROVERS = 3;

/** 게이트·산출물 상신이 함께 쓰는 결재자 선택. 배열 순서가 결재 순번이며 자신과 비활성 사용자는 후보에서 뺀다. */
export function useApproverSelection(members: Member[], currentUserId: string | undefined) {
  const [approverIds, setApproverIds] = useState<string[]>([]);

  const { selectable, memberLabel, rechooseMessage, recheckAfter } = useMemberChoices();

  const eligibleApprovers = useMemo(
    () => selectable(members.filter((m) => m.role === 'APPROVER' && m.userId !== currentUserId), ...approverIds),
    [members, currentUserId, selectable, approverIds],
  );

  const toggleApprover = (userId: string) => {
    setApproverIds((prev) => {
      if (prev.includes(userId)) return prev.filter((id) => id !== userId);
      if (prev.length >= MAX_APPROVERS) return prev;
      return [...prev, userId];
    });
  };

  return {
    approverIds,
    setApproverIds,
    eligibleApprovers,
    toggleApprover,
    approverLabel: memberLabel,
    /** 고른 뒤 비활성이 된 결재자가 있을 때의 안내. 있는 동안에는 상신하지 않는다. */
    rechooseApprovers: rechooseMessage(approverIds),
    recheckAfter,
  };
}
