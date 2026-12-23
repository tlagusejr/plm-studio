import { useMemo, useState } from 'react';
import type { Member } from '../../../api/types';

const MAX_APPROVERS = 3;

/** 게이트·산출물 상신이 함께 쓰는 결재자 선택. 배열 순서가 결재 순번이며 자신은 후보에서 뺀다. */
export function useApproverSelection(members: Member[], currentUserId: string | undefined) {
  const [approverIds, setApproverIds] = useState<string[]>([]);

  const eligibleApprovers = useMemo(
    () => members.filter((m) => m.role === 'APPROVER' && m.userId !== currentUserId),
    [members, currentUserId],
  );

  const toggleApprover = (userId: string) => {
    setApproverIds((prev) => {
      if (prev.includes(userId)) return prev.filter((id) => id !== userId);
      if (prev.length >= MAX_APPROVERS) return prev;
      return [...prev, userId];
    });
  };

  return { approverIds, setApproverIds, eligibleApprovers, toggleApprover };
}
