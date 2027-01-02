import { Link } from 'react-router-dom';
import { useEcnReadAccess } from './ecnReadAccess';
import { pdmApi } from '../../../api/pdm';
import type { EcnSourceHistory, EcnSourceSide } from '../../../api/types';
import { Button } from '../../../components/CarbonUI';
import { useScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale, type MessageKey } from '../../../i18n/I18nContext';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';
import { bomUrl } from '../common/pdmLinks';

function status(row: EcnSourceHistory): MessageKey {
  const from = row.before?.source;
  const to = row.after?.source;
  if (!to) return 'ecn.source.unknown';
  if (row.firstRelease) return 'ecn.source.first';
  if (!from) return 'ecn.source.unknown';
  return from.ebomRevisionId === to.ebomRevisionId ? 'ecn.source.same' : 'ecn.source.changed';
}

export function EcnSourcePanel({ scopeId, ecnId }: { scopeId: string; ecnId: string }) {
  const locale = useCurrentLocale();
  const t = (key: MessageKey) => translate(locale, key);
  const query = useScopedQuery({
    scopeId,
    targetId: `ecn-source-history:${ecnId}`,
    load: (ctx) => pdmApi.getEcnSourceHistory(scopeId, ecnId, ctx),
  });

  useEcnReadAccess(query.error);
  function side(row: EcnSourceHistory, title: string, data: EcnSourceSide | null) {
    const link = (type: string, bomId: string, id: string, label: string, iteration: number) => {
      const revision = `${type} ${formatPdmRevisionLabel(label, iteration)}`;
      return (
        <Link
          className="block w-fit py-1 text-carbon-accent underline focus-visible:outline-2"
          aria-label={translate(locale, 'ecn.source.link', { part: row.number ?? row.mbomId, side: title, revision })}
          to={bomUrl(scopeId, bomId, id)}
        >
          {revision}
        </Link>
      );
    };
    const source = data?.source;
    return (
      <div className="min-w-0">
        <dt className="text-carbon-ink-muted">{title}</dt>
        <dd className="font-mono-num">
          {data ? link('MBOM', row.mbomId, data.revision.revisionId, data.revision.revisionLabel, data.revision.iteration)
            : <span>MBOM · {t('ecn.source.missing')}</span>}
          {source ? link('EBOM', source.ebomBomId, source.ebomRevisionId, source.revisionLabel, source.iteration)
            : <span className="block py-1">EBOM · {t('ecn.source.missing')}</span>}
        </dd>
      </div>
    );
  }

  return (
    <section aria-labelledby="ecn-source-heading" className="space-y-2 text-sm [overflow-wrap:anywhere]">
      <h3 id="ecn-source-heading" className="font-semibold">{t('ecn.source.heading')}</h3>
      {query.status === 'error' ? (
        <div role="alert">
          <p>{t('ecn.source.error')}</p>
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>{t('ecn.source.retry')}</Button>
        </div>
      ) : query.status !== 'ready' ? (
        <p role="status">{t('ecn.source.loading')}</p>
      ) : query.data?.items.length ? (
        <ul className="divide-y border border-carbon-hairline">
          {query.data.items.map((row) => (
            <li key={row.mbomId} className="space-y-2 p-3">
              <div className="flex flex-wrap justify-between gap-2">
                <h4 className="font-semibold">{row.number} {row.name ?? t('ecn.source.missing')}</h4>
                <span className="text-xs text-carbon-ink-muted">{t(status(row))}</span>
              </div>
              <dl className="grid gap-3 sm:grid-cols-2">
                {row.firstRelease ? (
                  <div><dt>{t('ecn.source.before')}</dt><dd>{row.after?.source ? '—' : t('ecn.source.first')}</dd></div>
                ) : side(row, t('ecn.source.before'), row.before)}
                {side(row, t('ecn.source.after'), row.after)}
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <div>
          <p>{t('ecn.source.unknown')}</p>
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>{t('ecn.source.retry')}</Button>
        </div>
      )}
    </section>
  );
}
