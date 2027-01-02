import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { ApiError, toApiError } from '../../api/client';
import { Button, ErrorBanner } from '../../components/CarbonUI';
import { LanguageToggle } from '../../components/LanguageToggle';
import { ThemeToggle } from '../../components/ThemeToggle';
import { useSession } from '../../context/SessionContext';
import { authMessageLang, localizedAuthError, useI18n, type MessageKey } from '../../i18n/I18nContext';
import { koMessages } from '../../i18n/ko';

export const LoginPage: React.FC = () => {
  const { loginWithPassword, meError, authNotice, clearAuthNotice } = useSession();
  const { t } = useI18n();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiError | MessageKey | null>(meError);

  const resolvedAuthNotice =
    authNotice === koMessages['login.sessionExpired'] ? t('login.sessionExpired') : authNotice;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedLogin = login.trim();
    if (!trimmedLogin) {
      setError('login.usernameRequired');
      return;
    }
    if (!password) {
      setError('login.passwordRequired');
      return;
    }
    setSubmitting(true);
    setError(null);
    clearAuthNotice();
    try {
      await loginWithPassword(trimmedLogin, password);
      setPassword('');
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="login-page"
      className="min-h-screen flex flex-col items-center justify-center bg-carbon-surface-1 px-4 py-8 text-carbon-ink"
    >
      <div className="w-full max-w-md bg-carbon-canvas border border-carbon-hairline-strong">
        <div className="bg-carbon-inverse text-carbon-on-fill px-6 py-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-3 h-3 bg-carbon-accent inline-block shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h1 className="text-base font-semibold tracking-tight">PLM Studio</h1>
              <p className="text-xs text-carbon-inverse-muted mt-0.5">{t('login.subtitle')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <LanguageToggle tone="dark" />
            <ThemeToggle tone="dark" />
            <Lock className="w-4 h-4 text-carbon-inverse-muted shrink-0" aria-hidden="true" />
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5" noValidate>
          {resolvedAuthNotice && (
            <div
              role="status"
              data-testid="auth-expired-notice"
              className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3.5 py-2.5 text-xs text-carbon-ink"
            >
              {resolvedAuthNotice}
            </div>
          )}
          <ErrorBanner
            messageLang={authMessageLang}
            error={localizedAuthError(error, t)}
            onDismiss={() => setError(null)}
            dismissLabel={t('common.dismissError')}
          />

          <div className="space-y-1.5">
            <label htmlFor="login-username" className="block text-xs font-semibold text-carbon-ink">
              {t('login.usernameLabel')}
            </label>
            <input
              id="login-username"
              name="login"
              type="text"
              autoComplete="username"
              autoFocus
              required
              disabled={submitting}
              data-testid="login-username-input"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              placeholder={t('login.usernamePlaceholder')}
              className="w-full h-10 bg-carbon-surface-1 border-b border-carbon-hairline-control px-3 text-sm text-carbon-ink focus:outline-none focus:ring-2 focus:ring-carbon-focus"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-xs font-semibold text-carbon-ink">
              {t('login.passwordLabel')}
            </label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              disabled={submitting}
              data-testid="login-password-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('login.passwordPlaceholder')}
              className="w-full h-10 bg-carbon-surface-1 border-b border-carbon-hairline-control px-3 text-sm text-carbon-ink focus:outline-none focus:ring-2 focus:ring-carbon-focus"
            />
          </div>

          <div className="pt-1">
            <Button
              type="submit"
              variant="primary"
              disabled={submitting}
              data-testid="login-submit-btn"
              className="w-full"
            >
              {submitting ? t('login.submitting') : t('login.submit')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};
