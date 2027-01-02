import React from 'react';
import { Button } from '../../../components/CarbonUI';
import { translate, useCurrentLocale, type MessageKey, type MessageParams } from '../../../i18n/I18nContext';
import type { PdmPaging } from './usePdmPagedList';
import type { PdmSlicing } from './usePdmSliceList';

interface Move {
  enabled: boolean;
  run: () => void;
}

/** 목록 아래의 위치와 이전·다음. 누른 단추가 초점을 잃지 않게 disabled 대신 aria-disabled를 쓴다. */
const PagerFrame: React.FC<{
  summary: string;
  loading: boolean;
  changed: boolean;
  selectedHidden: boolean;
  /** 한 쪽뿐이면 null이다. */
  moves: { first: Move; previous: Move; next: Move } | null;
}> = ({ summary, loading, changed, selectedHidden, moves }) => {
  const locale = useCurrentLocale();
  const t = (key: MessageKey) => translate(locale, key);
  const move = ({ enabled, run }: Move, label: string, testId: string) => (
    <Button
      variant="tertiary"
      size="sm"
      data-testid={testId}
      aria-disabled={!enabled || undefined}
      className={enabled ? '' : 'opacity-60 cursor-not-allowed'}
      onClick={() => {
        if (enabled) run();
      }}
    >
      {label}
    </Button>
  );

  return (
    <nav
      lang={locale}
      aria-label={t('pdmList.label')}
      aria-busy={loading}
      data-testid="pdm-list-pager"
      className="border-t border-carbon-hairline bg-carbon-surface-1 p-3 space-y-2 text-xs text-carbon-ink"
    >
      <div aria-live="polite" className="space-y-1">
        <p data-testid="pdm-list-count">
          {summary}
        </p>
        {changed && <p data-testid="pdm-list-changed">{t('pdmList.changed')}</p>}
        {selectedHidden && (
          <p data-testid="pdm-list-selected-elsewhere" className="text-carbon-ink-muted">
            {t('pdmList.selectedElsewhere')}
          </p>
        )}
      </div>
      {moves && (
        <div className="flex flex-wrap items-center gap-2">
          {move(moves.first, t('pdmList.first'), 'pdm-list-first')}
          {move(moves.previous, t('pdmList.previous'), 'pdm-list-previous')}
          {move(moves.next, t('pdmList.next'), 'pdm-list-next')}
        </div>
      )}
    </nav>
  );
};

/** 전체 건수를 아는 목록의 쪽 이동. */
export const PdmListPager: React.FC<{
  paging: Omit<PdmPaging, 'info'> & { info: Omit<NonNullable<PdmPaging['info']>, 'scopeVersion'> | null };
  /** 선택한 항목이 지금 쪽에 없다. */
  selectedHidden: boolean;
}> = ({ paging, selectedHidden }) => {
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: MessageParams) => translate(locale, key, params);
  const { info, loading, failed, changed, goTo } = paging;
  if (!info || info.totalItems === 0) return null;

  const from = info.page * info.size + 1;
  const to = Math.min(info.totalItems, (info.page + 1) * info.size);
  const position = t('pdmList.page', { page: info.page + 1, pages: info.totalPages });
  const range = t('pdmList.range', { total: info.totalItems, from, to });
  const summary = loading
    ? t('pdmList.loading')
    : failed
      ? position
      : info.totalPages > 1
        ? `${range} · ${position}`
        : range;
  const toPage = (page: number, enabled: boolean): Move => ({ enabled: !loading && enabled, run: () => goTo(page) });

  return (
    <PagerFrame
      summary={summary}
      loading={loading}
      changed={changed}
      selectedHidden={!loading && !failed && selectedHidden}
      moves={
        info.totalPages > 1
          ? {
              first: toPage(0, info.page > 0),
              previous: toPage(info.page - 1, info.page > 0),
              next: toPage(info.page + 1, info.page < info.totalPages - 1),
            }
          : null
      }
    />
  );
};

/** 전체 건수를 세지 않는 목록의 이동. 건수를 꾸며 내지 않고 지금 보이는 범위만 말한다. */
export const PdmSlicePager: React.FC<{ slicing: PdmSlicing; selectedHidden: boolean }> = ({ slicing, selectedHidden }) => {
  const locale = useCurrentLocale();
  const { info, loading, changed, hasNext, first, previous, next } = slicing;
  if (!info) return null;

  const summary = loading
    ? translate(locale, 'pdmList.loading')
    : info.range
      ? translate(locale, 'pdmList.rangeOnly', info.range)
      : translate(locale, 'pdmList.pageOnly', { page: info.page + 1 });
  const back = !loading && info.page > 0;
  return (
    <PagerFrame
      summary={summary}
      loading={loading}
      changed={changed}
      selectedHidden={info.range !== null && selectedHidden}
      moves={
        info.multiple
          ? {
              first: { enabled: back, run: first },
              previous: { enabled: back, run: previous },
              next: { enabled: !loading && hasNext, run: next },
            }
          : null
      }
    />
  );
};
