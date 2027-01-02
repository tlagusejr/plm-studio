import React from 'react';
import { ErrorBanner } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { toDisplayError } from './pdmHelpers';

/** 나눠 받는 목록의 조회 오류. 일시적인 실패면 지금 쪽을 그대로 다시 읽는 단추를 함께 보여 준다. */
export const PdmListError: React.FC<{ query: Pick<ScopedQuery<unknown>, 'error' | 'reload'> }> = ({ query }) => {
  const locale = useCurrentLocale();
  return (
    <ErrorBanner
      error={toDisplayError(query.error)}
      onReload={() => void query.reload()}
      onRetry={query.reload}
      retryLabel={translate(locale, 'pdmList.retry')}
      retryLang={locale}
      retryTestId="pdm-list-retry"
    />
  );
};
