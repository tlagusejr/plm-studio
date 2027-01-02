import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Approval, Deliverable, Gate, Member, Project, Revision, Task, Ticket, User, Violation } from '../src/api/types';
import { apiErrorResponse, demoSessionResponse, jsonResponse, stubFetch } from './httpMocks';

/** Stateful fake backend: enforces If-Match, bumps projectVersion per write, and can hold any request. */

export const USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질 QA', systemRole: 'USER' },
];

const MEMBERS: Member[] = [
  { userId: 'u-pm', displayName: '박프로 PM', role: 'PM' },
  { userId: 'u-qa', displayName: '이품질 QA', role: 'APPROVER' },
];

interface ProjectState {
  project: Project;
  members: Member[];
  gates: Gate[];
  deliverables: Deliverable[];
  revisions: Record<string, Revision[]>;
  tasks: Task[];
  tickets: Ticket[];
}

export function makeProjectState(id: string, name: string, version: number): ProjectState {
  const deliverable = (n: number): Deliverable => ({
    id: `${id}-d${n}`,
    gateId: `${id}-g`,
    title: `${name} 산출물${n}`,
    ownerId: 'u-pm',
    required: true,
    currentRevision: null,
    activeRequestId: null,
  });
  const task = (n: number): Task =>
    ({
      id: `${id}-t${n}`,
      parentId: null,
      sortNo: n * 10,
      title: `${name} 작업${n}`,
      assigneeId: null,
      startDate: '2027-01-01',
      endDate: '2027-02-01',
      weight: 1,
      progress: 0,
      isLeaf: true,
    }) as Task;
  const ticket = (n: number): Ticket => ({
    id: `${id}-k${n}`,
    kind: 'ISSUE',
    gateId: `${id}-g`,
    title: `${name} 티켓${n}`,
    description: null,
    ownerId: 'u-pm',
    severity: 'LOW',
    blocking: false,
    dueDate: null,
    probability: null,
    impact: null,
    score: null,
    status: 'OPEN',
  });
  return {
    project: {
      id,
      code: `CODE-${id}`,
      name,
      ownerId: 'u-pm',
      status: 'ACTIVE',
      currentStage: 'PLAN',
      progress: 0,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      myRole: 'PM',
      projectVersion: version,
    },
    members: MEMBERS.map((m) => ({ ...m })),
    gates: [
      {
        id: `${id}-g`,
        seq: 1,
        stage: 'PLAN',
        status: 'OPEN',
        dueDate: '2027-02-01',
        activeRequestId: null,
        passedAt: null,
        baselineId: null,
        violations: [],
      },
    ],
    deliverables: [deliverable(1), deliverable(2)],
    revisions: {},
    tasks: [task(1), task(2)],
    tickets: [ticket(1), ticket(2)],
  };
}

export function makeApproval(id: string, projectId: string, approverId: string, requesterId: string): Approval {
  return {
    id,
    projectId,
    projectVersion: 5,
    subjectRef: { module: 'PMS', entityType: 'GATE', entityId: `${projectId}-g`, revisionId: null } as Approval['subjectRef'],
    subjectTitle: `결재 ${id}`,
    requesterId,
    status: 'PENDING',
    currentSeq: 1,
    submittedAt: '2026-12-22T01:00:00Z',
    steps: [{ seq: 1, approverId, status: 'PENDING', comment: null, decidedAt: null }],
  };
}

const json = jsonResponse;
const apiError = (status: number, code: string, message: string, violations: Violation[] = []): Response =>
  apiErrorResponse(status, code, message, violations, 'trace-late');

export interface Held {
  arrived: () => boolean;
  /** Applies the request to the fake server and lets its response reach the page. */
  succeed: () => Promise<void>;
  fail: (status: number, code: string, message: string, violations?: Violation[]) => Promise<void>;
}

/** Lets every already-resolved response and the renders it causes settle. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
}

/** Enter를 누르고 있을 때의 되풀이. 막지 않은 버튼은 브라우저가 누를 때마다 실행한다. */
export async function holdEnter(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    const focused = document.activeElement as HTMLElement;
    if (fireEvent.keyDown(focused, { key: 'Enter', repeat: true }) && focused instanceof HTMLButtonElement) fireEvent.click(focused);
    await settle();
  }
}

/** 새 개정 창의 크기와 해시를 채운다. 화면은 이 값을 미리 넣어 두지 않는다. */
export async function fillRevision(user: UserEvent): Promise<void> {
  await user.type(screen.getByTestId('rev-size-input'), '1');
  await user.type(screen.getByTestId('rev-sha256-input'), 'a'.repeat(64));
}

export class FakeBackend {
  projects: Record<string, ProjectState> = {};
  approvals: Approval[] = [];
  calls: Array<{ method: string; path: string; ifMatch: string | null; user: string | null }> = [];
  private holds: Array<{ method: string; path: RegExp; take: (respond: () => Response) => Promise<Response> }> = [];

  constructor(...states: ProjectState[]) {
    for (const s of states) this.projects[s.project.id] = s;
  }

  install(): this {
    stubFetch(
      (req) => {
        const { apiPath: path, method, demoUser: user, ifMatch, body } = req;
        this.calls.push({ method, path, ifMatch, user });
        const respond = () => demoSessionResponse(req, USERS) ?? this.respond(method, path, user, ifMatch, body);

        const idx = this.holds.findIndex((h) => h.method === method && h.path.test(path));
        if (idx >= 0) {
          // Deliberately ignores abort, so the late response really reaches the completion callback.
          const [hold] = this.holds.splice(idx, 1);
          return hold.take(respond);
        }
        return respond();
      },
      { users: false },
    );
    return this;
  }

  /** Holds the next matching request until succeed()/fail() is called. */
  hold(method: string, path: RegExp): Held {
    let resolve: ((r: Response) => void) | null = null;
    let respondNow: (() => Response) | null = null;
    this.holds.push({
      method,
      path,
      take: (respond) => {
        respondNow = respond;
        return new Promise<Response>((r) => {
          resolve = r;
        });
      },
    });
    const finish = async (make: () => Response) => {
      if (!resolve) throw new Error(`held request never arrived: ${method} ${path}`);
      resolve(make());
      await settle();
    };
    return {
      arrived: () => resolve !== null,
      succeed: () => finish(() => respondNow!()),
      fail: (status, code, message, violations) => finish(() => apiError(status, code, message, violations)),
    };
  }

  writes(): Array<{ method: string; path: string; ifMatch: string | null }> {
    return this.calls.filter((c) => c.method !== 'GET').map(({ method, path, ifMatch }) => ({ method, path, ifMatch }));
  }

  private respond(method: string, path: string, login: string | null, ifMatch: string | null, body: any): Response {
    const me = USERS.find((u) => u.login === login) ?? USERS[0];
    if (path.startsWith('/dashboard?')) {
      return json({ activeCount: 0, overdueTaskCount: 0, blockingCount: 0, pendingMyCount: 0, projects: [] });
    }
    if (path === '/projects' && method === 'GET') {
      return json({ items: Object.values(this.projects).map((s) => s.project) });
    }
    if (path === '/projects' && method === 'POST') {
      const created = makeProjectState('p-new', body.name, 1);
      this.projects['p-new'] = created;
      return json(created.project, 201);
    }
    if (path.startsWith('/approvals')) return this.respondApproval(method, path, me, ifMatch, body);

    const [, , projectId, ...rest] = path.split('?')[0].split('/');
    const s = this.projects[projectId];
    if (!s) return apiError(404, 'NOT_FOUND', '없음');
    const [section, entityId, sub, subId] = rest;
    const version = () => s.project.projectVersion;

    if (method === 'GET') {
      if (!section) return json(s.project);
      if (section === 'members') return json({ projectVersion: version(), items: s.members });
      if (section === 'gates' && sub === 'pdm-targets') {
        return json({ projectVersion: version(), items: [], hasRestrictedItems: false });
      }
      if (section === 'gates') return json({ projectVersion: version(), items: s.gates });
      if (section === 'wbs') return json({ projectVersion: version(), progress: 0, tasks: s.tasks, dependencies: [] });
      if (section === 'tickets') return json({ projectVersion: version(), items: s.tickets });
      if (section === 'deliverables' && sub === 'revisions') {
        return json({ projectVersion: version(), items: s.revisions[entityId] ?? [] });
      }
      if (section === 'deliverables') return json({ projectVersion: version(), items: s.deliverables });
      return json({ projectVersion: version(), items: [] });
    }

    if (ifMatch !== `"${version()}"`) return apiError(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    s.project = { ...s.project, projectVersion: version() + 1 };
    const wrote = (result: unknown) => json({ projectId, projectVersion: version(), result });

    if (!section) {
      s.project = { ...s.project, ...body };
      return wrote(s.project);
    }
    if (section === 'members' && entityId) {
      if (method === 'DELETE') {
        s.members = s.members.filter((m) => m.userId !== entityId);
        return wrote({ deleted: true });
      }
      const u = USERS.find((x) => x.id === entityId);
      const updated: Member = {
        userId: entityId,
        displayName: u?.displayName ?? entityId,
        role: body.role,
      };
      const exists = s.members.some((m) => m.userId === entityId);
      s.members = exists
        ? s.members.map((m) => (m.userId === entityId ? updated : m))
        : [...s.members, updated];
      return wrote(updated);
    }
    if (section === 'gates' && sub === 'submit') {
      s.gates = s.gates.map((g) => (g.id === entityId ? { ...g, status: 'IN_REVIEW', activeRequestId: 'app-x' } : g));
      return wrote(makeApproval('app-x', projectId, 'u-qa', 'u-pm'));
    }
    if (section === 'deliverables' && sub === 'revisions') {
      const list = s.revisions[entityId] ?? [];
      const rev: Revision = subId
        ? { ...list[0], status: 'IN_REVIEW' }
        : ({
            id: `${entityId}-r${list.length + 1}`,
            revNo: list.length + 1,
            status: 'DRAFT',
            createdBy: 'u-pm',
            createdAt: '2026-12-22T01:00:00Z',
            ...body,
          } as Revision);
      s.revisions[entityId] = subId ? [rev, ...list.slice(1)] : [rev, ...list];
      s.deliverables = s.deliverables.map((d) =>
        d.id === entityId ? { ...d, currentRevision: rev, activeRequestId: subId ? 'app-x' : null } : d,
      );
      return wrote(subId ? makeApproval('app-x', projectId, 'u-qa', 'u-pm') : rev);
    }
    const key = section as 'deliverables' | 'tasks' | 'tickets';
    const items = s[key] as Array<{ id: string }>;
    const next = { ...(items.find((i) => i.id === entityId) ?? items[0]), ...body, id: entityId ?? `${projectId}-new` };
    (s as any)[key] = entityId ? items.map((i) => (i.id === entityId ? next : i)) : [...items, next];
    return wrote(next);
  }

  private respondApproval(method: string, path: string, me: User, ifMatch: string | null, body: any): Response {
    if (path.startsWith('/approvals?')) {
      const sent = path.includes('box=sent');
      return json({
        items: this.approvals.filter((a) =>
          sent ? a.requesterId === me.id : a.status === 'PENDING' && a.steps[0].approverId === me.id,
        ),
      });
    }
    const [, , id, action] = path.split('/');
    const found = this.approvals.find((a) => a.id === id);
    if (!found) return apiError(404, 'NOT_FOUND', '없음');
    if (found.requesterId !== me.id && found.steps[0].approverId !== me.id) {
      return apiError(403, 'FORBIDDEN', '이 결재를 볼 권한이 없습니다.');
    }
    if (method === 'GET') return json(found);
    if (ifMatch !== `"${found.projectVersion}"`) return apiError(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    const status = action === 'approve' ? 'APPROVED' : action === 'reject' ? 'REJECTED' : 'WITHDRAWN';
    const decided = {
      ...found,
      status,
      projectVersion: found.projectVersion + 1,
      steps: [{ ...found.steps[0], status: status === 'WITHDRAWN' ? 'CANCELLED' : status, comment: body.comment }],
    } as Approval;
    this.approvals = this.approvals.map((a) => (a.id === id ? decided : a));
    return json({ projectId: found.projectId, projectVersion: decided.projectVersion, result: decided });
  }
}

export interface RenderedApp {
  go: (to: string) => Promise<void>;
  path: () => string;
}

export function renderApp(initialPath: string, login = 'pm'): RenderedApp {
  let navigate!: NavigateFunction;
  let current = '';
  const Probe: React.FC = () => {
    navigate = useNavigate();
    const loc = useLocation();
    current = `${loc.pathname}${loc.search}`;
    return null;
  };
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <SessionProvider initialLogin={login}>
        <Probe />
        <AppRoutes />
      </SessionProvider>
    </MemoryRouter>,
  );
  return {
    go: async (to) => {
      await act(async () => {
        await navigate(to);
      });
    },
    path: () => current,
  };
}
