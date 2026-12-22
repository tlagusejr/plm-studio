import React from 'react';
import { EmptyState, ErrorBanner, LoadingState } from '../../../components/CarbonUI';
import { toDisplayError } from './pdmHelpers';
import type { PdmScopeState } from './usePdmScope';

export const PdmNoScope: React.FC<{ scopeState: PdmScopeState }> = ({ scopeState }) => {
  if (scopeState.query.status === 'loading' || scopeState.query.status === 'idle') {
    return <LoadingState label="접근 가능한 PDM 범위를 확인하는 중입니다..." />;
  }
  if (scopeState.query.status === 'error' && !scopeState.query.data) {
    return <ErrorBanner error={toDisplayError(scopeState.query.error)} onReload={() => void scopeState.reloadScopes()} />;
  }
  return (
    <EmptyState
      title="접근 가능한 PDM 범위가 없습니다."
      description="상단의 새 범위로 범위를 만들거나 MANAGER에게 멤버 추가를 요청하세요. 관리자는 멤버가 아니어도 범위를 읽을 수 있습니다."
    />
  );
};
