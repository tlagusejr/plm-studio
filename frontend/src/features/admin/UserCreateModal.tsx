import React, { useLayoutEffect, useRef, useState } from 'react';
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
  demoAvailable: boolean;
  pending: boolean;
  error: unknown;
  onCreate: (payload: AdminUserCreate) => void;
  onDismissError: () => void;
  onClose: () => void;
}> = ({ users, demoAvailable, pending, error, onCreate, onDismissError, onClose }) => {
  const [login, setLogin] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<SystemRole>('USER');
  const [initialPassword, setInitialPassword] = useState('');
  const [grantConfirmed, setGrantConfirmed] = useState(false);
  // 같은 문구로 다시 실패한 제출도 별개의 오류다.
  const [formError, setFormError] = useState<{ message: string } | null>(null);
  const [submittedLogin, setSubmittedLogin] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const movedWhilePending = useRef(false);

  useLayoutEffect(() => {
    if ((!formError && !error) || movedWhilePending.current || !document.hasFocus()) return;
    const form = formRef.current;
    const alert = form?.querySelector<HTMLElement>('[role="alert"]');
    if (!form || !alert || form.closest('[inert]')) return;
    // 저장 중 제출 버튼이 비활성화되면 초점이 body로 돌아갈 수 있다.
    if (document.activeElement !== document.body && !form.contains(document.activeElement)) return;
    alert.tabIndex = -1;
    alert.focus({ preventScroll: true });
    alert.scrollIntoView?.({ block: 'center' });
  }, [formError, error]);

  const inactiveOwner =
    error instanceof ApiError && error.code === 'DUPLICATE'
      ? users.find((u) => u.login === submittedLogin && !u.active)
      : undefined;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    movedWhilePending.current = false;
    onDismissError();
    const payload: AdminUserCreate = {
      login: login.trim().toLowerCase(),
      displayName: displayName.trim(),
      systemRole: role,
      ...(initialPassword ? { initialPassword } : {}),
    };
    if (!LOGIN_PATTERN.test(payload.login)) {
      setFormError({ message: 'login은 영문 소문자나 숫자로 시작하고, 영문 소문자, 숫자, . _ - 로 64자까지 쓸 수 있습니다.' });
      return;
    }
    if (!payload.displayName) {
      setFormError({ message: '표시 이름을 입력하세요.' });
      return;
    }
    if (initialPassword) {
      const pwError = validatePasswordPolicy(initialPassword);
      if (pwError) {
        setFormError({ message: pwError });
        return;
      }
    }
    setFormError(null);
    setSubmittedLogin(payload.login);
    onCreate(payload);
  };

  return (
    <Modal open title="사용자 추가" subtitle="login과 표시 이름은 추가한 뒤에 바꿀 수 없습니다." onClose={onClose} testId="user-create-modal">
      <form
        ref={formRef}
        onSubmit={submit}
        onFocusCapture={() => { if (pending) movedWhilePending.current = true; }}
        className="space-y-4"
        noValidate
      >
        <ErrorBanner error={formError?.message ?? null} />
        {inactiveOwner ? (
          <ErrorBanner
            error={`비활성 사용자 ${inactiveOwner.displayName}이(가) 쓰는 login입니다. 새로 추가하지 말고 사용자 목록에서 ${inactiveOwner.login}을(를) 찾아 재활성화하세요.`}
          />
        ) : (
          <ErrorBanner error={toDisplayError(error)} onDismiss={onDismissError} />
        )}
        <div>
          <label htmlFor="admin-create-login" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <label htmlFor="admin-create-name" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <label htmlFor="admin-create-role" className="block text-xs font-semibold text-carbon-ink mb-1">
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
          <label htmlFor="admin-create-password" className="block text-xs font-semibold text-carbon-ink mb-1">
            초기 비밀번호 (선택, {PASSWORD_POLICY_HELP})
          </label>
          <input
            id="admin-create-password"
            data-testid="admin-create-password"
            type="password"
            autoComplete="new-password"
            value={initialPassword}
            onChange={(e) => setInitialPassword(e.target.value)}
            aria-describedby="admin-create-password-help"
            disabled={pending}
            className="carbon-input"
          />
          <div id="admin-create-password-help" className="mt-2 space-y-1 text-xs leading-5 text-carbon-ink-muted">
            <p>계정만 먼저 만들려면 비워 두세요. 관리자가 사용자 목록에서 ‘비밀번호 초기화’로 설정하기 전까지는 비밀번호로 로그인할 수 없습니다.</p>
            <p>지금 설정하면 첫 로그인 때 사용자가 직접 비밀번호를 변경하도록 안내합니다.</p>
            {demoAvailable && <p>데모 모드에서는 비밀번호 없이 사용자를 전환할 수 있습니다.</p>}
          </div>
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
