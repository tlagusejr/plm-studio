import React, { useLayoutEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { Button, ErrorBanner } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { toDisplayError } from './pdmHelpers';

/** 같은 요청을 다시 보내면 나을 수 있는 실패. 권한·검증·충돌은 다시 보내도 같으므로 뺀다. */
const isTransient = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);

/**
 * 나눠 받는 목록의 조회 오류. 일시적인 실패면 지금 쪽을 그대로 다시 읽는 단추를 함께 보여 준다.
 *
 * 다시 읽는 동안에도 단추를 남겨 초점을 지킨다. 성공해 단추가 사라질 때 초점이 아직 그 위에 있으면 목록 영역으로 옮기고,
 * 그사이 사용자가 옮긴 초점은 건드리지 않는다.
 */
export const PdmListError: React.FC<{ query: Pick<ScopedQuery<unknown>, 'error' | 'status' | 'reload'> }> = ({ query }) => {
  const locale = useCurrentLocale();
  const [retrying, setRetrying] = useState(false);
  const buttonRef = useRef<HTMLDivElement>(null);
  const transient = isTransient(query.error);
  const busy = query.status === 'loading' || query.status === 'refreshing';

  useLayoutEffect(() => {
    if (!retrying || busy) return;
    const slot = buttonRef.current;
    if (!transient && slot?.contains(document.activeElement)) slot.closest('section')?.focus();
    setRetrying(false);
  }, [retrying, busy, transient]);

  return (
    <>
      <ErrorBanner error={toDisplayError(query.error)} onReload={() => void query.reload()} />
      {(transient || retrying) && (
        <div ref={buttonRef} lang={locale} className="p-3">
          <Button
            variant="tertiary"
            size="sm"
            data-testid="pdm-list-retry"
            aria-disabled={busy || undefined}
            className={busy ? 'opacity-60 cursor-not-allowed' : ''}
            onClick={() => {
              if (busy) return;
              setRetrying(true);
              void query.reload();
            }}
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            {translate(locale, 'pdmList.retry')}
          </Button>
        </div>
      )}
    </>
  );
};
