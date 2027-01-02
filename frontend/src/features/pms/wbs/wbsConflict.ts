import { ApiError } from '../../../api/client';
import type { Member, Project, Task, Wbs } from '../../../api/types';

export const TASK_FIELDS = [
  'title', 'parentId', 'assigneeId', 'startDate', 'endDate', 'sortNo', 'weight', 'progress',
] as const;
export type TaskField = (typeof TASK_FIELDS)[number];
/** 입력칸의 글자 그대로. 비교하거나 서버 값을 받을 때도 직접 입력한 글자는 고치지 않는다. */
export type TaskForm = Record<TaskField, string>;

/**
 * - mine: 내 입력만 바뀌었다. 그대로 둔다.
 * - server: 서버만 바뀌었다. 건드리지 않은 칸이므로 서버 값을 받는다.
 * - same: 양쪽이 같은 값으로 바꿨다.
 * - choose: 양쪽이 다르게 바꿨다. 사용자가 골라야 한다.
 * - gone: 고른 상위 작업이 서버에 없다.
 * - computed: 하위 작업이 생겨 서버가 계산하는 칸이 됐다.
 */
export type FieldOutcome = 'mine' | 'server' | 'same' | 'choose' | 'gone' | 'computed';
export type FieldChoice = 'mine' | 'server';
export type FieldChoices = Partial<Record<TaskField, FieldChoice>>;

export interface FieldReview {
  field: TaskField;
  base: string;
  mine: string;
  server: string;
  outcome: FieldOutcome;
}

/** 편집을 이어 갈 수 없는 이유. */
export type BlockedReason = 'closed' | 'denied' | 'deleted';

export interface LatestTask {
  wbs: Wbs;
  /** 새 작업을 만드는 중이면 null이다. */
  task: Task | null;
  /** 서버 담당자가 화면의 멤버 목록에 없어 새로 읽은 멤버. */
  members?: Member[];
}

export interface TaskConflict {
  /** unchecked: 거절만 확인했다. 최신 내용을 읽기 전에는 같은 버전으로 다시 보내지 않는다. */
  phase: 'unchecked' | 'checking' | 'failed' | 'review' | 'blocked';
  failure?: ApiError | string;
  latest?: LatestTask;
  reason?: BlockedReason;
  choices: FieldChoices;
}

const COMPUTED_FIELDS: readonly TaskField[] = ['startDate', 'endDate', 'progress'];
const NUMBER_FIELDS: readonly TaskField[] = ['sortNo', 'weight', 'progress'];

export function formOf(task: Task): TaskForm {
  return {
    title: task.title,
    parentId: task.parentId ?? '',
    assigneeId: task.assigneeId ?? '',
    startDate: task.startDate,
    endDate: task.endDate,
    sortNo: String(task.sortNo),
    weight: String(task.weight),
    progress: String(task.progress),
  };
}

export function sameFieldValue(field: TaskField, a: string, b: string): boolean {
  if (a === b) return true;
  // 저장할 때 작업명의 앞뒤 공백은 빠진다.
  if (field === 'title') return a.trim() === b.trim();
  if (!NUMBER_FIELDS.includes(field) || a.trim() === '' || b.trim() === '') return false;
  return Number(a) === Number(b);
}

/** 서버는 대상(404)과 권한(403)을 버전보다 먼저 확인한다. 이 거절 뒤에는 화면의 목록과 권한도 믿을 수 없다. */
export function isAccessRefusal(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404);
}

/** 읽기에서 받으면 이 프로젝트를 더 볼 수 없다는 뜻이다. 그 밖의 읽기 실패는 일시적일 수 있다. */
export function isReadDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

/** 최신 내용을 읽어야 다음 행동을 정할 수 있는 거절. */
export function needsLatest(error: unknown): error is ApiError {
  return error instanceof ApiError &&
    (error.isStaleVersion || isAccessRefusal(error) ||
      // 진행 중인 작업을 그룹으로 만들려는 거절도 코드가 같다. 버전은 맞으므로 다시 읽어도 달라지지 않는다.
      (error.status === 409 && error.code === 'INVALID_TRANSITION' && !error.violations.some((v) => v.code === 'NOT_A_LEAF')));
}

export function blockedReason(
  latest: { project: Project; wbs: Wbs },
  editing: { taskId: string | null; asPm: boolean; userId: string | undefined },
): BlockedReason | null {
  if (latest.project.status !== 'ACTIVE') return 'closed';
  const role = latest.project.myRole;
  if (editing.asPm ? role !== 'PM' : role !== 'PM' && role !== 'MEMBER') return 'denied';
  if (editing.taskId === null) return null;
  const task = latest.wbs.tasks.find((t) => t.id === editing.taskId);
  if (!task) return 'deleted';
  // 담당자 편집은 진척률만 보낸다. 본인이 담당한 리프 작업이 아니면 서버가 거절한다.
  if (!editing.asPm && (!task.isLeaf || (role !== 'PM' && task.assigneeId !== editing.userId))) return 'denied';
  return null;
}

/** 내 입력이나 서버 값이 편집을 시작한 값과 달라진 칸만 돌려준다. */
export function reviewFields(base: Task, mine: TaskForm, latest: LatestTask, fields: readonly TaskField[]): FieldReview[] {
  if (!latest.task) return [];
  const { task, wbs } = latest;
  const from = formOf(base);
  const server = formOf(task);
  const reviews: FieldReview[] = [];
  for (const field of fields) {
    const mineChanged = !sameFieldValue(field, mine[field], from[field]);
    const serverChanged = !sameFieldValue(field, server[field], from[field]);
    if (!mineChanged && !serverChanged) continue;
    let outcome: FieldOutcome;
    if (!mineChanged) outcome = 'server';
    else if (!task.isLeaf && COMPUTED_FIELDS.includes(field)) outcome = 'computed';
    else if (sameFieldValue(field, mine[field], server[field])) outcome = 'same';
    else if (field === 'parentId' && isGoneParent(mine.parentId, wbs)) outcome = 'gone';
    else outcome = serverChanged ? 'choose' : 'mine';
    reviews.push({ field, base: from[field], mine: mine[field], server: server[field], outcome });
  }
  return reviews;
}

export function isGoneParent(parentId: string, wbs: Wbs): boolean {
  return parentId !== '' && !wbs.tasks.some((t) => t.id === parentId);
}

export function unresolvedFields(reviews: FieldReview[], choices: FieldChoices): TaskField[] {
  return reviews.filter((r) => r.outcome === 'choose' && !choices[r.field]).map((r) => r.field);
}

/** 고른 결과를 최신 서버 값 위에 얹는다. 내 입력을 쓰는 칸은 글자까지 그대로 둔다. */
export function resolveForm(latest: Task, mine: TaskForm, reviews: FieldReview[], choices: FieldChoices): TaskForm {
  const next = formOf(latest);
  for (const { field, outcome } of reviews) {
    if (outcome === 'mine' || outcome === 'same' || (outcome === 'choose' && choices[field] === 'mine')) next[field] = mine[field];
  }
  return next;
}
