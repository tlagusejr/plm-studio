import React, { useEffect, useState } from 'react';
import { authApi, validatePasswordPolicy } from '../../api/auth';
import { ApiError, toApiError } from '../../api/client';
import { Button, ErrorBanner, Modal } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';
import { authMessageLang, localizedAuthError, useI18n, type MessageKey } from '../../i18n/I18nContext';

export const ChangePasswordModal: React.FC<{
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}> = ({ open, onClose, onChanged }) => {
  const { getRequestContext, markPasswordChanged } = useSession();
  const { locale, t } = useI18n();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiError | MessageKey | null>(null);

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
      setError('passwordModal.currentRequired');
      return;
    }
    if (validatePasswordPolicy(newPassword)) {
      setError(newPassword.trim() ? 'passwordModal.policyInvalid' : 'passwordModal.policyRequired');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('passwordModal.mismatch');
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
      title={t('passwordModal.title')}
      subtitle={t('passwordModal.subtitle', { policy: t('passwordModal.policyHelp') })}
      onClose={onClose}
      closeLabel={t('common.closeDialog')}
      lang={locale}
      maxWidthClass="max-w-md"
      testId="change-password-modal"
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <ErrorBanner
          messageLang={authMessageLang}
          error={localizedAuthError(error, t)}
          onDismiss={() => setError(null)}
          dismissLabel={t('common.dismissError')}
        />

        <div className="space-y-1.5">
          <label htmlFor="current-password" className="block text-xs font-semibold text-carbon-ink">
            {t('passwordModal.currentLabel')}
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
            className="w-full h-10 bg-carbon-surface-1 border-b border-carbon-hairline-control px-3 text-sm text-carbon-ink focus:outline-none focus:ring-2 focus:ring-carbon-focus"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="new-password" className="block text-xs font-semibold text-carbon-ink">
            {t('passwordModal.newLabel')}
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
            className="w-full h-10 bg-carbon-surface-1 border-b border-carbon-hairline-control px-3 text-sm text-carbon-ink focus:outline-none focus:ring-2 focus:ring-carbon-focus"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="confirm-password" className="block text-xs font-semibold text-carbon-ink">
            {t('passwordModal.confirmLabel')}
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
            className="w-full h-10 bg-carbon-surface-1 border-b border-carbon-hairline-control px-3 text-sm text-carbon-ink focus:outline-none focus:ring-2 focus:ring-carbon-focus"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-carbon-hairline">
          <Button variant="tertiary" size="sm" onClick={onClose} disabled={submitting}>
            {t('passwordModal.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={submitting}
            data-testid="change-password-submit-btn"
          >
            {submitting ? t('passwordModal.submitting') : t('passwordModal.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
