import React, { useLayoutEffect } from 'react';
import { startClientErrorReporting } from '../api/client';
import { useSession } from '../context/SessionContext';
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

export class ClientErrorBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    reportRenderError(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="max-w-lg mx-auto p-6 space-y-4">
        <h1 className="text-xl font-semibold" role="alert">화면을 표시할 수 없습니다.</h1>
        <p>다시 열면 저장하지 않은 입력이 사라질 수 있습니다.</p>
        <button
          autoFocus
          type="button"
          className="px-4 py-3 bg-[#0f62fe] text-white focus-visible:outline-offset-4"
          onClick={() => window.location.reload()}
        >
          이 화면 다시 열기
        </button>
      </main>
    );
  }
}
