import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import type { Project, Task, Wbs } from '../src/api/types';
import {
  blockedReason, formOf, needsLatest, resolveForm, reviewFields, sameFieldValue, TASK_FIELDS, unresolvedFields,
} from '../src/features/pms/wbs/wbsConflict';

const base: Task = {
  id: 't', parentId: null, title: '원래 이름', sortNo: 10, assigneeId: 'u-1',
  startDate: '2027-01-01', endDate: '2027-02-01', weight: 1, progress: 25, isLeaf: true,
};
const wbs = (task: Task, others: Task[] = []): Wbs => ({ projectVersion: 7, tasks: [task, ...others], dependencies: [], progress: 0 });
const outcomes = (reviews: ReturnType<typeof reviewFields>) => Object.fromEntries(reviews.map((r) => [r.field, r.outcome]));

// 서버는 대상(404)과 권한(403)을 버전(409)보다 먼저 확인한다.
it.each([
  [403, 'FORBIDDEN', true],
  [404, 'NOT_FOUND', true],
  [409, 'STALE_VERSION', true],
  [409, 'INVALID_TRANSITION', true],
  [409, 'REFERENCE_IN_USE', false],
  [400, 'INVALID_INPUT', false],
  [503, 'INTERNAL_ERROR', false],
] as const)('needsLatest: %i %s → %s', (status, code, expected) => {
  expect(needsLatest(new ApiError(status, { code, message: code, traceId: '', violations: [] }))).toBe(expected);
});

describe('reviewFields', () => {
  it('내 변경, 서버 변경, 같은 변경, 겹친 변경을 구분하고 바뀌지 않은 칸은 뺀다', () => {
    const latest = { ...base, title: '서버 이름', weight: 2, progress: 60, endDate: '2027-03-01' };
    const mine = { ...formOf(base), title: '  내 이름 ', weight: '2.00', sortNo: '30', progress: '25.0' };
    const reviews = reviewFields(base, mine, { wbs: wbs(latest), task: latest }, TASK_FIELDS);
    expect(outcomes(reviews)).toEqual({ title: 'choose', weight: 'same', sortNo: 'mine', progress: 'server', endDate: 'server' });
    expect(unresolvedFields(reviews, {})).toEqual(['title']);
    expect(unresolvedFields(reviews, { title: 'server' })).toEqual([]);
    expect(resolveForm(latest, mine, reviews, { title: 'mine' })).toEqual({
      ...formOf(latest), title: '  내 이름 ', weight: '2.00', sortNo: '30',
    });
    expect(resolveForm(latest, mine, reviews, { title: 'server' }).title).toBe('서버 이름');
  });

  it('하위 작업이 생긴 뒤의 일정과 진척률, 사라진 상위 작업은 내 입력을 쓰지 않는다', () => {
    const latest = { ...base, isLeaf: false, progress: 40 };
    const mine = { ...formOf(base), progress: '90', parentId: 'removed' };
    const reviews = reviewFields(base, mine, { wbs: wbs(latest), task: latest }, TASK_FIELDS);
    expect(outcomes(reviews)).toEqual({ parentId: 'gone', progress: 'computed' });
    expect(resolveForm(latest, mine, reviews, {})).toEqual(formOf(latest));
  });

  it('비운 숫자를 0으로 보지 않는다', () => {
    expect(sameFieldValue('progress', '', '0')).toBe(false);
    expect(sameFieldValue('progress', '0.00', '0')).toBe(true);
  });
});

describe('blockedReason', () => {
  const project = (over: Partial<Project> = {}) => ({ status: 'ACTIVE', myRole: 'PM', ...over }) as Project;
  const pm = { taskId: 't', asPm: true, userId: 'u-1' };
  it.each([
    ['closed', project({ status: 'COMPLETED' }), base, pm],
    ['denied', project({ myRole: 'VIEWER' }), base, pm],
    ['denied', project({ myRole: 'MEMBER' }), base, pm],
    ['denied', project({ myRole: 'MEMBER' }), { ...base, assigneeId: 'u-2' }, { ...pm, asPm: false }],
    ['deleted', project(), { ...base, id: 'other' }, pm],
    [null, project({ myRole: 'MEMBER' }), base, { ...pm, asPm: false }],
    [null, project(), { ...base, id: 'other' }, { ...pm, taskId: null }],
  ])('%s', (expected, latest, task, editing) => {
    expect(blockedReason({ project: latest, wbs: wbs(task as Task) }, editing)).toBe(expected);
  });
});
