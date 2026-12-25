import { useMemo } from 'react';
import { ApiError } from '../api/client';
import { useSession } from '../context/SessionContext';

interface Person {
  userId: string;
  displayName: string;
}

export interface MemberChoices {
  /** 고를 수 있는 멤버. 비활성 사용자는 빼되 keepIds(이미 지정됐거나 고른 사람)는 값이 조용히 바뀌지 않게 남긴다. */
  selectable: <M extends Person>(members: M[], ...keepIds: Array<string | null | undefined>) => M[];
  /** 선택지에 쓰는 이름. 남겨 둔 비활성 사용자에는 "(비활성)"을 붙인다. */
  memberLabel: (member: Person) => string;
  /** 새로 고른 사람 가운데 비활성이 있으면 다시 고르라는 안내. 이미 지정된 assignedId는 그대로 둘 수 있다. */
  rechooseMessage: (chosenIds: string[], assignedId?: string | null) => string | null;
  /** 이미 지정된 비활성 사용자를 그대로 두는 저장인지. 서버는 비활성 사용자를 지정하는 요청을 거절하므로 그 필드는 보내지 않는다. */
  keepsInactive: (chosenId: string, assignedId: string | null | undefined) => boolean;
  /** 고른 사람을 서버가 거절했으면 비활성 목록을 다시 읽는다. 이 화면을 연 뒤 비활성화됐을 수 있다. */
  recheckAfter: (error: unknown) => void;
}

/** 결재자, 소유자, 담당자 선택이 함께 쓰는 비활성 사용자 판단. 멤버 목록에는 비활성 멤버도 들어 있다. */
export function useMemberChoices(): MemberChoices {
  const { isInactiveUser, userDisplayName, refreshDemoUsers } = useSession();
  return useMemo(
    () => ({
      selectable: (members, ...keepIds) => members.filter((m) => !isInactiveUser(m.userId) || keepIds.includes(m.userId)),
      memberLabel: (member) => (isInactiveUser(member.userId) ? `${member.displayName} (비활성)` : member.displayName),
      rechooseMessage: (chosenIds, assignedId) => {
        const inactive = chosenIds.filter((id) => id !== assignedId && isInactiveUser(id));
        return inactive.length === 0
          ? null
          : `${inactive.map((id) => userDisplayName(id)).join(', ')}은(는) 비활성 사용자라 지정할 수 없습니다. 다른 사람을 다시 고르세요.`;
      },
      keepsInactive: (chosenId, assignedId) => chosenId === assignedId && isInactiveUser(chosenId),
      recheckAfter: (error) => {
        const rejected =
          error instanceof ApiError &&
          error.violations.some((v) => v.code === 'APPROVER_NOT_ELIGIBLE' || v.code === 'REFERENCE_NOT_FOUND');
        if (rejected) void refreshDemoUsers();
      },
    }),
    [isInactiveUser, userDisplayName, refreshDemoUsers],
  );
}
