export type ErrorCode =
  | 'INVALID_INPUT'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'STALE_VERSION'
  | 'LOCK_CONFLICT'
  | 'DUPLICATE'
  | 'INVALID_TRANSITION'
  | 'APPROVAL_PENDING'
  | 'REFERENCE_IN_USE'
  | 'PERIOD_CONFLICT'
  | 'WBS_CYCLE'
  | 'FS_CONFLICT'
  | 'GATE_BLOCKED'
  | 'INTERNAL_ERROR';

export type ViolationCode =
  | 'REQUIRED'
  | 'INVALID_FORMAT'
  | 'OUT_OF_RANGE'
  | 'INVALID_DATE_RANGE'
  | 'DUPLICATE_VALUE'
  | 'IF_MATCH_REQUIRED'
  | 'IF_MATCH_INVALID'
  | 'APPROVER_NOT_ELIGIBLE'
  | 'SELF_APPROVAL'
  | 'DUPLICATE_APPROVER'
  | 'COMMENT_REQUIRED'
  | 'MODULE_UNAVAILABLE'
  | 'REFERENCE_NOT_FOUND'
  | 'PIN_REVISION_REQUIRED'
  | 'PIN_REVISION_NOT_ALLOWED'
  | 'PIN_REVISION_MISMATCH'
  | 'REQUIRED_DELIVERABLE_MISSING'
  | 'DELIVERABLE_NOT_APPROVED'
  | 'DELIVERABLE_APPROVAL_PENDING'
  | 'BLOCKING_TICKET_OPEN'
  | 'EVIDENCE_CHANGED'
  | 'HOOK_VIOLATION'
  | 'GATE_NOT_CURRENT'
  | 'TASK_OUT_OF_RANGE'
  | 'GATE_DUE_OUT_OF_RANGE'
  | 'PARENT_CYCLE'
  | 'DEPENDENCY_CYCLE'
  | 'DEPENDENCY_DATE_CONFLICT'
  | 'PREDECESSOR_INCOMPLETE'
  | 'NOT_A_LEAF'
  | 'DERIVED_FIELD_READ_ONLY'
  | 'TASK_HAS_CHILDREN'
  | 'TASK_HAS_DEPENDENCIES'
  | 'OWNER_ROLE_FIXED'
  | 'MEMBER_PENDING_APPROVER'
  | 'MEMBER_HAS_TASKS'
  | 'MEMBER_HAS_DELIVERABLES'
  | 'MEMBER_HAS_TICKETS';

export interface Violation {
  code: ViolationCode;
  field?: string;
  entityId?: string;
  message: string;
}

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  traceId: string;
  violations: Violation[];
}

export type SystemRole = 'ADMIN' | 'USER';
export type ProjectRole = 'PM' | 'MEMBER' | 'APPROVER' | 'VIEWER';
export type ProjectStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
export type GateStage = 'PLAN' | 'DESIGN' | 'VERIFY' | 'LAUNCH';
export type GateStatus = 'LOCKED' | 'OPEN' | 'IN_REVIEW' | 'PASSED';
export type RevisionStatus = 'DRAFT' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED';
export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
export type ApprovalStepStatus = 'WAITING' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
export type TicketKind = 'ISSUE' | 'RISK';
export type TicketStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';
export type TicketSeverity = 'LOW' | 'MEDIUM' | 'HIGH';
export type PinPolicy = 'LATEST' | 'PINNED';
export type ApprovalBox = 'mine' | 'sent';

export interface ArtifactRef {
  module: string;
  entityType: string;
  entityId: string;
  revisionId: string | null;
}

export interface User {
  id: string;
  login: string;
  displayName: string;
  systemRole: SystemRole;
}

export interface UserList {
  items: User[];
}

export interface Project {
  id: string;
  code: string;
  name: string;
  ownerId: string;
  status: ProjectStatus;
  currentStage: GateStage | null;
  progress: number;
  startDate: string;
  endDate: string;
  myRole: ProjectRole | null;
  projectVersion: number;
}

export interface ProjectList {
  items: Project[];
}

export interface ProjectMemberInput {
  userId: string;
  role: ProjectRole;
}

export interface ProjectCreate {
  code: string;
  name: string;
  startDate: string;
  endDate: string;
  members?: ProjectMemberInput[];
}

export interface ProjectPatch {
  name?: string;
  startDate?: string;
  endDate?: string;
}

export interface ProjectCancel {
  reason: string;
}

export interface DashboardProject extends Project {
  overdueTaskCount: number;
  blockingCount: number;
}

export interface Dashboard {
  activeCount: number;
  overdueTaskCount: number;
  blockingCount: number;
  pendingMyCount: number;
  projects: DashboardProject[];
}

export interface Member {
  userId: string;
  displayName: string;
  role: ProjectRole;
}

export interface MemberList {
  projectVersion: number;
  items: Member[];
}

export interface MemberPut {
  role: ProjectRole;
}

export interface Gate {
  id: string;
  seq: number;
  stage: GateStage;
  status: GateStatus;
  dueDate: string;
  activeRequestId: string | null;
  passedAt: string | null;
  baselineId: string | null;
  violations: Violation[];
}

export interface GateList {
  projectVersion: number;
  items: Gate[];
}

export interface GateCheck {
  projectVersion: number;
  eligible: boolean;
  violations: Violation[];
}

export interface SubmitRequest {
  approverIds: string[];
}

export interface Task {
  id: string;
  parentId: string | null;
  title: string;
  sortNo: number;
  assigneeId: string | null;
  startDate: string;
  endDate: string;
  weight: number;
  progress: number;
  isLeaf: boolean;
}

export interface Dependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: 'FS';
}

export interface Wbs {
  projectVersion: number;
  tasks: Task[];
  dependencies: Dependency[];
  progress: number;
}

export interface TaskCreate {
  title: string;
  parentId?: string | null;
  sortNo: number;
  assigneeId?: string | null;
  startDate: string;
  endDate: string;
  weight?: number;
  progress?: number;
}

export interface TaskPatch {
  title?: string;
  parentId?: string | null;
  sortNo?: number;
  assigneeId?: string | null;
  startDate?: string;
  endDate?: string;
  weight?: number;
  progress?: number;
}

export interface DependencyCreate {
  predecessorId: string;
  successorId: string;
}

export interface Revision {
  id: string;
  revNo: number;
  status: RevisionStatus;
  note: string | null;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string | null;
  storageKey: string | null;
  createdBy: string;
  createdAt: string;
}

export interface RevisionList {
  projectVersion: number;
  items: Revision[];
}

export interface RevisionCreate {
  note?: string | null;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  mimeType?: string | null;
  storageKey?: string | null;
}

export interface Deliverable {
  id: string;
  gateId: string;
  title: string;
  ownerId: string;
  required: boolean;
  currentRevision: Revision | null;
  activeRequestId: string | null;
}

export interface DeliverableList {
  projectVersion: number;
  items: Deliverable[];
}

export interface DeliverableCreate {
  gateId: string;
  title: string;
  ownerId: string;
  required: boolean;
}

export interface DeliverablePatch {
  title?: string;
  ownerId?: string;
  required?: boolean;
}

export interface ApprovalStep {
  seq: number;
  approverId: string;
  status: ApprovalStepStatus;
  comment: string | null;
  decidedAt: string | null;
}

export interface Approval {
  id: string;
  projectId: string;
  projectVersion: number;
  subjectRef: ArtifactRef;
  subjectTitle: string;
  requesterId: string;
  status: ApprovalStatus;
  currentSeq: number;
  submittedAt: string;
  steps: ApprovalStep[];
}

export interface ApprovalList {
  items: Approval[];
}

export interface CommentRequest {
  comment?: string | null;
}

export interface RejectRequest {
  comment: string;
}

export interface Ticket {
  id: string;
  kind: TicketKind;
  gateId: string | null;
  title: string;
  description: string | null;
  ownerId: string;
  severity: TicketSeverity;
  blocking: boolean;
  dueDate: string | null;
  probability: number | null;
  impact: number | null;
  score: number | null;
  status: TicketStatus;
}

export interface TicketList {
  projectVersion: number;
  items: Ticket[];
}

export interface TicketCreate {
  kind: TicketKind;
  title: string;
  description?: string | null;
  ownerId: string;
  gateId?: string | null;
  severity: TicketSeverity;
  blocking: boolean;
  dueDate?: string | null;
  probability?: number | null;
  impact?: number | null;
}

export interface TicketPatch {
  title?: string;
  description?: string | null;
  ownerId?: string;
  gateId?: string | null;
  severity?: TicketSeverity;
  blocking?: boolean;
  dueDate?: string | null;
  probability?: number | null;
  impact?: number | null;
  status?: TicketStatus;
}

export interface TicketFilter {
  kind?: TicketKind;
  status?: TicketStatus;
  gateId?: string;
  blocking?: boolean;
}

export interface Audit {
  id: string;
  actorId: string;
  action: string;
  subjectRef: ArtifactRef;
  beforeState: string | null;
  afterState: string | null;
  occurredAt: string;
  traceId: string | null;
}

export interface AuditList {
  projectVersion: number;
  items: Audit[];
}

export interface ModuleLink {
  id: string;
  source: ArtifactRef;
  target: ArtifactRef;
  relation: string;
  pinPolicy: PinPolicy;
}

export interface LinkList {
  projectVersion: number;
  items: ModuleLink[];
}

export interface WriteEnvelope<T> {
  projectId: string;
  projectVersion: number;
  result: T;
}

export interface DeletedId {
  id: string;
}

export type DeleteWriteResult = WriteEnvelope<DeletedId>;
export type ProjectWriteResult = WriteEnvelope<Project>;
export type MemberWriteResult = WriteEnvelope<Member>;
export type TaskWriteResult = WriteEnvelope<Task>;
export type DependencyWriteResult = WriteEnvelope<Dependency>;
export type DeliverableWriteResult = WriteEnvelope<Deliverable>;
export type RevisionWriteResult = WriteEnvelope<Revision>;
export type ApprovalWriteResult = WriteEnvelope<Approval>;
export type TicketWriteResult = WriteEnvelope<Ticket>;
