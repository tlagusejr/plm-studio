import React, { useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '../../../components/CarbonUI';

interface ReadNoticeProps {
  show: boolean;
  /** 다시 읽는다. 읽기가 끝나면 이행되는 Promise를 돌려준다. */
  onRetry: () => Promise<unknown>;
  /** 다시 읽어 안내가 사라질 때 초점이 아직 버튼에 있으면 부른다. 남아 있는 곳으로 초점을 옮긴다. */
  onDone: () => void;
}

/** 다시 읽는 동안에도 버튼을 남겨 초점을 지킨다. */
function useRetry({ show, onRetry, onDone }: ReadNoticeProps) {
  const [phase, setPhase] = useState<'idle' | 'reading' | 'settled'>('idle');
  const boxRef = useRef<HTMLDivElement>(null);
  const reading = phase === 'reading';

  // 조회의 결과까지 그린 다음에 안내를 내릴지 정한다.
  useLayoutEffect(() => {
    if (phase !== 'settled') return;
    if (!show && boxRef.current?.contains(document.activeElement)) onDone();
    setPhase('idle');
  }, [phase, show, onDone]);

  const retry = () => {
    if (reading) return;
    setPhase('reading');
    const settle = () => setPhase('settled');
    onRetry().then(settle, settle);
  };
  return {
    boxRef,
    visible: show || phase !== 'idle',
    button: (label: string, variant: 'primary' | 'tertiary') => (
      <Button
        variant={variant}
        size="sm"
        aria-disabled={reading || undefined}
        className={reading ? 'opacity-60 cursor-not-allowed' : ''}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.repeat) e.preventDefault();
        }}
        onClick={retry}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        {label}
      </Button>
    ),
  };
}

/** 저장은 됐지만 그 뒤의 목록을 읽지 못했다는 안내. 사용자가 같은 항목을 다시 등록하지 않게 한다. */
export const SavedUnreadNotice: React.FC<ReadNoticeProps> = (props) => {
  const { boxRef, visible, button } = useRetry(props);
  if (!visible) return null;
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
      {button('목록 다시 불러오기', 'primary')}
    </div>
  );
};

/** 읽지 못해 보여 줄 것이 없을 때. 오류를 닫은 뒤에도 남아, 없는 것으로 보이지 않게 한다. */
export const LoadFailed: React.FC<ReadNoticeProps & { title: string }> = ({ title, ...props }) => {
  const { boxRef, visible, button } = useRetry(props);
  if (!visible) return null;
  return (
    <div ref={boxRef} className="border border-carbon-hairline bg-carbon-surface-1 px-6 py-8 text-center space-y-2">
      {props.show && <p className="text-sm font-semibold text-carbon-ink">{title}</p>}
      <div className="pt-2">{button('다시 시도', 'tertiary')}</div>
    </div>
  );
};
