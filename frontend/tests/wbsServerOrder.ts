import { vi } from 'vitest';
import type { Dependency, ProjectRole } from '../src/api/types';
import { apiErrorResponse, jsonResponse, parseMockRequest, type MockRequest } from './httpMocks';
import { settle, USERS, type FakeBackend, type Held } from './lateWriteHarness';

/**
 * WBS 쓰기를 실제 서버와 같은 순서로 거절한다. FakeBackend는 버전부터 보므로 그 앞에 둔다.
 *
 * ProjectAccessService.lockForWrite와 WbsService의 순서:
 * 멤버가 아니면 403 → 작업·상위 작업·의존선이 없으면 404 → 권한이 없으면 403 → 버전이 다르면 409 → 종료된 프로젝트면 409.
 *
 * 역할은 멤버 목록 하나에서만 정한다. 읽기의 myRole도 여기에 맞추고, 멤버가 아니면 읽기도 403이다.
 * 통과한 작업 생성·수정은 FakeBackend가 처리하므로 backend.hold로 붙잡을 수 있다.
 * holdRead는 다음 읽기 한 건을 권한 확인보다 앞에서 붙잡는다. succeed는 그때의 서버 판단을 그대로 돌려주므로 403일 수도 있다.
 */
export function serveInServerOrder(
  backend: FakeBackend,
): { dependencies: Record<string, Dependency[]>; holdRead: (path: RegExp) => Held } {
  const dependencies: Record<string, Dependency[]> = {};
  const spy = vi.mocked(globalThis.fetch);
  const next = spy.getMockImplementation()!;

  const answer = (req: MockRequest): Response | undefined => {
    const userId = (USERS.find((u) => u.login === req.demoUser) ?? USERS[0]).id;
    const roleIn = (id: string): ProjectRole | null =>
      backend.projects[id].members.find((m) => m.userId === userId)?.role ?? null;
    const [root, id, section, entityId] = req.apiPath.split('?')[0].split('/').slice(1);
    if (root !== 'projects') return undefined;
    if (!id) {
      if (req.method !== 'GET') return undefined;
      const readable = Object.entries(backend.projects).filter(([key]) => roleIn(key) !== null);
      return jsonResponse({ items: readable.map(([key, s]) => ({ ...s.project, myRole: roleIn(key) })) });
    }
    const s = backend.projects[id];
    if (!s) return undefined;

    const forbidden = () => apiErrorResponse(403, 'FORBIDDEN', '이 작업을 수행할 권한이 없습니다.');
    const notFound = () => apiErrorResponse(404, 'NOT_FOUND', '대상을 찾을 수 없습니다.');
    const role = roleIn(id);
    if (role === null) return forbidden();
    s.project = { ...s.project, myRole: role };
    if (req.method === 'GET' || (section !== 'tasks' && section !== 'dependencies')) return undefined;

    const body = req.body ?? {};
    const edges = (dependencies[id] ??= []);
    const has = (taskId: string) => s.tasks.some((task) => task.id === taskId);
    const referenced: string[] = section === 'tasks'
      ? [entityId, body.parentId].filter(Boolean)
      : entityId ? [] : [body.predecessorId, body.successorId];
    if (!referenced.every(has)) return notFound();
    if (section === 'dependencies' && entityId && !edges.some((edge) => edge.id === entityId)) return notFound();

    const row = s.tasks.find((task) => task.id === entityId);
    const ownProgress = section === 'tasks' && req.method === 'PATCH' && role === 'MEMBER' &&
      row?.assigneeId === userId && row.isLeaf && Object.keys(body).every((key) => key === 'progress');
    if (role !== 'PM' && !ownProgress) return forbidden();
    if (req.ifMatch !== `"${s.project.projectVersion}"`) {
      return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다. 새로고침 후 다시 시도하세요.');
    }
    if (s.project.status !== 'ACTIVE') return apiErrorResponse(409, 'INVALID_TRANSITION', '종료된 프로젝트입니다.');

    // 여기부터는 FakeBackend가 처리하지 못하는 쓰기다.
    const wrote = (result: unknown, status = 200) => {
      s.project = { ...s.project, projectVersion: s.project.projectVersion + 1 };
      return jsonResponse({ projectId: id, projectVersion: s.project.projectVersion, result }, status);
    };
    if (section === 'tasks') {
      if (req.method !== 'DELETE') return undefined;
      if (s.tasks.some((task) => task.parentId === entityId) ||
        edges.some((edge) => edge.predecessorId === entityId || edge.successorId === entityId)) {
        return apiErrorResponse(409, 'REFERENCE_IN_USE', '하위 작업이나 의존선이 있습니다.');
      }
      s.tasks = s.tasks.filter((task) => task.id !== entityId);
      return wrote({ id: entityId, deleted: true });
    }
    if (req.method === 'DELETE') {
      dependencies[id] = edges.filter((edge) => edge.id !== entityId);
      return wrote({ id: entityId, deleted: true });
    }
    const edge: Dependency = {
      id: `${body.predecessorId}-${body.successorId}`, predecessorId: body.predecessorId, successorId: body.successorId, type: 'FS',
    };
    edges.push(edge);
    return wrote(edge, 201);
  };

  const holds: Array<{ path: RegExp; opened: Promise<Response | null>; arrive: () => void }> = [];
  const holdRead = (path: RegExp): Held => {
    let open!: (response: Response | null) => void;
    let arrived = false;
    const opened = new Promise<Response | null>((resolve) => { open = resolve; });
    holds.push({ path, opened, arrive: () => { arrived = true; } });
    const finish = async (response: Response | null) => {
      if (!arrived) throw new Error(`held read never arrived: ${path}`);
      open(response);
      await settle();
    };
    return {
      arrived: () => arrived,
      succeed: () => finish(null),
      fail: (status, code, message, violations) => finish(apiErrorResponse(status, code, message, violations)),
    };
  };

  spy.mockImplementation(async (input, init) => {
    const req = parseMockRequest(input, init);
    const index = req.method === 'GET' ? holds.findIndex((hold) => hold.path.test(req.apiPath)) : -1;
    if (index >= 0) {
      const [hold] = holds.splice(index, 1);
      hold.arrive();
      const forced = await hold.opened;
      if (forced) {
        backend.calls.push({ method: req.method, path: req.apiPath, ifMatch: req.ifMatch, user: req.demoUser });
        return forced;
      }
    }
    const direct = answer(req);
    if (direct) {
      backend.calls.push({ method: req.method, path: req.apiPath, ifMatch: req.ifMatch, user: req.demoUser });
      return direct;
    }
    const response = await next(input, init);
    const wbsOf = /^\/projects\/([^/]+)\/wbs$/.exec(req.apiPath)?.[1];
    if (req.method !== 'GET' || !wbsOf || !response.ok) return response;
    return jsonResponse({ ...(await response.json()), dependencies: dependencies[wbsOf] ?? [] });
  });
  return { dependencies, holdRead };
}
