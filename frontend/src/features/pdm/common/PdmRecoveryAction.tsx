import { useEffect, useId, useRef, useState } from 'react';
import { Undo2 } from 'lucide-react';
import type { RequestContext } from '../../../api/client';
import { Button, ErrorBanner, Modal } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedMutation } from '../../../hooks';
import { translate, useCurrentLocale, type MessageKey, type MessageParams } from '../../../i18n/I18nContext';
import { toDisplayError } from './pdmHelpers';
import { useLateAnswer } from './useLateAnswer';

/** 서버와 같은 길이 제한. */
const REASON_MAX = 500;

export interface PdmRecoveryInput {
  reason: string;
  confirmNumber: string;
}

/**
 * 되돌릴 수 없는 정리 작업의 버튼과 확인 창. 사유와 대상 번호를 직접 입력해야 보낼 수 있다.
 *
 * 창을 연 뒤 [identity]가 바뀌면 사용자가 확인한 대상이 아니므로 보내지 않고 다시 열게 한다. 최종 판정은 서버가 한다.
 */
export function PdmRecoveryAction<T>({
  scopeId,
  targetId,
  identity,
  version,
  number,
  keys,
  details,
  disabledReason,
  testId,
  send,
  onDone,
  onRejected,
  onLateScopeChange,
}: {
  scopeId: string;
  targetId: string;
  identity: string;
  /** 화면에 보이는 대상을 읽은 scopeVersion. If-Match로 보낸다. */
  version: number;
  number: string;
  keys: { action: MessageKey; title: MessageKey; effect: MessageKey; pending: MessageKey };
  details: { label: MessageKey; value: string }[];
  disabledReason?: string;
  testId: string;
  send: (input: PdmRecoveryInput, version: number, ctx: RequestContext) => Promise<T>;
  onDone: () => Promise<void> | void;
  /** 거절되면 최신 상태를 다시 읽는다. 입력한 사유는 그대로 둔다. */
  onRejected: () => Promise<void> | void;
  /** 대상을 떠난 뒤 저장됐다. 범위 버전이 올랐으므로 지금 화면을 다시 읽는다. */
  onLateScopeChange?: () => void;
}) {
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: MessageParams) => translate(locale, key, params);
  const { sessionEpoch } = useSession();
  const fieldId = useId();
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [confirmNumber, setConfirmNumber] = useState('');
  const errorRef = useRef<HTMLDivElement | null>(null);
  const lateAnswer = useLateAnswer(onLateScopeChange);
  const action = useScopedMutation<PdmRecoveryInput, T>({
    scopeId,
    targetId: `${testId}:${targetId}`,
    send: (input, baseVersion, ctx) => lateAnswer(send(input, baseVersion, ctx), ctx),
    onLateScopeChange,
  });

  useEffect(() => {
    setOpenedFor(null);
    setReason('');
    setConfirmNumber('');
  }, [scopeId, targetId, sessionEpoch]);

  const changed = openedFor !== null && openedFor !== identity;
  const trimmed = reason.trim();
  const ready = trimmed.length > 0 && trimmed.length <= REASON_MAX && confirmNumber.trim().toUpperCase() === number;

  const close = () => {
    if (action.pending) return;
    setOpenedFor(null);
    setReason('');
    setConfirmNumber('');
    action.clearError();
  };
  const submit = async () => {
    if (!ready || changed || action.pending) return;
    const pressed = document.activeElement;
    const outcome = await action.run({ reason: trimmed, confirmNumber: confirmNumber.trim() }, version);
    if (outcome.kind === 'applied') {
      setOpenedFor(null);
      setReason('');
      setConfirmNumber('');
      await onDone();
    } else if (outcome.kind === 'failed') {
      await onRejected();
      // 오류를 읽고 나서 다시 누르게 한다. 그사이 사용자가 옮긴 초점은 건드리지 않는다.
      const active = document.activeElement;
      if (!active || active === document.body || active === pressed || active.matches(':disabled')) errorRef.current?.focus();
    }
  };

  return (
    <>
      <span lang={locale}>
        <Button
          variant="danger"
          size="sm"
          data-testid={`${testId}-btn`}
          disabled={!!disabledReason}
          disabledReason={disabledReason}
          onClick={() => setOpenedFor(identity)}
        >
          <Undo2 className="w-3.5 h-3.5" aria-hidden="true" />
          {t(keys.action)}
        </Button>
      </span>
      <Modal open={openedFor !== null} title={t(keys.title)} onClose={close} testId={`${testId}-modal`} closeLabel={t('pdmRecovery.close')} lang={locale}>
        <form
          className="space-y-4"
          // 누르고 있는 Enter가 거절된 요청을 되풀이하지 않게 한다. 사유 칸의 줄바꿈은 그대로 둔다.
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.repeat && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {action.error !== null && (
            <div ref={errorRef} tabIndex={-1} className="focus-visible:outline-2 focus-visible:outline-carbon-focus">
              <ErrorBanner error={toDisplayError(action.error)} onDismiss={action.clearError} />
            </div>
          )}
          {changed && (
            <p role="alert" data-testid={`${testId}-changed`} className="text-xs text-carbon-error">
              {t('pdmRecovery.changed')}
            </p>
          )}
          <p className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink">
            {t(keys.effect)}
          </p>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            {details.map((detail) => (
              <div key={detail.label} className="min-w-0">
                <dt className="text-carbon-ink-muted">{t(detail.label)}</dt>
                <dd className="text-carbon-ink [overflow-wrap:anywhere]">{detail.value}</dd>
              </div>
            ))}
          </dl>
          <div>
            <label htmlFor={`${fieldId}-reason`} className="block text-xs font-semibold text-carbon-ink mb-1">
              {t('pdmRecovery.reason', { max: REASON_MAX })}
            </label>
            <textarea
              id={`${fieldId}-reason`}
              data-testid={`${testId}-reason`}
              rows={3}
              required
              maxLength={REASON_MAX}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="carbon-input"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-confirm`} className="block text-xs font-semibold text-carbon-ink mb-1">
              {t('pdmRecovery.confirm', { number })}
            </label>
            <input
              id={`${fieldId}-confirm`}
              data-testid={`${testId}-confirm`}
              required
              autoComplete="off"
              value={confirmNumber}
              onChange={(e) => setConfirmNumber(e.target.value)}
              className="carbon-input"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="tertiary" size="md" disabled={action.pending} onClick={close}>
              {t('pdmRecovery.cancel')}
            </Button>
            <Button variant="danger" size="md" type="submit" data-testid={`${testId}-submit`} disabled={!ready || changed || action.pending}>
              {action.pending ? t(keys.pending) : t(keys.action)}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
