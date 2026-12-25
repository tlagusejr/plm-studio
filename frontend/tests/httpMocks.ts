import { vi } from 'vitest';
import type { User } from '../src/api/types';

export const DEFAULT_DEMO_USERS: User[] = [
  { id: 'u-pm', login: 'pm', displayName: '박피엠', systemRole: 'USER' },
  { id: 'u-engineer', login: 'engineer', displayName: '김설계', systemRole: 'USER' },
  { id: 'u-qa', login: 'qa', displayName: '이품질', systemRole: 'USER' },
  { id: 'u-director', login: 'director', displayName: '정임원', systemRole: 'USER' },
  { id: 'u-viewer', login: 'viewer', displayName: '최뷰어', systemRole: 'USER' },
];

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export interface MockViolation {
  code: string;
  message: string;
  field?: string;
  entityId?: string;
}

export function apiErrorResponse(
  status: number,
  code: string,
  message = code,
  violations: MockViolation[] = [],
  traceId = 'trace-test',
): Response {
  return jsonResponse({ code, message, traceId, violations }, status, { 'X-Trace-Id': traceId });
}

export interface MockRequest {
  url: string;
  path: string;
  pathname: string;
  /** '/api/v1' 접두를 뗀 경로와 쿼리(예: '/projects/pa'). */
  apiPath: string;
  params: URLSearchParams;
  method: string;
  headers: Headers;
  bodyText: string | null;
  body: any;
  rawBody: BodyInit | null | undefined;
  demoUser: string | null;
  ifMatch: string | null;
  signal: AbortSignal | null | undefined;
}

export type MockHandler = (req: MockRequest) => Response | Promise<Response | undefined> | undefined;

export function parseMockRequest(input: RequestInfo | URL, init?: RequestInit): MockRequest {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(url, 'http://localhost');
  const headers = new Headers(init?.headers);
  const method = (init?.method ?? 'GET').toUpperCase();
  const bodyText = typeof init?.body === 'string' ? init.body : null;
  let body: any = undefined;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
  }
  const path = parsed.pathname + parsed.search;
  return {
    url,
    path,
    pathname: parsed.pathname,
    apiPath: path.startsWith('/api/v1') ? path.slice('/api/v1'.length) : path,
    params: parsed.searchParams,
    method,
    headers,
    bodyText,
    body,
    rawBody: init?.body,
    demoUser: headers.get('X-Demo-User'),
    ifMatch: headers.get('If-Match'),
    signal: init?.signal,
  };
}

/**
 * `/api/v1/demo/users`와 `/api/v1/me`에 대한 기본 데모 사용자 응답을 만든다.
 * 해당 경로가 아니면 undefined를 돌려준다.
 */
export function demoSessionResponse(
  req: Pick<MockRequest, 'pathname' | 'demoUser'>,
  users: User[] = DEFAULT_DEMO_USERS,
  options: { defaultLogin?: string } = {},
): Response | undefined {
  if (req.pathname === '/api/v1/demo/users') {
    return jsonResponse({ items: users });
  }
  if (req.pathname === '/api/v1/me') {
    const requested = (req.demoUser ?? options.defaultLogin ?? '').toLowerCase();
    const fallbackLogin = options.defaultLogin?.toLowerCase();
    const user =
      users.find((u) => u.login.toLowerCase() === requested) ??
      (fallbackLogin ? users.find((u) => u.login.toLowerCase() === fallbackLogin) : undefined) ??
      users[0];
    return jsonResponse(user);
  }
  return undefined;
}

export interface StubFetchOptions {
  /** 기본 데모 사용자 목록. false이면 /demo/users와 /me를 가로채지 않는다. */
  users?: User[] | false;
  defaultLogin?: string;
  /** GET /api/v1/projects를 빈 목록으로 자동 응답할지 여부. */
  emptyProjects?: boolean;
  /** 핸들러가 undefined를 돌려줬을 때의 기본 응답. */
  fallback?: (req: MockRequest) => Response;
}

export function stubFetch(handler: MockHandler, options: StubFetchOptions = {}) {
  const { users = DEFAULT_DEMO_USERS, defaultLogin, emptyProjects = false, fallback } = options;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = parseMockRequest(input, init);
    if (users !== false) {
      const sessionRes = demoSessionResponse(req, users, { defaultLogin });
      if (sessionRes) return sessionRes;
    }
    if (emptyProjects && req.pathname === '/api/v1/projects' && req.method === 'GET') {
      return jsonResponse({ items: [] });
    }
    const result = await handler(req);
    if (result !== undefined) return result;
    if (fallback) return fallback(req);
    return jsonResponse({ items: [] });
  });
}
