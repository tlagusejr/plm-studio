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
  | 'BOM_CYCLE'
  | 'CHECKOUT_CONFLICT'
  | 'RELEASE_BLOCKED'
  | 'STORED_FILE_UNAVAILABLE'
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
  | 'MEMBER_HAS_TICKETS'
  | 'MEMBER_HAS_DRAFTS'
  | 'MEMBER_HAS_CHECKOUTS'
  | 'COMPONENT_CYCLE'
  | 'COMPONENT_MISMATCH'
  | 'COMPONENT_NOT_RELEASED'
  | 'REVISION_NOT_LATEST'
  | 'REVISION_NOT_EDITABLE'
  | 'FILE_TOO_LARGE'
  | 'DOCUMENT_FILE_REQUIRED';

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
  /** 활성 사용자. 전환 목록과 멤버 선택에는 이것만 쓴다. */
  items: User[];
  /** 비활성 사용자. 이름을 보여 주고 선택지에서 빼는 데만 쓴다. 이 값을 주지 않는 서버에서는 빈 목록으로 읽는다. */
  inactiveItems?: User[];
}

export interface AdminUser extends User {
  active: boolean;
  /** 사용자마다 따로 오르는 버전. If-Match로 보낸다. */
  version: number;
}

export interface AdminUserList {
  items: AdminUser[];
}

export interface AdminUserCreate {
  login: string;
  displayName: string;
  systemRole: SystemRole;
  initialPassword?: string;
}

export type UserWorkKind = 'SOLE_MANAGER' | 'DECISION' | 'SUBMISSION' | 'CHECKOUT' | 'OWNERSHIP' | 'ASSIGNMENT';

export interface UserWorkItem {
  subjectRef: ArtifactRef;
  scopeRef: { module: string; id: string };
  title: string;
  /** 프로젝트 코드나 PDM 범위 코드. 결재는 null이다. */
  context: string | null;
}

export interface UserWorkGroup {
  kind: UserWorkKind;
  module: string;
  entityType: string;
  /** 전체 개수. samples는 이 가운데 최대 5건이다. */
  total: number;
  samples: UserWorkItem[];
}

export interface UserWork {
  userId: string;
  /** 0건인 묶음은 오지 않는다. */
  groups: UserWorkGroup[];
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
  /** 취소할 수 있는 PM이 소유자와 다를 때만 값이 있다. */
  cancelOwnerId?: string | null;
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

export interface ProjectOwnerPut {
  ownerId: string;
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

/** 프로젝트 표만 한 쪽인 대시보드. 집계와 바로가기 대상은 접근 가능한 프로젝트 전체 기준이다. */
export interface DashboardPage extends Dashboard {
  /** 0부터 센다. */
  page: number;
  size: number;
  totalProjects: number;
  totalPages: number;
  firstOverdueProjectId: string | null;
  firstBlockingProjectId: string | null;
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

export interface GatePatch {
  dueDate: string;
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

/** 통과한 게이트에 고정된 항목. name과 revisionLabel은 서버가 아는 유형에만 있다. */
export interface GateBaselineItem {
  ref: ArtifactRef;
  name: string | null;
  revisionLabel: string | null;
}

export interface GateBaseline {
  projectVersion: number;
  baselineId: string;
  gateId: string;
  createdBy: string;
  createdAt: string;
  items: GateBaselineItem[];
}

/** PDM 대상도 고정한 기준선의 항목. usage는 BOM에만 값이 있다. */
export interface GatePdmBaselineItem extends GateBaselineItem {
  usage: BomUsage | null;
}

/** PDM 대상도 고정한 게이트의 기준선. 읽을 수 없는 항목은 몇 개든 hasRestrictedItems로만 알린다. */
export interface GatePdmBaseline extends Omit<GateBaseline, 'items'> {
  items: GatePdmBaselineItem[];
  hasRestrictedItems: boolean;
}

/** 게이트에 지정한 PDM 개정. number는 품번이고 BOM은 루트 품목의 품번이다. */
export interface GatePdmTarget {
  id: string;
  ref: ArtifactRef;
  scopeId: string;
  number: string;
  name: string;
  revisionLabel: string;
  usage: BomUsage | null;
  createdBy: string;
  createdAt: string;
}

export interface GatePdmTargetList {
  projectVersion: number;
  items: GatePdmTarget[];
  hasRestrictedItems: boolean;
}

export interface GatePdmTargetCreate {
  entityType: 'PART' | 'BOM';
  entityId: string;
  revisionId: string;
}

export type GatePdmTargetWriteResult = WriteEnvelope<GatePdmTarget>;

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
  /** 읽을 수 없는 PDM 객체의 기록이 빠졌는지. */
  hasRestrictedItems: boolean;
}

/** 사용자 변경 기록. 프로젝트에 속하지 않아 projectVersion이 없다. */
export interface AdminAuditList {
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
export type GateWriteResult = WriteEnvelope<Gate>;
export type MemberWriteResult = WriteEnvelope<Member>;
export type TaskWriteResult = WriteEnvelope<Task>;
export type DependencyWriteResult = WriteEnvelope<Dependency>;
export type DeliverableWriteResult = WriteEnvelope<Deliverable>;
export type RevisionWriteResult = WriteEnvelope<Revision>;
export type ApprovalWriteResult = WriteEnvelope<Approval>;
export type TicketWriteResult = WriteEnvelope<Ticket>;

// ---- PDM (Wave 2) ----------------------------------------------------------
// docs/pdm/openapi.yaml의 스키마와 1:1로 맞춘다. 응답 필드 이름(projectId, projectVersion)은
// 공통 결재함 호환을 위해 PDM에서도 scopeId, scopeVersion을 뜻한다.

export type PdmRole = 'MANAGER' | 'EDITOR' | 'APPROVER' | 'VIEWER';
export type BomUsage = 'EBOM' | 'MBOM';

/** 목록과 역조회에서 볼 용도. 생략하면 서버가 EBOM만 준다. */
export type BomUsageFilter = BomUsage | 'ALL';
export type EcoStatus = 'DRAFT' | 'IN_REVIEW' | 'RELEASED' | 'CANCELLED';
export type BomDiffKind = 'ADDED' | 'REMOVED' | 'QUANTITY_CHANGED' | 'REVISION_CHANGED' | 'ATTRIBUTE_CHANGED';
export type LifecycleState = 'IN_WORK' | 'IN_REVIEW' | 'RELEASED' | 'REJECTED' | 'OBSOLETE';
export type RevisionChange = 'NEW_REVISION' | 'NEW_ITERATION';

export interface PdmScope {
  id: string;
  code: string;
  name: string;
  ownerId: string;
  myRole: PdmRole | null;
  scopeVersion: number;
  /** 없으면 기본값 MANAGER_AND_OWNER로 본다. */
  ownerChangeRule?: PdmOwnerChangeRule;
  /** 서버 설정으로 켜는 선택 정책. 없으면 모두 꺼짐으로 본다. */
  policies?: PdmScopePolicies;
}

export interface PdmScopePolicies {
  documentFileRequired?: boolean;
  checkoutRecovery?: boolean;
  ecoCancellation?: boolean;
}

/** 품목·BOM·문서·ECO·ECR의 소유자를 바꿀 수 있는 사람. MANAGER는 어느 규칙에서도 바꾼다. */
export type PdmOwnerChangeRule = 'MANAGER_ONLY' | 'MANAGER_AND_OWNER';

export interface PdmOwnerChangeRulePut {
  rule: PdmOwnerChangeRule;
}

export interface PdmScopeList {
  items: PdmScope[];
}

export interface PdmScopeCreate {
  code: string;
  name: string;
}

export interface PdmMember {
  userId: string;
  displayName: string;
  role: PdmRole;
}

export interface PdmMemberPut {
  role: PdmRole;
}

/** 소유자를 바꿀 수 있는 유형. */
export type PdmOwnedEntityType = 'SCOPE' | 'PART' | 'BOM' | 'DOCUMENT' | 'ECO' | 'ECR';

export interface PdmOwnerPut {
  ownerId: string;
}

export interface PdmOwner {
  entityType: PdmOwnedEntityType;
  entityId: string;
  ownerId: string;
}

export interface PdmDeletedResult {
  id: string;
}

export interface PdmItemsResponse<T> {
  scopeVersion: number;
  items: T[];
}

/** page를 보낸 품목·문서·BOM·ECO 목록의 한 쪽. 쪽마다 scopeVersion이 다르면 합치지 않는다. */
export interface PdmPageResponse<T> extends PdmItemsResponse<T> {
  /** 0부터 센다. */
  page: number;
  size: number;
  totalItems: number;
  totalPages: number;
}

/** after를 보낸 ECO 목록의 한 묶음. 전체 건수는 없다. after를 모르는 이전 서버는 전체 목록을 주며 이때 hasNext가 없다. */
export interface PdmSliceResponse<T> extends PdmItemsResponse<T> {
  hasNext?: boolean;
}

export interface PdmItemResponse<T> {
  scopeVersion: number;
  item: T;
}

export interface PdmWriteResponse<T> {
  scopeId: string;
  scopeVersion: number;
  result: T;
}

export interface PdmRevisionView {
  revisionId: string;
  revisionLabel: string;
  iteration: number;
  sequenceNo: number;
  state: LifecycleState;
  createdBy: string;
  createdAt: string;
  note: string | null;
}

export interface PdmRevisionCreate {
  change: RevisionChange;
  note?: string | null;
}

export interface Part {
  id: string;
  number: string;
  ownerId: string;
  name: string;
  description: string | null;
  unit: string;
  revision: PdmRevisionView;
  latestRevisionId: string;
}

export interface PartCreate {
  number: string;
  name: string;
  description?: string | null;
  unit: string;
}

export interface PartPut {
  name: string;
  description?: string | null;
  unit: string;
}

export interface PartAttachmentLink {
  documentId: string;
  documentRevisionId: string;
}

/** 품목 개정의 PDF·STEP 첨부. 형식은 파일 이름의 확장자로 구분한다. 문서 개정·파일·SHA-256은 연결할 때의 값으로 고정된다. */
export interface PartAttachment {
  id: string;
  partRevisionId: string;
  documentId: string;
  documentNumber: string;
  documentTitle: string;
  documentRevision: PdmRevisionView;
  file: DocumentFile;
  linkedBy: string;
  linkedAt: string;
}

export interface BomSummary {
  id: string;
  usage: BomUsage;
  ownerId: string;
  rootPartId: string;
  rootPartNumber: string;
  rootPartName: string;
  rootPartRevisionId: string;
  revision: PdmRevisionView;
  /** MBOM만 값이 있다. */
  source?: MbomSourceView | null;
}

export interface BomLineView {
  lineKey: string;
  sortNo: number;
  childPartId: string;
  childPartNumber: string;
  childPartName: string;
  childPartRevisionId: string;
  childPartRevisionLabel: string;
  childPartIteration: number;
  childBomId: string | null;
  childBomRevisionId: string | null;
  /** 하위로 고정한 BOM의 용도. */
  childBomUsage?: BomUsage | null;
  quantity: string;
  unit: string;
  note: string | null;
  /** 하위 BOM을 고정하지 않은 행과 예전에 저장한 ECO 영향 근거에는 두 필드가 없다. */
  childBomRevisionLabel?: string | null;
  childBomIteration?: number | null;
}

export interface BomDetail {
  id: string;
  usage: BomUsage;
  ownerId: string;
  rootPartId: string;
  rootPartNumber: string;
  rootPartName: string;
  rootPartRevisionId: string;
  revision: PdmRevisionView;
  latestRevisionId: string;
  lines: BomLineView[];
  /** 아래는 MBOM만 값이 있다. */
  source?: MbomSourceView | null;
  lineMappings?: MbomLineMapping[] | null;
  /** 이 MBOM의 어느 행과도 연결되지 않은 원본 행. */
  unmappedSourceLineKeys?: string[] | null;
  /** 원본 없음. 제조 전용 품목과 아직 연결하지 않은 행을 구분하지 않는다. */
  unmappedLineKeys?: string[] | null;
  quantityComparisons?: MbomQuantityComparison[] | null;
}

export interface BomCreate {
  rootPartId: string;
  rootPartRevisionId: string;
  usage?: BomUsage;
}

export interface BomLineInput {
  lineKey?: string | null;
  sortNo: number;
  childPartId: string;
  childPartRevisionId: string;
  childBomRevisionId?: string | null;
  quantity: string;
  unit: string;
  note?: string | null;
}

export interface BomPut {
  rootPartRevisionId: string;
  lines: BomLineInput[];
}

export interface BomRevisionCreate {
  change: RevisionChange;
  rootPartRevisionId: string;
  note?: string | null;
}

export interface BomTreeNode {
  path: string[];
  depth: number;
  line: BomLineView;
  totalQuantity: string;
}

export interface BomTree {
  bomId: string;
  bomRevisionId: string;
  rootPartId: string;
  rootPartRevisionId: string;
  nodes: BomTreeNode[];
}

export interface WhereUsedStep {
  bomId: string;
  bomRevisionId: string;
  usage: BomUsage;
  revisionLabel: string;
  iteration: number;
  state: LifecycleState;
  rootPartId: string;
  rootPartNumber: string;
  rootPartRevisionId: string;
  lineKey: string;
  quantity: string;
}

export interface WhereUsedPath {
  steps: WhereUsedStep[];
}

export interface BomDiffEntry {
  lineKey: string;
  kinds: BomDiffKind[];
  before: BomLineView | null;
  after: BomLineView | null;
}

export interface BomDiff {
  bomId: string;
  fromRevisionId: string;
  toRevisionId: string;
  entries: BomDiffEntry[];
}

/** CAD에서 내보낸 단일 레벨 목록의 한 행. rowNumber는 원본 파일의 행 번호다. */
export interface CadComparisonRow {
  rowNumber: number;
  partNumber: string;
  quantity: string;
  /** 파일에 단위가 없으면 null이며 단위는 비교하지 않는다. */
  unit: string | null;
}

export interface CadComparisonRequest {
  /** 비교할 저장된 EBOM 개정. 서버는 최신본으로 대체하지 않는다. */
  bomRevisionId: string;
  rows: CadComparisonRow[];
}

export type CadComparisonStatus =
  | 'MATCH'
  | 'QUANTITY_DIFFERENCE'
  | 'UNIT_DIFFERENCE'
  | 'CAD_ONLY'
  | 'EBOM_ONLY'
  | 'DUPLICATE';

/** 저장된 EBOM 개정의 직속 행. 하위 품목 개정은 그 행이 고정한 것이며 최신 개정이 아니다. */
export interface CadComparisonEbomLine {
  /** 순서, 수량, 단위가 같은 행도 구분하는 불변 키. */
  lineKey: string;
  sortNo: number;
  /** 저장된 품번의 원문. */
  partNumber: string;
  childPartRevisionId: string;
  childPartRevisionLabel: string;
  childPartIteration: number;
  quantity: string;
  unit: string | null;
  note: string | null;
}

/** 품번 하나의 비교 결과. DUPLICATE는 양쪽의 원래 행을 짝짓거나 합치지 않고 모두 담는다. */
export interface CadComparisonGroup {
  /** 앞뒤 공백을 떼고 대문자로 맞춘 비교용 품번. 원문은 각 행에 있다. */
  partNumber: string;
  status: CadComparisonStatus;
  cad: CadComparisonRow[];
  ebom: CadComparisonEbomLine[];
}

export interface CadComparison {
  bomId: string;
  bomRevisionId: string;
  rows: CadComparisonGroup[];
}

export interface MbomSourceView {
  ebomBomId: string;
  ebomRevisionId: string;
  revisionLabel: string;
  iteration: number;
}

export interface MbomLineMapping {
  lineKey: string;
  sourceLineKey: string;
}

export type MbomQuantityState = 'EQUAL' | 'DIFFERENT' | 'NOT_COMPARABLE';

/** 대응으로 이어진 행 묶음 하나. 비교할 수 없으면 합계가 null이다. */
export interface MbomQuantityComparison {
  sourceLineKeys: string[];
  lineKeys: string[];
  state: MbomQuantityState;
  sourceTotal: string | null;
  mbomTotal: string | null;
}

export interface MbomCreate {
  sourceBomId: string;
  sourceRevisionId: string;
}

/** lineKey(기존 행)와 clientLineId(새 행의 임시 ID) 중 하나만 있어야 한다. */
export interface MbomLineInput extends BomLineInput {
  clientLineId?: string | null;
}

/** 기존 행은 targetLineKey, 새 행은 clientLineId로 가리킨다. */
export interface MbomMappingInput {
  targetLineKey?: string | null;
  clientLineId?: string | null;
  sourceLineKey: string;
}

export interface MbomPut {
  rootPartRevisionId: string;
  lines: MbomLineInput[];
  mappings: MbomMappingInput[];
}

export interface MbomSaveResult {
  bom: BomDetail;
  createdLines: Array<{ clientLineId: string; lineKey: string }>;
}

export type MbomSourceDiffStatus = 'NO_NEW_REVISION' | 'NO_CHANGE' | 'CHANGES';

export interface MbomSourceDiffEntry {
  sourceLineKey: string;
  kinds: BomDiffKind[];
  before: BomLineView | null;
  after: BomLineView | null;
  /** 영향받는 MBOM 행. 대응이 없으면 비어 있다. */
  lineKeys: string[];
}

export interface MbomSourceDiff {
  bomId: string;
  mbomRevisionId: string;
  source: MbomSourceView;
  target: MbomSourceView;
  status: MbomSourceDiffStatus;
  entries: MbomSourceDiffEntry[];
  sourceRootPartRevisionId: string;
  targetRootPartRevisionId: string;
  /** 서버가 작성 중 MBOM의 원본 정정을 켰는지. 없으면 꺼진 것으로 본다. */
  draftCorrectionEnabled?: boolean;
}

export interface MbomSourceRevisionCreate {
  mbomRevisionId: string;
  sourceEbomRevisionId: string;
  targetEbomRevisionId: string;
  acknowledgeLostLinks: boolean;
}

/** 기본으로 꺼진 선택 기능. 작성 중인 최신 MBOM의 새 반복에 더 나중에 발행된 원본을 고정한다. */
export interface MbomDraftSourceCorrection extends MbomSourceRevisionCreate {
  acknowledgeCorrection: boolean;
}

export interface DocumentFile {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string | null;
}

export interface DocumentCheckout {
  userId: string;
  checkedOutAt: string;
  baseRevisionId: string;
}

/** 화면에서 확인한 체크아웃을 그대로 보낸다. 서버의 현재 값과 다르면 거절된다. */
export interface DocumentCheckoutRecovery {
  holderId: string;
  baseRevisionId: string;
  checkedOutAt: string;
  reason: string;
  confirmNumber: string;
}

export interface PdmDocument {
  id: string;
  number: string;
  title: string;
  ownerId: string;
  revision: PdmRevisionView;
  latestRevisionId: string;
  file: DocumentFile | null;
  checkout: DocumentCheckout | null;
}

export interface DocumentCreate {
  number: string;
  title: string;
}

export interface DocumentPut {
  title: string;
}

export interface DocumentVersion {
  revision: PdmRevisionView;
  file: DocumentFile | null;
}

export interface DocumentDownload {
  blob: Blob;
  fileName: string | null;
  contentType: string | null;
}

export interface EcoItemInput {
  entityType: string;
  entityId: string;
  fromRevisionId?: string | null;
  toRevisionId: string;
}

export interface EcoRevisionRef {
  revisionId: string;
  revisionLabel: string;
  iteration: number;
  state: LifecycleState;
}

export interface EcoItem {
  entityType: string;
  entityId: string;
  /** BOM이 아니면 null이다. */
  usage?: BomUsage | null;
  number: string;
  name: string;
  from: EcoRevisionRef | null;
  to: EcoRevisionRef;
  /** 변경 후 개정에 체크인한 파일이 있는지. 문서가 아니거나 기록 전의 자료면 null이거나 없다. */
  fileAttached?: boolean | null;
}

export interface EcoCancellation {
  reason: string;
  cancelledBy: string;
  cancelledAt: string;
}

export interface EcoCancel {
  reason: string;
  confirmNumber: string;
}

export interface Eco {
  id: string;
  number: string;
  title: string;
  reason: string | null;
  ownerId: string;
  status: EcoStatus;
  items: EcoItem[];
  lastApprovalId: string | null;
  ecnId: string | null;
  /** 이 ECO를 만든 ECR. 직접 만든 ECO는 null이다. */
  ecrId?: string | null;
  /** 취소한 ECO만 값이 있다. */
  cancellation?: EcoCancellation | null;
}

export type EcrStatus = 'DRAFT' | 'IN_REVIEW' | 'APPROVED';

export interface EcrItemInput {
  entityType: string;
  entityId: string;
  revisionId: string;
}

export interface EcrItem {
  entityType: string;
  entityId: string;
  /** BOM이 아니면 null이다. */
  usage?: BomUsage | null;
  number: string;
  name: string;
  revision: EcoRevisionRef;
}

export interface Ecr {
  id: string;
  number: string;
  title: string;
  reason: string;
  ownerId: string;
  status: EcrStatus;
  draftRevision: number;
  items: EcrItem[];
  lastApprovalId: string | null;
  ecoId: string | null;
  ecoNumber: string | null;
  ecoStatus: EcoStatus | null;
  /** 이 ECR로 만들었다가 취소한 ECO. */
  cancelledEcos?: EcrCancelledEco[];
}

export interface EcrCancelledEco {
  ecoId: string;
  ecoNumber: string;
  cancelledAt: string;
}

export interface EcrCreate {
  number: string;
  title: string;
  reason: string;
}

export interface EcrPut {
  title: string;
  reason: string;
  items: EcrItemInput[];
}

export interface EcrSubmit {
  approverIds: string[];
}

export interface EcrEcoCreate {
  number: string;
}

export interface EcoCreate {
  number: string;
  title: string;
  reason?: string | null;
}

export interface EcoPut {
  title: string;
  reason?: string | null;
  items: EcoItemInput[];
}

export interface EcoSubmit {
  approverIds: string[];
}

export interface EcnSourceSide {
  revision: EcoRevisionRef;
  source: MbomSourceView | null;
}

export interface EcnSourceHistory {
  mbomId: string;
  number: string | null;
  name: string | null;
  firstRelease: boolean;
  before: EcnSourceSide | null;
  after: EcnSourceSide | null;
}

export interface Ecn {
  id: string;
  number: string;
  ecoId: string;
  ecoNumber: string;
  title: string;
  issuedBy: string;
  issuedAt: string;
  items: EcoItem[];
}

export type EcoImpactStatus = 'CALCULATED' | 'PARTIAL' | 'FIRST_RELEASE' | 'NOT_APPLICABLE';

export interface EcoImpactItem {
  target: EcoItem;
  status: EcoImpactStatus;
  usedIn: WhereUsedPath[] | null;
  /** usedIn의 단계에 나오는 BOM 개정 가운데 그 BOM의 최신 발행본이 아닌 것. */
  supersededBomRevisionIds: string[] | null;
  lineChanges: BomDiffEntry[] | null;
}

export interface EcoImpact {
  ecoId: string;
  partial: boolean;
  items: EcoImpactItem[];
}

/** 상신할 때 저장한 영향. */
export interface EcoImpactEvidence {
  approvalId: string;
  ecoId: string;
  submittedAt: string;
  /** null이면 영향이 없는 것이 아니라 저장된 근거가 없는 것이다. */
  impact: EcoImpact | null;
  /** 경로의 rootPartRevisionId → 상신 당시 품목 이름. */
  rootPartNames: Record<string, string> | null;
}
