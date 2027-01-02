import React, { useId, useRef, useState } from 'react';
import { ApiError } from '../../../api/client';
import { numberingApi, type NumberingTarget } from '../../../api/numbering';
import { Button } from '../../../components/CarbonUI';
import { useScopedMutation } from '../../../hooks';
import { translate, useCurrentLocale, type MessageKey } from '../../../i18n/I18nContext';

/** 세션 갱신이나 잠금 경합(LOCK_CONFLICT)은 잠시 뒤 다시 누르면 되므로 순번 소진과 구별해 안내한다. */
function failureKey(error: unknown): MessageKey {
  if (!(error instanceof ApiError)) return 'numbering.auto.failed';
  if (error.status === 0) return 'numbering.auto.unknown';
  if (error.status === 404) return 'numbering.auto.noRule';
  if (error.status === 403) return 'numbering.auto.forbidden';
  if (error.code === 'INVALID_TRANSITION') return 'numbering.auto.exhausted';
  if (error.code === 'LOCK_CONFLICT') return 'numbering.auto.busy';
  return 'numbering.auto.failed';
}

/**
 * 번호 입력칸을 채우는 버튼. 누를 때만 발급하고 만들기는 하지 않는다.
 *
 * 창이 닫히거나 사용자·범위·대상이 바뀐 뒤 온 번호는 버린다. 기다리는 동안 사용자가 입력칸을 고쳤으면 그 값을 남긴다.
 */
export const AutoNumberButton: React.FC<{
  target: NumberingTarget;
  scopeId: string;
  /** 같은 범위 안에서 번호를 붙일 원본. 바뀌면 앞선 요청의 번호를 버린다. */
  sourceId?: string;
  value: string;
  onNumber: (number: string) => void;
  testId: string;
}> = ({ target, scopeId, sourceId = '', value, onNumber, testId }) => {
  const locale = useCurrentLocale();
  const helpId = useId();
  const [issued, setIssued] = useState<{ number: string; kept: boolean } | null>(null);
  const request = useScopedMutation<null, { number: string }>({
    scopeId,
    targetId: `numbering:${target}:${sourceId}`,
    send: (_input, _version, ctx) => numberingApi.next(target, scopeId, ctx),
  });

  // 고쳤다가 되돌린 값도 사용자가 정한 값이므로 값이 아니라 바뀐 횟수를 비교한다.
  const seen = useRef({ value, edits: 0 });
  if (seen.current.value !== value) seen.current = { value, edits: seen.current.edits + 1 };

  const issue = async () => {
    if (request.pending) return;
    setIssued(null);
    const { edits } = seen.current;
    const outcome = await request.run(null, 0);
    if (outcome.kind !== 'applied') return;
    const { number } = outcome.result;
    const kept = seen.current.edits !== edits;
    setIssued({ number, kept });
    if (!kept) onNumber(number);
  };

  const error = request.error;
  return (
    <div lang={locale} className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          variant="tertiary"
          size="sm"
          // disabled로 막으면 기다리는 동안 키보드 초점을 잃는다.
          aria-disabled={request.pending}
          aria-describedby={helpId}
          data-testid={testId}
          onClick={() => void issue()}
        >
          {translate(locale, request.pending ? 'numbering.auto.pending' : 'numbering.auto.button')}
        </Button>
        <p id={helpId} className="min-w-0 flex-1 basis-48 text-[11px] text-carbon-ink-muted">
          {translate(locale, 'numbering.auto.help')}
        </p>
      </div>
      <p role="status" data-testid={`${testId}-status`} className="text-xs text-carbon-ink [overflow-wrap:anywhere] empty:hidden">
        {issued && translate(locale, issued.kept ? 'numbering.auto.kept' : 'numbering.auto.filled', { number: issued.number })}
      </p>
      {error !== null && (
        <p role="alert" data-testid={`${testId}-error`} className="text-xs text-carbon-error [overflow-wrap:anywhere]">
          {translate(locale, failureKey(error))}
          {error instanceof ApiError && error.traceId && failureKey(error) === 'numbering.auto.failed' && (
            <span className="ml-1 font-mono-num">traceId: {error.traceId}</span>
          )}
        </p>
      )}
    </div>
  );
};
