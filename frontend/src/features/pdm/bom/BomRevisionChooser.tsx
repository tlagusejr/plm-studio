import React, { useRef } from 'react';
import type { PdmRevisionView } from '../../../api/types';
import { Button } from '../../../components/CarbonUI';
import type { QueryStatus } from '../../../hooks/useScopedQuery';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';
import { BomRevisionOptions } from './BomRevisionOptions';

/**
 * BOM 개정 선택. 주소가 지정한 개정은 이력을 받지 못했거나 이력에 없어도 그대로 선택해 두고,
 * 사용자가 직접 "최신"을 고를 때만 바꾼다.
 */
export const BomRevisionChooser: React.FC<{
  /** 주소의 고정 개정. null이면 최신이다. */
  revisionId: string | null;
  /** 지금 보고 있는 상세의 개정. 이력에 없는 선택의 이름으로 쓴다. */
  shown?: PdmRevisionView | null;
  latest?: PdmRevisionView | null;
  /** 한 번도 받지 못했으면 null이다. 빈 배열은 서버가 빈 이력을 준 것이다. */
  history: PdmRevisionView[] | null;
  status: QueryStatus;
  onSelect: (revisionId: string | null) => void;
  onRetry: () => void;
}> = ({ revisionId, shown, latest, history, status, onSelect, onRetry }) => {
  const locale = useCurrentLocale();
  const select = useRef<HTMLSelectElement>(null);
  const revisions = history ?? [];
  const unlisted = !!revisionId && !revisions.some((rev) => rev.revisionId === revisionId);
  const shownLabel = shown && shown.revisionId === revisionId
    ? formatPdmRevisionLabel(shown.revisionLabel, shown.iteration)
    : revisionId;
  const pending = history === null && status !== 'error';
  const note = pending
    ? 'pdmBom.history.loading'
    : status === 'error'
      ? null
      : revisions.length === 0
        ? 'pdmBom.history.empty'
        : unlisted
          ? 'pdmBom.history.missing'
          : null;
  // 다시 조회를 누르면 버튼이 사라질 수 있으므로 초점을 계속 남는 선택 상자로 옮긴다.
  const retry = () => {
    select.current?.focus();
    onRetry();
  };
  const retryButton = (
    <Button variant="tertiary" size="sm" data-testid="pdm-bom-history-retry" onClick={retry}>
      {translate(locale, 'pdmBom.history.retry')}
    </Button>
  );

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label htmlFor="pdm-bom-revision-select" className="text-carbon-ink-muted">
        {translate(locale, 'pdmBom.history.label')}
      </label>
      <select
        ref={select}
        id="pdm-bom-revision-select"
        data-testid="pdm-bom-revision-select"
        value={revisionId ?? 'latest'}
        aria-describedby={note || status === 'error' ? 'pdm-bom-history-note' : undefined}
        onChange={(e) => onSelect(e.target.value === 'latest' ? null : e.target.value)}
        className="h-8 max-w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs text-carbon-ink"
      >
        <option value="latest">
          {translate(locale, 'pdmBom.history.latest')}
          {latest ? ` (${formatPdmRevisionLabel(latest.revisionLabel, latest.iteration)})` : ''}
        </option>
        {unlisted && (
          <option value={revisionId ?? undefined}>{translate(locale, 'pdmBom.history.unlisted', { revision: shownLabel ?? '' })}</option>
        )}
        <BomRevisionOptions revisions={revisions} />
      </select>
      {status === 'error' ? (
        <div id="pdm-bom-history-note" role="alert" data-testid="pdm-bom-history-error" className="flex flex-wrap items-center gap-2 text-carbon-error">
          <span>{translate(locale, 'pdmBom.history.failed')}</span>
          {retryButton}
        </div>
      ) : (
        <div aria-live="polite" className="flex flex-wrap items-center gap-2 text-carbon-ink-muted">
          {note && <span id="pdm-bom-history-note" data-testid="pdm-bom-history-note">{translate(locale, note)}</span>}
          {note && !pending && retryButton}
        </div>
      )}
    </div>
  );
};
