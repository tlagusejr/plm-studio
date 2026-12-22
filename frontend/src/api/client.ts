import type {
  ApiErrorBody,
  Approval,
  ApprovalBox,
  ApprovalList,
  ApprovalWriteResult,
  AuditList,
  CommentRequest,
  Dashboard,
  DeleteWriteResult,
  DeliverableCreate,
  DeliverableList,
  DeliverablePatch,
  DeliverableWriteResult,
  DependencyCreate,
  DependencyWriteResult,
  GateCheck,
  GateList,
  LinkList,
  MemberList,
  MemberPut,
  MemberWriteResult,
  Project,
  ProjectCancel,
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

const API_BASE = '/api/v1';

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

async function requestJson<T>(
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
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (!omitDemoUser && ctx?.demoUser) {
    headers['X-Demo-User'] = ctx.demoUser;
  }
  if (ifMatchVersion !== undefined) {
    headers['If-Match'] = formatIfMatch(ifMatchVersion);
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: ctx?.signal,
  });

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!res.ok) {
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

  // Gates (3)
  listGates(projectId: string, ctx: RequestContext): Promise<GateList> {
    return requestJson<GateList>(`/projects/${encodeURIComponent(projectId)}/gates`, { ctx });
  },
  checkGate(projectId: string, gateId: string, ctx: RequestContext): Promise<GateCheck> {
    return requestJson<GateCheck>(
      `/projects/${encodeURIComponent(projectId)}/gates/${encodeURIComponent(gateId)}/check`,
      { ctx },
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
