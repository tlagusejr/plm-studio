import { listenForClientErrors, observeApi } from '../observability/clientErrors';
import type {
  ApiErrorBody,
  Approval,
  ApprovalBox,
  ApprovalList,
  ApprovalWriteResult,
  AuditList,
  CommentRequest,
  Dashboard,
  DashboardPage,
  DeleteWriteResult,
  DeliverableCreate,
  DeliverableList,
  DeliverablePatch,
  DeliverableWriteResult,
  DependencyCreate,
  DependencyWriteResult,
  DocumentDownload,
  GateBaseline,
  GateCheck,
  GateList,
  GatePatch,
  GatePdmBaseline,
  GatePdmTargetCreate,
  GatePdmTargetList,
  GatePdmTargetWriteResult,
  GateWriteResult,
  LinkList,
  MemberList,
  MemberPut,
  MemberWriteResult,
  Project,
  ProjectCancel,
  ProjectOwnerPut,
  ProjectCreate,
  ProjectList,
  ProjectPatch,
  ProjectWriteResult,
  RejectRequest,
  RevisionCreate,
  RevisionList,
  RevisionWriteResult,
  SubmitRequest,
  TaskCreate,
  TaskPatch,
  TaskWriteResult,
  TicketCreate,
  TicketFilter,
  TicketList,
  TicketPatch,
  TicketWriteResult,
  User,
  UserList,
  Wbs,
} from './types';
import { createLinkedAbortController } from './dateUtils';

const API_BASE = '/api/v1';

type UnauthenticatedListener = (path: string) => void;
let unauthenticatedListener: UnauthenticatedListener | null = null;

/** 실로그인 모드에서 보호 API가 401을 반환할 때 세션 컨텍스트에 즉시 알린다. */
export function setUnauthenticatedListener(listener: UnauthenticatedListener | null): void {
  unauthenticatedListener = listener;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorBody['code'];
  readonly traceId: string;
  readonly violations: ApiErrorBody['violations'];

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code;
    this.traceId = body.traceId;
    this.violations = body.violations ?? [];
  }

  get isStaleVersion(): boolean {
    return this.status === 409 && this.code === 'STALE_VERSION';
  }
}

/** ApiError는 그대로, 그 밖의 오류는 원문(String(err))을 담은 ApiError로 바꾼다. 네트워크 실패는 요청 함수가 이미 ApiError로 바꿔 던진다. */
export function toApiError(err: unknown): ApiError {
  return err instanceof ApiError
    ? err
    : new ApiError(500, { code: 'INTERNAL_ERROR', message: String(err), traceId: '', violations: [] });
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export function formatIfMatch(projectVersion: number): string {
  return `"${projectVersion}"`;
}

export interface RequestContext {
  demoUser?: string | null;
  signal?: AbortSignal;
}

export const CSRF_COOKIE_NAME = 'PLM_CSRF';
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  return cookieValue(document.cookie, name);
}

function cookieValue(cookies: string, name: string): string | null {
  const prefix = `${name}=`;
  for (const part of cookies.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length);
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function buildHeaders(
  ctx: RequestContext | undefined,
  options: { method?: string; ifMatchVersion?: number; omitDemoUser?: boolean; accept?: string; contentType?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: options.accept ?? 'application/json',
  };
  if (!options.omitDemoUser && ctx?.demoUser) {
    headers['X-Demo-User'] = ctx.demoUser;
  }
  if (options.ifMatchVersion !== undefined) {
    headers['If-Match'] = formatIfMatch(options.ifMatchVersion);
  }
  if (options.contentType) {
    headers['Content-Type'] = options.contentType;
  }
  const method = (options.method ?? 'GET').toUpperCase();
  if (MUTATING_METHODS.has(method)) {
    const csrfToken = readCookie(CSRF_COOKIE_NAME);
    if (csrfToken) {
      headers['X-CSRF-Token'] = csrfToken;
    }
  }
  return headers;
}

/** 인증 헤더만 공유한다. 보고에 대한 401과 네트워크 실패는 업무 API 처리로 들어가지 않는다. */
export function startClientErrorReporting(ctx: RequestContext) {
  const { signal } = ctx;
  let csrf: string | null;
  let initialDemoUser: RequestContext['demoUser'];
  try {
    initialDemoUser = ctx.demoUser;
    csrf = cookieValue(document.cookie, CSRF_COOKIE_NAME);
  } catch {
    // 쿠키 접근이 차단된 경우 업무 화면은 유지하고 수집만 시작하지 않는다.
    return;
  }
  if ((!initialDemoUser && !csrf) || signal?.aborted) return;

  function prepare() {
    // 한 번 읽은 값으로 로그인 세대를 대조하고 같은 값만 보고 헤더에 넣는다.
    const current = cookieValue(document.cookie, CSRF_COOKIE_NAME);
    const demoUser = ctx.demoUser;
    if (current !== csrf || demoUser !== initialDemoUser) return;
    const headers = buildHeaders({ demoUser }, { contentType: 'application/json' });
    if (current) headers['X-CSRF-Token'] = current;
    return async (body: string) => {
      await fetch(`${API_BASE}/client-errors`, {
        method: 'POST', body, headers, credentials: 'same-origin', mode: 'same-origin',
        redirect: 'error', referrerPolicy: 'no-referrer', signal,
      });
    };
  }

  return listenForClientErrors({ prepare }, (reason) => reason instanceof ApiError || isAbortError(reason), signal);
}

type ApiObserver = ReturnType<typeof observeApi>;

/** 응답을 받지 못했거나 받다가 끊기면 브라우저가 던지는 TypeError를 이해할 수 있는 문구로 바꾼다. 취소 같은 다른 오류는 그대로 던진다. */
async function explainNetworkFailure<T>(work: Promise<T>, observe?: ApiObserver): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    observe?.(0, '');
    throw new ApiError(0, {
      code: 'INTERNAL_ERROR',
      message: '서버와 연결하지 못했거나 연결이 끊겼습니다. 네트워크를 확인한 뒤 다시 시도하세요.',
      traceId: '',
      violations: [],
    });
  }
}

async function parseJsonOrThrow<T>(res: Response, path: string, observe: ApiObserver, endsSession: () => boolean = () => true): Promise<T> {
  const text = await explainNetworkFailure(res.text(), observe);
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!res.ok) {
    const trace = parsed && typeof parsed === 'object' && 'traceId' in parsed ? parsed.traceId : null;
    observe?.(res.status, res.headers.get('X-Trace-Id') ?? (typeof trace === 'string' ? trace : ''));
    if (res.status === 401 && path !== '/auth/login' && path !== '/auth/logout' && endsSession()) {
      unauthenticatedListener?.(path);
    }
    if (parsed && typeof parsed === 'object' && 'code' in parsed && 'message' in parsed) {
      const errBody = parsed as ApiErrorBody;
      throw new ApiError(res.status, {
        code: errBody.code,
        message: errBody.message,
        traceId: errBody.traceId ?? res.headers.get('X-Trace-Id') ?? '',
        violations: Array.isArray(errBody.violations) ? errBody.violations : [],
      });
    }
    throw new ApiError(res.status, {
      code: res.status === 404 ? 'NOT_FOUND' : res.status === 401 ? 'UNAUTHENTICATED' : res.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
      message: `요청 처리 중 오류가 발생했습니다. (HTTP ${res.status})`,
      traceId: res.headers.get('X-Trace-Id') ?? '',
      violations: [],
    });
  }

  return parsed as T;
}

export async function requestJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    ifMatchVersion?: number;
    ctx?: RequestContext;
    omitDemoUser?: boolean;
  } = {},
): Promise<T> {
  const { method = 'GET', body, ifMatchVersion, ctx, omitDemoUser = false } = options;
  const headers = buildHeaders(ctx, {
    method,
    ifMatchVersion,
    omitDemoUser,
    contentType: body !== undefined ? 'application/json' : undefined,
  });

  const observe = observeApi(ctx?.signal);
  const res = await explainNetworkFailure(
    fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      signal: ctx?.signal,
    }),
    observe,
  );
  return parseJsonOrThrow<T>(res, path, observe);
}

/**
 * 알림 전용 요청. 화면에 보이는 사용자의 ID를 함께 보내, 다른 탭에서 계정이 바뀌었으면 서버가 읽거나 바꾸지 않고 401로 끝내게 한다.
 */
function fetchNotifications(path: string, userId: string, ctx: RequestContext, method: 'GET' | 'POST', observe: ApiObserver): Promise<Response> {
  return explainNetworkFailure(
    fetch(`${API_BASE}${path}`, {
      method,
      headers: { ...buildHeaders(ctx, { method }), 'X-Expected-User-Id': userId },
      credentials: 'same-origin',
      signal: ctx.signal,
    }),
    observe,
  );
}

/** 알림 API가 성공 상태를 보냈지만 계약과 맞지 않아 확인에 쓸 수 없다. */
export class InvalidNotificationResponse extends Error {}

/** 목록과 읽음 처리. 401은 다른 보호 API처럼 바로 만료로 처리한다. */
export async function requestNotifications<T>(path: string, userId: string, ctx: RequestContext, method: 'GET' | 'POST' = 'GET'): Promise<T> {
  const observe = observeApi(ctx.signal);
  const res = await fetchNotifications(path, userId, ctx, method, observe);
  if (res.ok && res.status !== (method === 'POST' ? 204 : 200)) throw new InvalidNotificationResponse();
  return parseJsonOrThrow<T>(res, path, observe, () => !ctx.signal?.aborted);
}

const UNREAD_COUNT_PATH = '/notifications/unread-count';
const SESSION_CHECK_TIMEOUT_MS = 10_000;

/** 로그인 세션이 아직 그 사용자의 것인지 /auth/me로 한 번 확인한다. 응답이 없거나 실패하면 확인하지 못한 것으로 본다. */
async function isSessionOf(userId: string, signal: AbortSignal | undefined): Promise<boolean> {
  const { controller, cleanup } = createLinkedAbortController(signal);
  const timer = setTimeout(() => controller.abort(), SESSION_CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}/auth/me`, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
    });
    return res.ok && ((await res.json()) as { id?: unknown } | null)?.id === userId;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

/**
 * 안 읽은 알림 수(GET) 전용 요청. 화면이 스스로 부르는 보조 조회라, 401이어도 세션이 [userId]의 것으로 확인되면 로그아웃시키지 않는다.
 *
 * 세션이 끝났거나 확인하지 못하면 다른 보호 API의 401처럼 만료로 처리한다. 그사이 취소됐거나 사용자가 바뀌었으면 알리지 않는다.
 */
export async function requestUnreadCount<T>(userId: string, ctx: RequestContext): Promise<T> {
  const observe = observeApi(ctx.signal);
  const res = await fetchNotifications(UNREAD_COUNT_PATH, userId, ctx, 'GET', observe);
  if (res.ok && res.status !== 200) throw new InvalidNotificationResponse();
  // 데모 사용자에게는 끝낼 로그인 세션이 없다.
  const confirmed = res.status === 401 && !ctx.demoUser && !ctx.signal?.aborted && (await isSessionOf(userId, ctx.signal));
  return parseJsonOrThrow<T>(res, UNREAD_COUNT_PATH, observe, () => !confirmed && !ctx.signal?.aborted);
}

/** multipart/form-data 요청. Content-Type은 브라우저가 boundary와 함께 설정한다. */
export async function requestForm<T>(
  path: string,
  formData: FormData,
  options: {
    method?: string;
    ifMatchVersion?: number;
    ctx?: RequestContext;
  } = {},
): Promise<T> {
  const { method = 'POST', ifMatchVersion, ctx } = options;
  const headers = buildHeaders(ctx, { method, ifMatchVersion });
  const observe = observeApi(ctx?.signal);
  const res = await explainNetworkFailure(
    fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: formData,
      credentials: 'same-origin',
      signal: ctx?.signal,
    }),
    observe,
  );
  return parseJsonOrThrow<T>(res, path, observe);
}

/** 파일 본문 응답(기본 application/octet-stream). 오류는 다른 요청과 같은 ApiError로 던진다. */
export async function requestBlob(
  path: string,
  options: { ctx?: RequestContext; ifMatchVersion?: number; accept?: string } = {},
): Promise<DocumentDownload> {
  const { ctx, ifMatchVersion, accept = 'application/octet-stream' } = options;
  const headers = buildHeaders(ctx, { method: 'GET', ifMatchVersion, accept });
  const observe = observeApi(ctx?.signal);
  const res = await explainNetworkFailure(
    fetch(`${API_BASE}${path}`, {
      method: 'GET',
      headers,
      credentials: 'same-origin',
      signal: ctx?.signal,
    }),
    observe,
  );
  if (!res.ok) {
    // 오류 본문은 JSON(Error)이므로 공통 파서로 상태와 traceId를 보존한다.
    await parseJsonOrThrow<unknown>(res, path, observe);
    throw new ApiError(res.status, {
      code: 'INTERNAL_ERROR',
      message: `다운로드에 실패했습니다. (HTTP ${res.status})`,
      traceId: res.headers.get('X-Trace-Id') ?? '',
      violations: [],
    });
  }
  const disposition = res.headers.get('Content-Disposition');
  const fileName = disposition ? parseDispositionFileName(disposition) : null;
  return {
    blob: await explainNetworkFailure(res.blob(), observe),
    fileName,
    contentType: res.headers.get('Content-Type'),
  };
}

export function parseDispositionFileName(disposition: string): string | null {
  const utf8 = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to plain filename
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  return plain?.[1]?.trim() ?? null;
}

/** 대시보드 프로젝트 표의 쪽 크기. 서버 상한은 200이다. */
const DASHBOARD_PAGE_SIZE = 50;

export const plmApi = {
  // Common (3)
  listDemoUsers(signal?: AbortSignal): Promise<UserList> {
    return requestJson<UserList>('/demo/users', { ctx: { signal }, omitDemoUser: true });
  },
  getMe(ctx: RequestContext): Promise<User> {
    return requestJson<User>('/me', { ctx });
  },
  getDashboard(ctx: RequestContext): Promise<Dashboard> {
    return requestJson<Dashboard>('/dashboard', { ctx });
  },
  /** page를 모르는 이전 서버는 전체를 돌려준다. 자르지 않고 전체를 담은 한 쪽으로 본다. */
  async getDashboardPage(page: number, ctx: RequestContext): Promise<DashboardPage> {
    const data = await requestJson<Dashboard & Partial<DashboardPage>>(`/dashboard?page=${page}&size=${DASHBOARD_PAGE_SIZE}`, { ctx });
    if (data.totalPages !== undefined) return data as DashboardPage;
    const { projects } = data;
    return {
      ...data,
      page: 0,
      size: Math.max(projects.length, 1),
      totalProjects: projects.length,
      totalPages: projects.length > 0 ? 1 : 0,
      firstOverdueProjectId: projects.find((p) => p.overdueTaskCount > 0)?.id ?? null,
      firstBlockingProjectId: projects.find((p) => p.blockingCount > 0)?.id ?? null,
    };
  },

  // Projects & Members (8)
  listProjects(ctx: RequestContext): Promise<ProjectList> {
    return requestJson<ProjectList>('/projects', { ctx });
  },
  createProject(payload: ProjectCreate, ctx: RequestContext): Promise<Project> {
    return requestJson<Project>('/projects', { method: 'POST', body: payload, ctx });
  },
  getProject(projectId: string, ctx: RequestContext): Promise<Project> {
    return requestJson<Project>(`/projects/${encodeURIComponent(projectId)}`, { ctx });
  },
  updateProject(projectId: string, payload: ProjectPatch, version: number, ctx: RequestContext): Promise<ProjectWriteResult> {
    return requestJson<ProjectWriteResult>(`/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  cancelProject(projectId: string, payload: ProjectCancel, version: number, ctx: RequestContext): Promise<ProjectWriteResult> {
    return requestJson<ProjectWriteResult>(`/projects/${encodeURIComponent(projectId)}/cancel`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  putProjectOwner(projectId: string, payload: ProjectOwnerPut, version: number, ctx: RequestContext): Promise<ProjectWriteResult> {
    return requestJson<ProjectWriteResult>(`/projects/${encodeURIComponent(projectId)}/owner`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  listMembers(projectId: string, ctx: RequestContext): Promise<MemberList> {
    return requestJson<MemberList>(`/projects/${encodeURIComponent(projectId)}/members`, { ctx });
  },
  putMember(projectId: string, userId: string, payload: MemberPut, version: number, ctx: RequestContext): Promise<MemberWriteResult> {
    return requestJson<MemberWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'PUT',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },
  deleteMember(projectId: string, userId: string, version: number, ctx: RequestContext): Promise<DeleteWriteResult> {
    return requestJson<DeleteWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
        ifMatchVersion: version,
        ctx,
      },
    );
  },

  // Gates (7)
  listGates(projectId: string, ctx: RequestContext): Promise<GateList> {
    return requestJson<GateList>(`/projects/${encodeURIComponent(projectId)}/gates`, { ctx });
  },
  updateGate(projectId: string, gateId: string, payload: GatePatch, version: number, ctx: RequestContext): Promise<GateWriteResult> {
    return requestJson<GateWriteResult>(`/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}`, {
      method: 'PATCH',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  checkGate(projectId: string, gateId: string, ctx: RequestContext): Promise<GateCheck> {
    return requestJson<GateCheck>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/check`,
      { ctx },
    );
  },
  getGateBaseline(projectId: string, gateId: string, ctx: RequestContext): Promise<GateBaseline | GatePdmBaseline> {
    return requestJson<GateBaseline | GatePdmBaseline>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/baseline`,
      { ctx },
    );
  },
  listGatePdmTargets(projectId: string, gateId: string, ctx: RequestContext): Promise<GatePdmTargetList> {
    return requestJson<GatePdmTargetList>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/pdm-targets`,
      { ctx },
    );
  },
  addGatePdmTarget(
    projectId: string,
    gateId: string,
    payload: GatePdmTargetCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<GatePdmTargetWriteResult> {
    return requestJson<GatePdmTargetWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/pdm-targets`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  deleteGatePdmTarget(
    projectId: string,
    gateId: string,
    targetId: string,
    version: number,
    ctx: RequestContext,
  ): Promise<DeleteWriteResult> {
    return requestJson<DeleteWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/pdm-targets/${encodeURIComponent(targetId)}`,
      { method: 'DELETE', ifMatchVersion: version, ctx },
    );
  },
  submitGate(projectId: string, gateId: string, payload: SubmitRequest, version: number, ctx: RequestContext): Promise<ApprovalWriteResult> {
    return requestJson<ApprovalWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/submit`,
      {
        method: 'POST',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },

  // WBS & Dependencies (6)
  getWbs(projectId: string, ctx: RequestContext): Promise<Wbs> {
    return requestJson<Wbs>(`/projects/${encodeURIComponent(projectId)}/wbs`, { ctx });
  },
  createTask(projectId: string, payload: TaskCreate, version: number, ctx: RequestContext): Promise<TaskWriteResult> {
    return requestJson<TaskWriteResult>(`/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  updateTask(projectId: string, taskId: string, payload: TaskPatch, version: number, ctx: RequestContext): Promise<TaskWriteResult> {
    return requestJson<TaskWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        method: 'PATCH',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },
  deleteTask(projectId: string, taskId: string, version: number, ctx: RequestContext): Promise<DeleteWriteResult> {
    return requestJson<DeleteWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      {
        method: 'DELETE',
        ifMatchVersion: version,
        ctx,
      },
    );
  },
  createDependency(projectId: string, payload: DependencyCreate, version: number, ctx: RequestContext): Promise<DependencyWriteResult> {
    return requestJson<DependencyWriteResult>(`/projects/${encodeURIComponent(projectId)}/dependencies`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  deleteDependency(projectId: string, dependencyId: string, version: number, ctx: RequestContext): Promise<DeleteWriteResult> {
    return requestJson<DeleteWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/dependencies/${encodeURIComponent(dependencyId)}`,
      {
        method: 'DELETE',
        ifMatchVersion: version,
        ctx,
      },
    );
  },

  // Deliverables & Revisions (6)
  listDeliverables(projectId: string, ctx: RequestContext): Promise<DeliverableList> {
    return requestJson<DeliverableList>(`/projects/${encodeURIComponent(projectId)}/deliverables`, { ctx });
  },
  createDeliverable(projectId: string, payload: DeliverableCreate, version: number, ctx: RequestContext): Promise<DeliverableWriteResult> {
    return requestJson<DeliverableWriteResult>(`/projects/${encodeURIComponent(projectId)}/deliverables`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  updateDeliverable(
    projectId: string,
    deliverableId: string,
    payload: DeliverablePatch,
    version: number,
    ctx: RequestContext,
  ): Promise<DeliverableWriteResult> {
    return requestJson<DeliverableWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/deliverables/${encodeURIComponent(deliverableId)}`,
      {
        method: 'PATCH',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },
  listRevisions(projectId: string, deliverableId: string, ctx: RequestContext): Promise<RevisionList> {
    return requestJson<RevisionList>(
      `/projects/${encodeURIComponent(projectId)}/deliverables/${encodeURIComponent(deliverableId)}/revisions`,
      { ctx },
    );
  },
  createRevision(
    projectId: string,
    deliverableId: string,
    payload: RevisionCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<RevisionWriteResult> {
    return requestJson<RevisionWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/deliverables/${encodeURIComponent(deliverableId)}/revisions`,
      {
        method: 'POST',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },
  submitRevision(
    projectId: string,
    deliverableId: string,
    revisionId: string,
    payload: SubmitRequest,
    version: number,
    ctx: RequestContext,
  ): Promise<ApprovalWriteResult> {
    return requestJson<ApprovalWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/deliverables/${encodeURIComponent(deliverableId)}/revisions/${encodeURIComponent(revisionId)}/submit`,
      {
        method: 'POST',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },

  // Approvals (5)
  listApprovals(box: ApprovalBox, ctx: RequestContext): Promise<ApprovalList> {
    return requestJson<ApprovalList>(`/approvals?box=${encodeURIComponent(box)}`, { ctx });
  },
  getApproval(approvalId: string, ctx: RequestContext): Promise<Approval> {
    return requestJson<Approval>(`/approvals/${encodeURIComponent(approvalId)}`, { ctx });
  },
  approveApproval(approvalId: string, payload: CommentRequest | undefined, version: number, ctx: RequestContext): Promise<ApprovalWriteResult> {
    return requestJson<ApprovalWriteResult>(`/approvals/${encodeURIComponent(approvalId)}/approve`, {
      method: 'POST',
      body: payload ?? {},
      ifMatchVersion: version,
      ctx,
    });
  },
  rejectApproval(approvalId: string, payload: RejectRequest, version: number, ctx: RequestContext): Promise<ApprovalWriteResult> {
    return requestJson<ApprovalWriteResult>(`/approvals/${encodeURIComponent(approvalId)}/reject`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  withdrawApproval(approvalId: string, payload: CommentRequest | undefined, version: number, ctx: RequestContext): Promise<ApprovalWriteResult> {
    return requestJson<ApprovalWriteResult>(`/approvals/${encodeURIComponent(approvalId)}/withdraw`, {
      method: 'POST',
      body: payload ?? {},
      ifMatchVersion: version,
      ctx,
    });
  },

  // Tickets (3)
  listTickets(projectId: string, filter: TicketFilter | undefined, ctx: RequestContext): Promise<TicketList> {
    const params = new URLSearchParams();
    if (filter?.kind) params.set('kind', filter.kind);
    if (filter?.status) params.set('status', filter.status);
    if (filter?.gateId) params.set('gateId', filter.gateId);
    if (filter?.blocking !== undefined) params.set('blocking', String(filter.blocking));
    const qs = params.toString();
    return requestJson<TicketList>(`/projects/${encodeURIComponent(projectId)}/tickets${qs ? `?${qs}` : ''}`, { ctx });
  },
  createTicket(projectId: string, payload: TicketCreate, version: number, ctx: RequestContext): Promise<TicketWriteResult> {
    return requestJson<TicketWriteResult>(`/projects/${encodeURIComponent(projectId)}/tickets`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  updateTicket(projectId: string, ticketId: string, payload: TicketPatch, version: number, ctx: RequestContext): Promise<TicketWriteResult> {
    return requestJson<TicketWriteResult>(
      `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`,
      {
        method: 'PATCH',
        body: payload,
        ifMatchVersion: version,
        ctx,
      },
    );
  },

  // Trace: Audit & Links (2)
  listAudit(projectId: string, ctx: RequestContext): Promise<AuditList> {
    return requestJson<AuditList>(`/projects/${encodeURIComponent(projectId)}/audit`, { ctx });
  },
  listLinks(projectId: string, ctx: RequestContext): Promise<LinkList> {
    return requestJson<LinkList>(`/projects/${encodeURIComponent(projectId)}/links`, { ctx });
  },
};
