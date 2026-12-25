import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { ApiError, toApiError } from '../../api/client';
import { Button, ErrorBanner } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';

export const LoginPage: React.FC = () => {
  const { loginWithPassword, meError, authNotice, clearAuthNotice } = useSession();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiError | string | null>(meError);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedLogin = login.trim();
    if (!trimmedLogin) {
      setError('아이디를 입력하세요.');
      return;
    }
    if (!password) {
      setError('비밀번호를 입력하세요.');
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
      className="min-h-screen flex flex-col items-center justify-center bg-[#f4f4f4] px-4 py-8 text-[#161616]"
    >
      <div className="w-full max-w-md bg-white border border-[#161616]">
        <div className="bg-[#161616] text-white px-6 py-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="w-3 h-3 bg-[#0f62fe] inline-block shrink-0" aria-hidden="true" />
            <div>
              <h1 className="text-base font-semibold tracking-tight">PLM Studio</h1>
              <p className="text-xs text-[#c6c6c6] mt-0.5">계정 인증이 필요합니다</p>
            </div>
          </div>
          <Lock className="w-4 h-4 text-[#c6c6c6] shrink-0" aria-hidden="true" />
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5" noValidate>
          {authNotice && (
            <div
              role="status"
              data-testid="auth-expired-notice"
              className="border border-[#161616] border-l-4 border-l-[#f1c21b] bg-[#f4f4f4] px-3.5 py-2.5 text-xs text-[#161616]"
            >
              {authNotice}
            </div>
          )}
          <ErrorBanner error={error} onDismiss={() => setError(null)} />

          <div className="space-y-1.5">
            <label htmlFor="login-username" className="block text-xs font-semibold text-[#161616]">
              아이디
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
              placeholder="사용자 아이디를 입력하세요"
              className="w-full h-10 bg-[#f4f4f4] border-b border-[#8d8d8d] px-3 text-sm text-[#161616] focus:outline-none focus:ring-2 focus:ring-[#0f62fe]"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-xs font-semibold text-[#161616]">
              비밀번호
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
              placeholder="비밀번호를 입력하세요 (8~72바이트 영문·숫자)"
              className="w-full h-10 bg-[#f4f4f4] border-b border-[#8d8d8d] px-3 text-sm text-[#161616] focus:outline-none focus:ring-2 focus:ring-[#0f62fe]"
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
              {submitting ? '로그인 중...' : '로그인'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};
