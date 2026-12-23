import type { PdmRevisionView } from '../../../api/types';
import type { BomConflict } from '../contract/bomView';
import type { pdmPermissions } from './usePdmScope';

/**
 * 초안의 버전 충돌 상태. 저장이 409로 거절됐으면 최신본을 받았는지와 관계없이 거절을 먼저 알린다.
 *
 * @param remote `useVersionedDraft`가 보관한 서버 최신본
 */
export function draftConflict(saveRejected: boolean, remote: { version: number } | null): BomConflict | null {
  if (saveRejected) return { kind: 'save-rejected', remoteVersion: remote?.version ?? null };
  return remote ? { kind: 'remote-changed', remoteVersion: remote.version } : null;
}

/**
 * 품목·문서 정보가 읽기 전용인 이유. 편집할 수 있으면 null이다.
 *
 * BOM은 반려·폐기 개정의 표시가 다르고(IN_REVIEW) ECO는 상태 체계가 달라 쓰지 않는다.
 */
export function revisionLockedReason(
  permissions: Pick<ReturnType<typeof pdmPermissions>, 'canEdit' | 'isOwner'>,
  item: { ownerId: string; latestRevisionId: string; revision: Pick<PdmRevisionView, 'revisionId' | 'state'> } | null,
): 'ROLE' | 'NOT_OWNER' | 'NOT_LATEST' | 'IN_REVIEW' | 'RELEASED' | null {
  if (!permissions.canEdit) return 'ROLE';
  if (!item) return null;
  if (!permissions.isOwner(item.ownerId)) return 'NOT_OWNER';
  if (item.revision.revisionId !== item.latestRevisionId) return 'NOT_LATEST';
  switch (item.revision.state) {
    case 'IN_WORK':
      return null;
    case 'IN_REVIEW':
    case 'RELEASED':
      return item.revision.state;
    default:
      return 'NOT_LATEST';
  }
}
