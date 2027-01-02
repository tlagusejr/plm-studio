import { formatUtcDateTime } from '../../api/labels';
import { Button, EmptyState, LoadingState, StatusBadge } from '../../components/CarbonUI';
import type { ScopedQuery } from '../../hooks/useScopedQuery';
import { kinds, type ClientErrorList } from '../../observability/clientErrors';

import { useI18n } from '../../i18n/I18nContext';

interface Props {
  open: boolean;
  toggle: () => void;
  query: ScopedQuery<ClientErrorList>;
}

export function ClientErrorPanel({ open, toggle, query }: Props) {
  const { locale, t } = useI18n();
  const { data, error, status } = query;
  return (
    <section lang={locale} className="space-y-3" aria-labelledby="client-errors-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="client-errors-title">{t('client.heading')}</h3>
        <Button variant="tertiary" size="sm" aria-expanded={open} aria-controls="client-errors" onClick={toggle}>
          {t(open ? 'client.close' : 'client.open')}
        </Button>
      </div>
      <div id="client-errors" hidden={!open} className="space-y-3">
        {error !== null ? (
          <div className="space-y-2">
            <p role="alert">{t('client.failed')}</p>
            <Button variant="tertiary" size="sm" onClick={(event) => {
              // 재시도 버튼이 사라지기 전에 이동해 응답을 기다리는 동안 바뀐 초점은 건드리지 않는다.
              if (event.currentTarget === document.activeElement) {
                event.currentTarget.closest('section')?.querySelector<HTMLButtonElement>('[aria-controls="client-errors"]')?.focus();
              }
              void query.reload();
            }}>{t('client.retry')}</Button>
          </div>
        ) : status === 'loading' ? (
          <LoadingState label={t('client.loading')} />
        ) : data && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-carbon-ink-muted" role="status">
              <StatusBadge tone={data.storage === 'FAILED' ? 'error' : 'info'} label={t(`client.${data.storage}`)} />
              {t('client.count', { count: data.items.length })}
            </div>
            {data.items.length === 0 ? <EmptyState title={t('client.empty')} /> : (
              <ol className="border border-carbon-hairline divide-y divide-carbon-hairline bg-carbon-canvas max-h-[32rem] overflow-auto"
                  tabIndex={0} aria-label={t('client.list')}>
                {data.items.map(({ report, receiptTraceId, receivedAt }) => (
                  <li key={receiptTraceId} className="grid lg:grid-cols-2 gap-3 p-4 text-xs text-carbon-ink-muted">
                    <div className="space-y-1.5">
                      <p className="font-semibold text-sm text-carbon-ink">{t(kinds[report.kind])} · {report.name}</p>
                      <p>{formatUtcDateTime(receivedAt)} · {report.screen} · {t('client.version')} {report.version}</p>
                      {report.bundle && <p>{t('client.bundle')} {report.bundle}{report.line && ` · ${t('client.line', { n: report.line })}`}{report.column && ` ${t('client.column', { n: report.column })}`}</p>}
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 content-center">
                      <dt>{t('client.original')}</dt><dd className="font-mono break-all">{report.originalTraceId ?? '—'}</dd>
                      <dt>{t('client.receipt')}</dt><dd className="font-mono break-all">{receiptTraceId}</dd>
                    </dl>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </section>
  );
}
