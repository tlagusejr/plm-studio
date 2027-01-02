import type {
  BomEditableField,
  BomReadonlyReason,
  BomRevisionState,
} from '../contract/bomView';

export type BomBadgeTone = 'success' | 'warning' | 'error' | 'info' | 'neutral';
export type BomBadgeIcon = 'check' | 'warning' | 'error' | 'info' | 'lock' | 'clock' | 'minus';

export interface BomStateMeta {
  label: string;
  tone: BomBadgeTone;
  icon: BomBadgeIcon;
}

export const BOM_STATE_META: Record<BomRevisionState, BomStateMeta> = {
  IN_WORK: { label: '작성 중', tone: 'info', icon: 'info' },
  IN_REVIEW: { label: '결재 대기', tone: 'warning', icon: 'clock' },
  RELEASED: { label: '발행됨', tone: 'success', icon: 'lock' },
  REJECTED: { label: '반려됨', tone: 'error', icon: 'error' },
  OBSOLETE: { label: '폐기됨', tone: 'neutral', icon: 'minus' },
};

export interface BomReadonlyMeta {
  shortLabel: string;
  message: string;
}

export const READONLY_REASON_META: Record<BomReadonlyReason, BomReadonlyMeta> = {
  ROLE: {
    shortLabel: '권한 제한',
    message: '현재 역할(조회 전용)으로는 BOM을 편집할 수 없습니다.',
  },
  NOT_OWNER: {
    shortLabel: '소유자 전용',
    message: '초안 소유자만 이 BOM을 편집할 수 있습니다.',
  },
  IN_REVIEW: {
    shortLabel: '결재 대기',
    message: '결재 대기 중인 BOM은 동결되어 편집할 수 없습니다.',
  },
  RELEASED: {
    shortLabel: '발행본 불변',
    message: '발행된 BOM은 불변 상태이므로 편집할 수 없습니다.',
  },
  SOURCE_UNAVAILABLE: {
    shortLabel: '원본 확인 필요',
    message: '원본 EBOM과 대응 정보를 확인한 뒤 편집할 수 있습니다.',
  },
  SNAPSHOT_MISMATCH: {
    shortLabel: '재조회 필요',
    message: 'BOM 상세와 구조의 버전이 일치하는지 다시 조회한 뒤 편집할 수 있습니다.',
  },
  DRAFT_MOVED: {
    shortLabel: '이전 초안 정리 필요',
    message: '다른 개정이나 원본에서 작성한 초안을 복사하거나 버린 뒤 편집할 수 있습니다.',
  },
  NOT_LATEST: {
    shortLabel: '과거 개정',
    message: '최신 개정이 아니어서 편집할 수 없습니다.',
  },
};

export const ROW_CHANGE_META: Record<'added' | 'modified', { label: string; tone: BomBadgeTone }> = {
  added: { label: '추가됨', tone: 'info' },
  modified: { label: '수정됨', tone: 'warning' },
};

export const FIELD_LABELS: Record<BomEditableField | 'row', string> = {
  quantity: '수량',
  unit: '단위',
  sortNo: '순번',
  note: '비고',
  row: '행 오류',
};
