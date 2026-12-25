import React, { useEffect, useState } from 'react';
import { authApi, PASSWORD_POLICY_HELP, validatePasswordPolicy } from '../../api/auth';
import { ApiError, toApiError } from '../../api/client';
import { Button, ErrorBanner, Modal } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';

export const ChangePasswordModal: React.FC<{
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}> = ({ open, onClose, onChanged }) => {
  const { getRequestContext, markPasswordChanged } = useSession();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(null);

  useEffect(() => {
    if (open) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPassword) {
      setError('현재 비밀번호를 입력하세요.');
      return;
    }
    const policyError = validatePasswordPolicy(newPassword);
    if (policyError) {
      setError(policyError);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('새 비밀번호 확인이 일치하지 않습니다.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const updated = await authApi.changePassword({ currentPassword, newPassword }, getRequestContext());
      markPasswordChanged(updated);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onChanged?.();
      onClose();
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="비밀번호 변경"
      subtitle={`${PASSWORD_POLICY_HELP} 새 비밀번호를 입력하세요. 변경 시 다른 기기의 세션은 즉시 종료됩니다.`}
      onClose={onClose}
      maxWidthClass="max-w-md"
      testId="change-password-modal"
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <ErrorBanner error={error} onDismiss={() => setError(null)} />

        <div className="space-y-1.5">
          <label htmlFor="current-password" className="block text-xs font-semibold text-[#161616]">
            현재 비밀번호
          </label>
          <input
            id="current-password"
            type="password"
            autoComplete="current-password"
            required
            disabled={submitting}
            data-testid="current-password-input"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="w-full h-10 bg-[#f4f4f4] border-b border-[#8d8d8d] px-3 text-sm text-[#161616] focus:outline-none focus:ring-2 focus:ring-[#0f62fe]"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="new-password" className="block text-xs font-semibold text-[#161616]">
            새 비밀번호
          </label>
          <input
            id="new-password"
            type="password"
            autoComplete="new-password"
            required
            disabled={submitting}
            data-testid="new-password-input"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="w-full h-10 bg-[#f4f4f4] border-b border-[#8d8d8d] px-3 text-sm text-[#161616] focus:outline-none focus:ring-2 focus:ring-[#0f62fe]"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="confirm-password" className="block text-xs font-semibold text-[#161616]">
            새 비밀번호 확인
          </label>
          <input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            required
            disabled={submitting}
            data-testid="confirm-password-input"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            className="w-full h-10 bg-[#f4f4f4] border-b border-[#8d8d8d] px-3 text-sm text-[#161616] focus:outline-none focus:ring-2 focus:ring-[#0f62fe]"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
          <Button variant="tertiary" size="sm" onClick={onClose} disabled={submitting}>
            취소
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={submitting}
            data-testid="change-password-submit-btn"
          >
            {submitting ? '변경 중...' : '비밀번호 변경'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
