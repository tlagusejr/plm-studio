import React, { useLayoutEffect } from 'react';
import { startClientErrorReporting } from '../api/client';
import { useSession } from '../context/SessionContext';
import { DEFAULT_LOCALE, translate, type Locale } from '../i18n/I18nContext';
import { reportRenderError } from './clientErrors';

export function ClientErrorSession() {
  const { currentUser, currentLogin, authModeReady, sessionEpoch, getRequestContext } = useSession();
  // 비밀번호를 바꾸면 같은 사용자와 epoch에서도 세션 쿠키가 교체되고 새 사용자 객체가 전달된다.
  useLayoutEffect(() => {
    if (!authModeReady || !currentUser || currentUser.login !== currentLogin) return;
    return startClientErrorReporting(getRequestContext());
  }, [authModeReady, currentUser, currentLogin, sessionEpoch, getRequestContext]);
  return null;
}

export class ClientErrorBoundary extends React.Component<React.PropsWithChildren<{ locale?: Locale }>, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    reportRenderError(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const locale = this.props.locale ?? DEFAULT_LOCALE;
    return (
      <main lang={locale} className="max-w-lg mx-auto p-6 space-y-4">
        <h1 className="text-xl font-semibold" role="alert">{translate(locale, 'client.title')}</h1>
        <p>{translate(locale, 'client.warning')}</p>
        <button
          autoFocus
          type="button"
          className="px-4 py-3 bg-carbon-primary text-carbon-on-fill focus-visible:outline-offset-4"
          onClick={() => window.location.reload()}
        >
          {translate(locale, 'client.reopen')}
        </button>
      </main>
    );
  }
}
