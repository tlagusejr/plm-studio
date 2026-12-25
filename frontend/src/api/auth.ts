import { requestJson, type RequestContext } from './client';
import type { User } from './types';

export interface AuthModeResponse {
  demoEnabled: boolean;
  passwordLoginEnabled: boolean;
}

export interface AuthUser extends User {
  mustChangePassword?: boolean;
  authMode?: 'SESSION' | 'DEMO';
}

export interface LoginRequest {
  login: string;
  password: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface AdminPasswordResetRequest {
  newPassword: string;
}

export const authApi = {
  getMode(signal?: AbortSignal): Promise<AuthModeResponse> {
    return requestJson<AuthModeResponse>('/auth/mode', { ctx: { signal }, omitDemoUser: true });
  },
  getMe(signal?: AbortSignal): Promise<AuthUser> {
    return requestJson<AuthUser>('/auth/me', { ctx: { signal }, omitDemoUser: true });
  },
  login(payload: LoginRequest, signal?: AbortSignal): Promise<AuthUser> {
    return requestJson<AuthUser>('/auth/login', {
      method: 'POST',
      body: payload,
      ctx: { signal },
      omitDemoUser: true,
    });
  },
  logout(signal?: AbortSignal): Promise<void> {
    return requestJson<void>('/auth/logout', {
      method: 'POST',
      ctx: { signal },
      omitDemoUser: true,
    });
  },
  changePassword(payload: ChangePasswordRequest, ctx?: RequestContext): Promise<AuthUser> {
    return requestJson<AuthUser>('/auth/password', {
      method: 'PUT',
      body: payload,
      ctx,
    });
  },
  resetUserPassword(userId: string, payload: AdminPasswordResetRequest, ctx?: RequestContext): Promise<void> {
    return requestJson<void>(`/admin/users/${encodeURIComponent(userId)}/password-reset`, {
      method: 'POST',
      body: payload,
      ctx,
    });
  },
};
