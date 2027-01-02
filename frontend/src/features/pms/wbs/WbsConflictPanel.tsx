import React, { useId, useLayoutEffect, useRef } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { ApiError } from '../../../api/client';
import { Button } from '../../../components/CarbonUI';
import { translate, useCurrentLocale, type MessageKey } from '../../../i18n/I18nContext';
import type { FieldChoice, FieldReview, TaskConflict, TaskField } from './wbsConflict';

const BLOCKED_STYLE =
  'aria-disabled:bg-carbon-disabled aria-disabled:text-carbon-disabled-ink aria-disabled:border-carbon-disabled-line aria-disabled:cursor-not-allowed';

interface WbsConflictPanelProps {
  error: ApiError;
  conflict: TaskConflict;
  baseVersion: number;
  reviews: FieldReview[];
  /** 새 작업을 만드는 중인지. 비교할 서버 작업이 없다. */
  creating: boolean;
  /** 새 작업을 만드는 중에만 쓴다. 고른 상위 작업이 사라졌는지, 같은 이름의 작업이 이미 있는지. */
  parentGone: boolean;
  sameTitle: boolean;
  /** 고르지 않고 계속하려 한 칸. */
  missing: TaskField[];
  /** 서버 담당자의 이름을 찾지 못했다. */
  assigneeUnknown: boolean;
  valueText: (field: TaskField, value: string) => string;
  onCheck: () => void;
  onChoose: (field: TaskField, choice: FieldChoice) => void;
  onApply: () => void;
  onUseServer: () => void;
}

/** 거절된 저장을 편집 창 안에서 푼다. 이 안의 어떤 버튼도 저장하지 않는다. */
export const WbsConflictPanel: React.FC<WbsConflictPanelProps> = ({
  error, conflict, baseVersion, reviews, creating, parentGone, sameTitle, missing, assigneeUnknown, valueText, onCheck, onChoose, onApply, onUseServer,
}) => {
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params);
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { phase, latest, reason, failure, choices } = conflict;
  const checking = phase === 'checking';
  const settled = phase === 'review' || phase === 'blocked';
  const latestVersion = latest?.wbs.projectVersion;

  // 비교를 누른 자리에 그대로 있을 때만 결과로 옮긴다. 입력칸으로 돌아간 이용자의 초점은 뺏지 않는다.
  useLayoutEffect(() => {
    if (!settled) return;
    const active = document.activeElement;
    if (active !== document.body && !panelRef.current?.contains(active)) return;
    headingRef.current?.focus();
    headingRef.current?.scrollIntoView?.({ block: 'start' });
  }, [settled, latestVersion]);

  return (
    <div
      ref={panelRef}
      lang={locale}
      data-testid="task-conflict"
      className="border border-carbon-hairline-strong border-l-4 border-l-carbon-error bg-carbon-surface-1 p-3 space-y-3 text-sm text-carbon-ink"
    >
      <div role="alert" data-testid={error.isStaleVersion ? 'stale-version-banner' : 'task-conflict-alert'} className="space-y-1">
        <p className="flex items-start gap-2 font-semibold text-carbon-error">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{t('wbs.conflict.title', { code: `${error.status} ${error.code}` })}</span>
        </p>
        <p lang="ko" className="break-words">{error.message}</p>
      </div>
      <p className="text-xs text-carbon-ink-muted">
        {t('wbs.conflict.kept')}
        {error.traceId && <span className="ml-2 font-mono-num break-all">traceId: {error.traceId}</span>}
      </p>
      <Button
        variant={settled ? 'tertiary' : 'primary'}
        size="sm"
        aria-disabled={checking}
        className={BLOCKED_STYLE}
        data-testid="task-compare-btn"
        onClick={() => !checking && onCheck()}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        {t(checking ? 'wbs.conflict.checking' : settled ? 'wbs.conflict.checkAgain' : 'wbs.conflict.check')}
      </Button>
      {phase === 'failed' && (
        <p data-testid="task-compare-failed" className="text-xs text-carbon-error">
          {t('wbs.conflict.checkFailed')}{' '}
          <span lang="ko">{typeof failure === 'string' ? failure : failure?.message}</span>
        </p>
      )}

      {phase === 'blocked' && reason && (
        <div className="border-t border-carbon-hairline pt-3 space-y-1" data-testid={`task-conflict-${reason}`}>
          <h3 ref={headingRef} tabIndex={-1} className="font-semibold">{t(`wbs.conflict.${reason}`)}</h3>
          <p className="text-xs text-carbon-ink-muted">{t('wbs.conflict.blockedHint')}</p>
        </div>
      )}

      {phase === 'review' && latest && (
        <section aria-labelledby={`${id}-heading`} className="border-t border-carbon-hairline pt-3 space-y-3" data-testid="task-conflict-review">
          <h3 ref={headingRef} id={`${id}-heading`} tabIndex={-1} className="font-semibold">
            {t('wbs.conflict.review', { from: baseVersion, to: latest.wbs.projectVersion })}
          </h3>
          {creating ? (
            <div className="space-y-1 text-xs">
              <p>{t('wbs.conflict.createHint')}</p>
              {parentGone && <p className="font-semibold" data-testid="task-conflict-parent-gone">{t('wbs.outcome.goneNew')}</p>}
              {sameTitle && <p className="font-semibold" data-testid="task-conflict-same-title">{t('wbs.conflict.sameTitle')}</p>}
            </div>
          ) : reviews.length === 0 ? (
            <p className="text-xs">{t('wbs.conflict.noDifference')}</p>
          ) : (
            <ul className="space-y-2">
              {reviews.map(({ field, base, mine, server, outcome }) => {
                const label = t(`wbs.field.${field}`);
                const invalid = missing.includes(field) && !choices[field];
                const nameless = field === 'assigneeId' && assigneeUnknown;
                return (
                  <li key={field} data-testid={`task-conflict-${field}`} data-outcome={outcome} className="border border-carbon-hairline bg-carbon-canvas p-2.5 text-xs space-y-1.5">
                    {outcome === 'choose' ? (
                      <fieldset aria-describedby={`${id}-${field}-note${nameless ? ` ${id}-nameless` : ''}`} className="space-y-1.5 min-w-0">
                        <legend className="font-semibold">{label}</legend>
                        <p id={`${id}-${field}-note`} className={invalid ? 'text-carbon-error font-semibold' : 'text-carbon-ink-muted'}>
                          {t('wbs.outcome.choose', { base: valueText(field, base) })}
                        </p>
                        {([['mine', mine], ['server', server]] as const).map(([choice, value]) => (
                          <label key={choice} className="flex items-start gap-2 py-1 cursor-pointer">
                            <input
                              type="radio"
                              name={`${id}-${field}`}
                              value={choice}
                              checked={choices[field] === choice}
                              aria-invalid={invalid || undefined}
                              data-testid={`task-conflict-${field}-${choice}`}
                              onChange={() => onChoose(field, choice)}
                              className="mt-0.5 shrink-0"
                            />
                            <span className="min-w-0 break-words">
                              {t(choice === 'mine' ? 'wbs.conflict.mine' : 'wbs.conflict.server')}: <strong>{valueText(field, value)}</strong>
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    ) : (
                      <>
                        <p className="font-semibold">{label}</p>
                        <p className="text-carbon-ink-muted">{t(`wbs.outcome.${outcome}`)}</p>
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 break-words">
                          <dt>{t('wbs.conflict.base')}</dt><dd>{valueText(field, base)}</dd>
                          <dt>{t('wbs.conflict.server')}</dt><dd>{valueText(field, server)}</dd>
                          <dt>{t('wbs.conflict.mine')}</dt><dd>{valueText(field, mine)}</dd>
                        </dl>
                      </>
                    )}
                    {nameless && <p id={`${id}-nameless`} data-testid="task-conflict-assignee-unknown">{t('wbs.conflict.assigneeUnknown')}</p>}
                  </li>
                );
              })}
            </ul>
          )}
          {missing.some((field) => !choices[field]) && (
            <p data-testid="task-conflict-missing" className="text-xs font-semibold text-carbon-error">{t('wbs.conflict.chooseFirst')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="!whitespace-normal" data-testid="task-conflict-apply" onClick={onApply}>{t('wbs.conflict.apply')}</Button>
            {!creating && (
              <Button variant="tertiary" size="sm" className="!whitespace-normal" data-testid="task-conflict-use-server" onClick={onUseServer}>
                {t('wbs.conflict.useServer')}
              </Button>
            )}
          </div>
          <p className="text-xs text-carbon-ink-muted">{t('wbs.conflict.notSaved')}</p>
        </section>
      )}
    </div>
  );
};
