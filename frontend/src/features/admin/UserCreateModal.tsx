import React, { useState } from 'react';
import { PASSWORD_POLICY_HELP, validatePasswordPolicy } from '../../api/auth';
import { ApiError } from '../../api/client';
import { SYSTEM_ROLE_LABELS } from '../../api/labels';
import type { AdminUser, AdminUserCreate, SystemRole } from '../../api/types';
import { Button, ErrorBanner, Modal } from '../../components/CarbonUI';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { AdminGrantConfirm } from './AdminGrantConfirm';

/** 서버의 login 규칙과 같다. 서버는 앞뒤 공백을 지우고 소문자로 바꿔 저장한다. */
const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const UserCreateModal: React.FC<{
  /** 비활성 login과 겹쳤는지 알려 주는 데 쓴다. */
  users: AdminUser[];
  pending: boolean;
  error: unknown;
  onCreate: (payload: AdminUserCreate) => void;
  onDismissError: () => void;
  onClose: () => void;
}> = ({ users, pending, error, onCreate, onDismissError, onClose }) => {
  const [login, setLogin] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<SystemRole>('USER');
  const [initialPassword, setInitialPassword] = useState('');
  const [grantConfirmed, setGrantConfirmed] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submittedLogin, setSubmittedLogin] = useState('');

  const inactiveOwner =
    error instanceof ApiError && error.code === 'DUPLICATE'
      ? users.find((u) => u.login === submittedLogin && !u.active)
      : undefined;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onDismissError();
    const payload: AdminUserCreate = {
      login: login.trim().toLowerCase(),
      displayName: displayName.trim(),
      systemRole: role,
      ...(initialPassword ? { initialPassword } : {}),
    };
    if (!LOGIN_PATTERN.test(payload.login)) {
      setFormError('login은 영문 소문자나 숫자로 시작하고, 영문 소문자, 숫자, . _ - 로 64자까지 쓸 수 있습니다.');
      return;
    }
    if (!payload.displayName) {
      setFormError('표시 이름을 입력하세요.');
      return;
    }
    if (initialPassword) {
      const pwError = validatePasswordPolicy(initialPassword);
      if (pwError) {
        setFormError(pwError);
        return;
      }
    }
    setFormError(null);
    setSubmittedLogin(payload.login);
    onCreate(payload);
  };

  return (
    <Modal open title="사용자 추가" subtitle="login과 표시 이름은 추가한 뒤에 바꿀 수 없습니다." onClose={onClose} testId="user-create-modal">
      <form onSubmit={submit} className="space-y-4" noValidate>
        <ErrorBanner error={formError} />
        {inactiveOwner ? (
          <ErrorBanner
            error={`비활성 사용자 ${inactiveOwner.displayName}이(가) 쓰는 login입니다. 새로 추가하지 말고 사용자 목록에서 ${inactiveOwner.login}을(를) 찾아 재활성화하세요.`}
          />
        ) : (
          <ErrorBanner error={toDisplayError(error)} onDismiss={onDismissError} />
        )}
        <div>
          <label htmlFor="admin-create-login" className="block text-xs font-semibold text-[#161616] mb-1">
            login *
          </label>
          <input
            id="admin-create-login"
            data-testid="admin-create-login"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            required
            maxLength={64}
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            className="carbon-input font-mono-num"
          />
        </div>
        <div>
          <label htmlFor="admin-create-name" className="block text-xs font-semibold text-[#161616] mb-1">
            표시 이름 *
          </label>
          <input
            id="admin-create-name"
            data-testid="admin-create-name"
            type="text"
            autoComplete="off"
            required
            maxLength={100}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="carbon-input"
          />
        </div>
        <div>
          <label htmlFor="admin-create-role" className="block text-xs font-semibold text-[#161616] mb-1">
            시스템 역할
          </label>
          <select
            id="admin-create-role"
            data-testid="admin-create-role"
            value={role}
            onChange={(e) => {
              setRole(e.target.value as SystemRole);
              setGrantConfirmed(false);
            }}
            className="carbon-input"
          >
            {(['USER', 'ADMIN'] as const).map((value) => (
              <option key={value} value={value}>
                {SYSTEM_ROLE_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="admin-create-password" className="block text-xs font-semibold text-[#161616] mb-1">
            초기 비밀번호 (선택, {PASSWORD_POLICY_HELP})
          </label>
          <input
            id="admin-create-password"
            data-testid="admin-create-password"
            type="password"
            autoComplete="new-password"
            value={initialPassword}
            onChange={(e) => setInitialPassword(e.target.value)}
            placeholder="비워 두면 비밀번호 없이 생성합니다"
            className="carbon-input"
          />
          <p className="text-[11px] text-[#525252] mt-1">
            입력하면 첫 로그인 시 비밀번호 변경 안내가 표시됩니다.
          </p>
        </div>
        {role === 'ADMIN' && <AdminGrantConfirm checked={grantConfirmed} onChange={setGrantConfirmed} />}
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="tertiary" onClick={onClose}>
            닫기
          </Button>
          <Button type="submit" data-testid="admin-create-submit" disabled={pending || (role === 'ADMIN' && !grantConfirmed)}>
            {pending ? '추가하는 중...' : '사용자 추가'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
