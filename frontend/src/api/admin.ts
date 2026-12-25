import { ApiError, requestJson, type RequestContext } from './client';
import type { AdminAuditList, AdminUser, AdminUserCreate, AdminUserList, SystemRole, UserWork } from './types';

const userPath = (userId: string) => `/admin/users/${encodeURIComponent(userId)}`;

/** 관리자 API. 403은 대상과 상관없이 "지금 ADMIN이 아님"만 뜻한다. */
export const adminApi = {
  listUsers(ctx: RequestContext): Promise<AdminUserList> {
    return requestJson<AdminUserList>('/admin/users', { ctx });
  },
  createUser(payload: AdminUserCreate, ctx: RequestContext): Promise<AdminUser> {
    return requestJson<AdminUser>('/admin/users', { method: 'POST', body: payload, ctx });
  },
  putRole(userId: string, systemRole: SystemRole, version: number, ctx: RequestContext): Promise<AdminUser> {
    return requestJson<AdminUser>(`${userPath(userId)}/role`, { method: 'PUT', body: { systemRole }, ifMatchVersion: version, ctx });
  },
  putActive(userId: string, active: boolean, version: number, ctx: RequestContext): Promise<AdminUser> {
    return requestJson<AdminUser>(`${userPath(userId)}/active`, { method: 'PUT', body: { active }, ifMatchVersion: version, ctx });
  },
  getUserWork(userId: string, ctx: RequestContext): Promise<UserWork> {
    return requestJson<UserWork>(`${userPath(userId)}/work`, { ctx });
  },
  listAudit(ctx: RequestContext): Promise<AdminAuditList> {
    return requestJson<AdminAuditList>('/admin/audit', { ctx });
  },
};

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}
