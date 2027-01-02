import React, { useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '../../../components/CarbonUI';

/**
 * 저장은 됐지만 그 뒤의 목록을 읽지 못했다는 안내. 사용자가 같은 항목을 다시 등록하지 않게 한다.
 *
 * 다시 읽는 동안에도 버튼을 남겨 초점을 지킨다. 읽고 나서 버튼이 사라질 때 초점이 아직 그 위에 있으면 onDone으로 알린다.
 */
export const SavedUnreadNotice: React.FC<{
  show: boolean;
  busy: boolean;
  onRetry: () => void;
  onDone: () => void;
}> = ({ show, busy, onRetry, onDone }) => {
  const [retrying, setRetrying] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!retrying || busy) return;
    if (!show && boxRef.current?.contains(document.activeElement)) onDone();
    setRetrying(false);
  }, [retrying, busy, show, onDone]);

  if (!show && !retrying) return null;
  return (
    <div
      ref={boxRef}
      role="alert"
      data-testid="saved-unread-notice"
      className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-3.5 text-sm text-carbon-ink flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
        <p>저장했습니다. 목록은 불러오지 못해 저장한 내용이 아직 보이지 않습니다. 다시 등록하지 말고 목록을 다시 불러오세요.</p>
      </div>
      <Button
        variant="primary"
        size="sm"
        aria-disabled={busy || undefined}
        className={busy ? 'opacity-60 cursor-not-allowed' : ''}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.repeat) e.preventDefault();
        }}
        onClick={() => {
          if (busy) return;
          setRetrying(true);
          onRetry();
        }}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        목록 다시 불러오기
      </Button>
    </div>
  );
};
