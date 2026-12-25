import { requestJson, type RequestContext } from './client';
import type { User, UserList } from './types';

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

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_UTF8_BYTES = 72;
export const PASSWORD_POLICY_HELP = '영문과 숫자를 포함한 8~72바이트';

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** 클라이언트 측 비밀번호 정책 확인(서버 PasswordHasher.validatePolicy와 동일 기준). */
export function validatePasswordPolicy(password: string): string | null {
  if (!password.trim()) {
    return '비밀번호를 입력하세요.';
  }
  const bytes = utf8ByteLength(password);
  if (password.length < PASSWORD_MIN_LENGTH || bytes > PASSWORD_MAX_UTF8_BYTES) {
    return '비밀번호는 영문과 숫자를 포함한 8~72바이트여야 합니다.';
  }
  const hasLetter = /[A-Za-z]/.test(password);
  const hasDigit = /[0-9]/.test(password);
  if (!hasLetter || !hasDigit) {
    return '비밀번호는 영문과 숫자를 포함한 8~72바이트여야 합니다.';
  }
  return null;
}

export const authApi = {
  getMode(signal?: AbortSignal): Promise<AuthModeResponse> {
    return requestJson<AuthModeResponse>('/auth/mode', { ctx: { signal }, omitDemoUser: true });
  },
  getMe(signal?: AbortSignal): Promise<AuthUser> {
    return requestJson<AuthUser>('/auth/me', { ctx: { signal }, omitDemoUser: true });
  },
  listUsers(signal?: AbortSignal): Promise<UserList> {
    return requestJson<UserList>('/auth/users', { ctx: { signal }, omitDemoUser: true });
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
