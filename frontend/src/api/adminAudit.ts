import { requestBlob, requestJson, type RequestContext } from './client';
import type { ArtifactRef, DocumentDownload } from './types';

export const AUDIT_MODULES = ['CORE', 'PMS', 'PDM'] as const;
export type AuditModule = (typeof AUDIT_MODULES)[number];
export const AUDIT_DEFAULT_LIMIT = 200;
export const AUDIT_MAX_LIMIT = 1000;

/** 서버에 보내는 조건. 없는 조건은 빈 문자열이다. from·to는 UTC ISO-8601이다. */
export interface AuditSearchFilter {
  actorId: string;
  module: AuditModule | '';
  action: string;
  traceId: string;
  from: string;
  to: string;
  limit: string;
}

export interface AuditSearchItem {
  id: string;
  actorId: string;
  action: string;
  scopeModule: AuditModule;
  scopeId: string;
  subjectRef: ArtifactRef;
  beforeState: string | null;
  afterState: string | null;
  occurredAt: string;
  traceId: string | null;
}

export interface AuditSearchResult {
  items: AuditSearchItem[];
  limit: number;
}

export type PermissionDecision = 'ALLOW' | 'CONDITIONAL' | 'DENY';

export interface PermissionTable {
  key: string;
  title: string;
  roles: string[];
  rows: Array<{
    key: string;
    action: string;
    basis: string;
    cells: Array<{ role: string; decision: PermissionDecision; condition: string | null }>;
  }>;
}

export interface PermissionMatrix {
  tables: PermissionTable[];
}

function withFilter(path: string, filter: AuditSearchFilter): string {
  const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== ''));
  return `${path}?${query}`;
}

/** 관리자 전용 조회. 403은 다른 관리자 API와 같이 "지금 ADMIN이 아님"이다. */
export const adminAuditApi = {
  search(filter: AuditSearchFilter, ctx: RequestContext): Promise<AuditSearchResult> {
    return requestJson<AuditSearchResult>(withFilter('/admin/audit/search', filter), { ctx });
  },
  exportCsv(filter: AuditSearchFilter, ctx: RequestContext): Promise<DocumentDownload> {
    return requestBlob(withFilter('/admin/audit/export.csv', filter), { ctx, accept: 'text/csv' });
  },
  permissions(ctx: RequestContext): Promise<PermissionMatrix> {
    return requestJson<PermissionMatrix>('/admin/permissions/matrix', { ctx });
  },
};
