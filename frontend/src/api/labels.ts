import type {
  ApprovalStatus,
  ApprovalStepStatus,
  GateStage,
  GateStatus,
  ProjectRole,
  ProjectStatus,
  RevisionStatus,
  TicketKind,
  TicketSeverity,
  TicketStatus,
  ViolationCode,
} from './types';

export const STAGE_LABELS: Record<GateStage, string> = {
  PLAN: '기획 (PLAN)',
  DESIGN: '설계 (DESIGN)',
  VERIFY: '검증 (VERIFY)',
  LAUNCH: '출시 (LAUNCH)',
};

export const STAGE_SHORT: Record<GateStage, string> = {
  PLAN: '기획',
  DESIGN: '설계',
  VERIFY: '검증',
  LAUNCH: '출시',
};

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  ACTIVE: '진행 중',
  COMPLETED: '완료',
  CANCELLED: '취소됨',
};

export const ROLE_LABELS: Record<ProjectRole, string> = {
  PM: 'PM',
  MEMBER: '담당자',
  APPROVER: '결재자',
  VIEWER: '조회자',
};

export const GATE_STATUS_LABELS: Record<GateStatus, string> = {
  LOCKED: '잠금',
  OPEN: '진행 중',
  IN_REVIEW: '결재 대기',
  PASSED: '통과 완료',
};

export const REVISION_STATUS_LABELS: Record<RevisionStatus, string> = {
  DRAFT: '작성 중',
  IN_REVIEW: '결재 대기',
  APPROVED: '승인됨',
  REJECTED: '반려됨',
};

export const APPROVAL_STATUS_LABELS: Record<ApprovalStatus, string> = {
  PENDING: '결재 대기',
  APPROVED: '승인됨',
  REJECTED: '반려됨',
  WITHDRAWN: '회수됨',
};

export const STEP_STATUS_LABELS: Record<ApprovalStepStatus, string> = {
  WAITING: '순번 대기',
  PENDING: '결정 대기',
  APPROVED: '승인',
  REJECTED: '반려',
  CANCELLED: '취소됨',
};

export const TICKET_KIND_LABELS: Record<TicketKind, string> = {
  ISSUE: '이슈',
  RISK: '리스크',
};

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  OPEN: '미해결',
  IN_PROGRESS: '처리 중',
  RESOLVED: '해결됨',
  CLOSED: '종료',
};

export const SEVERITY_LABELS: Record<TicketSeverity, string> = {
  LOW: '낮음',
  MEDIUM: '보통',
  HIGH: '높음',
};

export const ALLOWED_TICKET_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  OPEN: ['IN_PROGRESS', 'RESOLVED'],
  IN_PROGRESS: ['RESOLVED'],
  RESOLVED: ['CLOSED', 'OPEN'],
  CLOSED: [],
};

export const VIOLATION_LABELS: Partial<Record<ViolationCode, string>> = {
  REQUIRED_DELIVERABLE_MISSING: '필수 산출물 미등록',
  DELIVERABLE_NOT_APPROVED: '필수 산출물 미승인',
  DELIVERABLE_APPROVAL_PENDING: '산출물 결재 진행 중',
  BLOCKING_TICKET_OPEN: '미해결 차단 티켓',
  EVIDENCE_CHANGED: '상신 근거 변경됨',
  HOOK_VIOLATION: '추가 검증 위반',
  GATE_NOT_CURRENT: '현재 단계가 아님',
  APPROVER_NOT_ELIGIBLE: '부적격 결재자',
  TASK_OUT_OF_RANGE: '작업 일정 범위 초과',
  GATE_DUE_OUT_OF_RANGE: '게이트 예정일 범위 초과',
  PARENT_CYCLE: '부모 순환 오류',
  DEPENDENCY_CYCLE: 'FS 의존선 순환',
  DEPENDENCY_DATE_CONFLICT: 'FS 날짜 충돌',
  PREDECESSOR_INCOMPLETE: '선행 작업 미완료',
  COMMENT_REQUIRED: '반려 사유 필수',
};

export function formatPercent(value: number): string {
  return `${Number(value ?? 0).toFixed(2)}%`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUtcDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
