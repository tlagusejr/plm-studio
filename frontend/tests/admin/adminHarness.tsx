import { vi } from 'vitest';
import type { AdminUser, Audit, UserWork } from '../../src/api/types';
import { settle } from '../lateWriteHarness';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
export const apiError = (status: number, code: string, message = code) =>
  json({ code, message, traceId: 'trace-admin', violations: [] }, status);

export function adminUser(login: string, over: Partial<AdminUser> = {}): AdminUser {
  return { id: `id-${login}`, login, displayName: `이름 ${login}`, systemRole: 'USER', active: true, version: 0, ...over };
}

export interface AdminCall {
  method: string;
  path: string;
  user: string | null;
  ifMatch: string | null;
  body: any;
}

/** #107의 공통 계약대로 답하는 서버 대역. 요청을 붙잡아 두었다가 늦게 답하게 할 수 있다. */
export class FakeAdminServer {
  users: AdminUser[] = [
    adminUser('admin', { systemRole: 'ADMIN' }),
    adminUser('admin2', { systemRole: 'ADMIN' }),
    adminUser('kim'),
    adminUser('old', { active: false, version: 3 }),
    adminUser('pm'),
  ];
  work: Record<string, UserWork['groups']> = {};
  audit: Audit[] = [];
  calls: AdminCall[] = [];
  private overrides: Array<{ method: string; path: RegExp; take: (respond: () => Response) => Promise<Response> }> = [];

  install(): this {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const path = String(input).replace('/api/v1', '');
      const headers = new Headers(init?.headers);
      const call: AdminCall = {
        method: init?.method ?? 'GET',
        path,
        user: headers.get('X-Demo-User'),
        ifMatch: headers.get('If-Match'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      this.calls.push(call);
      const index = this.overrides.findIndex((o) => o.method === call.method && o.path.test(path));
      if (index >= 0) return this.overrides.splice(index, 1)[0].take(() => this.respond(call));
      return Promise.resolve(this.respond(call));
    });
    return this;
  }

  /** 다음 요청 한 번을 실패로 답한다. */
  failNext(method: string, path: RegExp, status: number, code: string): void {
    this.overrides.push({ method, path, take: () => Promise.resolve(apiError(status, code)) });
  }

  /** 다음 요청을 release()까지 붙잡는다. 취소 신호를 무시하므로 늦은 응답이 실제로 화면까지 간다. frozen이면 요청이 온 때의 값으로 답한다. */
  hold(method: string, path: RegExp, { frozen = false } = {}) {
    let finish: (() => void) | null = null;
    this.overrides.push({
      method,
      path,
      take: (respond) => {
        const early = frozen ? respond() : null;
        return new Promise((resolve) => (finish = () => resolve(early ?? respond())));
      },
    });
    return {
      arrived: () => finish !== null,
      release: async () => {
        if (!finish) throw new Error(`붙잡은 요청이 오지 않았다: ${method} ${path}`);
        finish();
        await settle();
      },
    };
  }

  adminCalls = () => this.calls.filter((c) => c.path.startsWith('/admin'));
  writes = () => this.calls.filter((c) => c.method !== 'GET');
  find = (login: string) => this.users.find((u) => u.login === login)!;
  change(login: string, over: Partial<AdminUser>): AdminUser {
    const next = { ...this.find(login), ...over, version: this.find(login).version + 1 };
    this.users = this.users.map((u) => (u.login === login ? next : u));
    return next;
  }

  private respond({ method, path, user, ifMatch, body }: AdminCall): Response {
    const view = ({ id, login, displayName, systemRole }: AdminUser) => ({ id, login, displayName, systemRole });
    if (path === '/demo/users') {
      return json({ items: this.users.filter((u) => u.active).map(view), inactiveItems: this.users.filter((u) => !u.active).map(view) });
    }
    const me = this.users.find((u) => u.login === user && u.active);
    if (!me) return apiError(401, 'UNAUTHENTICATED');
    if (path === '/me') return json(view(me));
    if (!path.startsWith('/admin')) return json({ items: [], projects: [] });
    if (me.systemRole !== 'ADMIN') return apiError(403, 'FORBIDDEN', '권한이 없습니다.');
    if (path === '/admin/audit') return json({ items: this.audit });
    if (path === '/admin/users' && method === 'GET') return json({ items: this.users });
    if (path === '/admin/users') {
      if (this.users.some((u) => u.login === body.login)) return apiError(409, 'DUPLICATE', '이미 사용 중인 login입니다.');
      const created = adminUser(body.login, body);
      this.users = [...this.users, created].sort((a, b) => (a.login < b.login ? -1 : 1));
      return json(created, 201);
    }
    const [, , , id, action] = path.split('/');
    const target = this.users.find((u) => u.id === id);
    if (!target) return apiError(404, 'NOT_FOUND');
    if (action === 'work') return json({ userId: id, groups: this.work[target.login] ?? [] });
    if (ifMatch !== `"${target.version}"`) return apiError(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    return json(this.change(target.login, body));
  }
}
