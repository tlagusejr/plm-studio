import React from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { formatUtcDateTime, LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type { Ecn, PdmItemResponse, PdmItemsResponse, PdmScope } from '../../../api/types';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { Button, EmptyState, ErrorBanner, isTemporaryFailure, LoadingState, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery } from '../../../hooks';
import { MissingFileNotice } from '../common/MissingFileNotice';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmReadError } from '../common/PdmReadError';
import { PdmScopeHeader } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';
import { ecoUrl } from '../common/pdmLinks';
import { usePdmScope, type PdmScopeState } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { EcnDenial, isReadDenial, useEcnPageDenial, useEcnReadAccess } from './ecnReadAccess';
import { EcnSourcePanel } from './EcnSourcePanel';
import { EcnImpactEvidence } from './EcoImpactEvidence';

const ECN_SELECTION_KEYS = ['ecn'] as const;

/**
 * Bind scope-less links before starting any detail reads. Drop a displaced scope's selection.
 * Returns true while the address still has to be replaced, so no workspace may mount.
 */
function useEcnScopeBinding({ scopeId, query }: PdmScopeState): boolean {
  const { currentLogin, sessionEpoch } = useSession();
  const [params, setParams] = useSearchParams();
  const requested = params.get('scope');
  const { key: locationKey } = useLocation();
  const navigation = JSON.stringify([currentLogin, sessionEpoch, locationKey]);
  const binding = React.useRef<{ navigation: string; scopeId: string | null } | null>(null);
  const bindSelection = params.has('ecn') && (!requested || requested !== scopeId);
  React.useEffect(() => {
    if (!bindSelection || query.status !== 'ready') return;
    if (binding.current?.navigation !== navigation) binding.current = { navigation, scopeId };
    const next = new URLSearchParams(params);
    if (scopeId) next.set('scope', scopeId);
    else next.delete('scope');
    if (requested || !scopeId || binding.current.scopeId !== scopeId) next.delete('ecn');
    setParams(next, { replace: true });
  }, [bindSelection, navigation, params, query.status, requested, scopeId, setParams]);
  return bindSelection;
}

export const PdmEcnPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(ECN_SELECTION_KEYS);
  const { currentLogin, sessionEpoch } = useSession();
  const { scope, scopeId, query } = scopeState;
  const key = JSON.stringify([currentLogin, sessionEpoch, scopeId]);
  const denial = useEcnPageDenial(key, scopeState);
  const bindingSelection = useEcnScopeBinding(scopeState);

  return (
    <div className="space-y-6" data-testid="pdm-ecn-page">
      <PdmScopeHeader
        scopeState={{ ...scopeState, reloadScopes: denial.reloadScopes }}
        title="ECN (엔지니어링 변경 통지)"
        description="ECO 최종 승인 때 한 건만 생성되는 발행 기록입니다. ECN은 읽기 전용이며 생성 후 바뀌지 않습니다."
      />
      {bindingSelection ? null : denial.error ? (
        <ErrorBanner error={denial.error} />
      ) : scope ? (
        <EcnDenial.Provider key={key} value={denial.deny}>
          <EcnWorkspace scope={scope} scopeStatus={query.status} onRetryScope={() => void denial.reloadScopes()} />
        </EcnDenial.Provider>
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const EcnWorkspace: React.FC<{
  scope: PdmScope;
  scopeStatus: PdmScopeState['query']['status'];
  onRetryScope: () => void;
}> = ({ scope, scopeStatus, onRetryScope }) => {
  const locale = useCurrentLocale();
  const { userDisplayName } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const ecnParam = searchParams.get('ecn');

  const listQuery = useScopedQuery<PdmItemsResponse<Ecn>>({
    scopeId: scope.id,
    targetId: 'ecns',
    load: (ctx) => pdmApi.listEcns(scope.id, ctx),
  });
  useEcnReadAccess(listQuery.error);
  const ecns = listQuery.data?.items ?? [];
  // A transient list failure says nothing about the separately authorized notice. A denial still hides everything.
  const listSettled = listQuery.status === 'ready' || (listQuery.status === 'error' && !isReadDenial(listQuery.error));

  const selectEcn = (ecnId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('scope', scope.id);
    next.set('ecn', ecnId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-carbon-hairline bg-carbon-canvas min-w-0" aria-label="ECN 목록">
        <div className="p-3 border-b border-carbon-hairline bg-carbon-surface-1 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-carbon-ink">ECN 목록</h2>
          <Button variant="tertiary" size="sm" data-testid="pdm-ecn-refresh-btn" onClick={() => void listQuery.reload()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
        </div>
        <PdmReadError query={listQuery} />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECN 목록을 불러오는 중입니다..." />
          </div>
        ) : listQuery.data === null ? (
          <p className="p-3 text-xs text-carbon-ink-muted" data-testid="pdm-ecn-list-failed">{translate(locale, 'ecn.list.failed')}</p>
        ) : ecns.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title="발행된 ECN이 없습니다."
              description="ECO를 만들어 결재를 마치면 최종 승인 때 ECN이 한 건 생성됩니다."
            />
          </div>
        ) : (
          <ul className="divide-y divide-carbon-hairline" data-testid="pdm-ecn-list">
            {ecns.map((ecn) => {
              const selected = ecn.id === ecnParam;
              return (
                <li key={ecn.id}>
                  <button
                    type="button"
                    data-testid={`pdm-ecn-row-${ecn.id}`}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => selectEcn(ecn.id)}
                    className={`w-full text-left p-3 space-y-1 transition-colors ${
                      selected ? 'bg-carbon-selected border-l-4 border-l-carbon-accent' : 'bg-carbon-canvas hover:bg-carbon-hover'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{ecn.number}</span>
                      <StatusBadge tone="success" label="발행됨" />
                    </div>
                    <p className="text-xs text-carbon-ink">{ecn.title}</p>
                    <p className="text-[11px] text-carbon-ink-muted">
                      ECO <span className="font-mono-num">{ecn.ecoNumber}</span> · 대상 {ecn.items.length}건
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-carbon-hairline bg-carbon-canvas p-4 min-w-0" aria-label="ECN 상세">
        {ecnParam ? (
          <EcnDetail
            historyEnabled={scopeStatus === 'ready' && listSettled}
            onRetryScope={scopeStatus === 'error' ? onRetryScope : undefined}
            scope={scope}
            ecnId={ecnParam}
            userDisplayName={userDisplayName}
          />
        ) : (
          <EmptyState
            title="ECN을 선택하세요."
            description="왼쪽 목록에서 ECN을 선택하면 발행 대상과 개정 정보를 확인할 수 있습니다."
          />
        )}
      </section>
    </div>
  );
};

const EcnDetail: React.FC<{
  scope: PdmScope;
  ecnId: string;
  historyEnabled: boolean;
  /** Set only while the scope check itself has failed. */
  onRetryScope?: () => void;
  userDisplayName: (id: string | null | undefined) => string;
}> = ({ scope, ecnId, userDisplayName, historyEnabled, onRetryScope }) => {
  const locale = useCurrentLocale();
  const detailQuery = useScopedQuery<PdmItemResponse<Ecn>>({
    scopeId: scope.id,
    targetId: `ecn:${ecnId}`,
    load: (ctx) => pdmApi.getEcn(scope.id, ecnId, ctx),
  });
  useEcnReadAccess(detailQuery.error);
  // 발행된 ECN은 바뀌지 않으므로 잠깐의 실패에는 그대로 둔다. 그 밖의 실패에는 읽을 수 없는 내용을 남기지 않는다.
  const ecn = detailQuery.error && !isTemporaryFailure(detailQuery.error) ? null : detailQuery.data?.item ?? null;

  return (
    <div className="space-y-4" data-testid="pdm-ecn-detail">
      <PdmReadError query={{ ...detailQuery, data: ecn }} failed="ECN 상세를 불러오지 못했습니다." />
      {detailQuery.status === 'loading' ? (
        <LoadingState label="ECN 상세를 불러오는 중입니다..." />
      ) : ecn ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-carbon-hairline pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">{ecn.number}</span>
                <StatusBadge tone="success" label="발행됨 · 변경 불가" />
              </div>
              <h2 className="text-lg font-semibold text-carbon-ink mt-1">{ecn.title}</h2>
              <p className="text-xs text-carbon-ink-muted mt-1">
                ECO <span className="font-mono-num">{ecn.ecoNumber}</span> · 발행자 {userDisplayName(ecn.issuedBy)} · 발행 시각{' '}
                <span className="font-mono-num">{formatUtcDateTime(ecn.issuedAt)}</span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="tertiary" size="sm" data-testid="pdm-ecn-detail-refresh" onClick={() => void detailQuery.reload()}>
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                다시 조회
              </Button>
              <Link
                to={ecoUrl(scope.id, ecn.ecoId)}
                className="text-xs text-carbon-accent hover:underline inline-flex items-center gap-1"
                data-testid="pdm-ecn-eco-link"
              >
                ECO 열기
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>
          <TableScroll label="ECN 대상 표" className="border border-carbon-hairline" data-testid="pdm-ecn-items">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                  <th className="py-2 px-3 font-semibold">유형</th>
                  <th className="py-2 px-3 font-semibold">번호</th>
                  <th className="py-2 px-3 font-semibold">이름</th>
                  <th className="py-2 px-3 font-semibold">이전 개정</th>
                  <th className="py-2 px-3 font-semibold">발행 개정</th>
                </tr>
              </thead>
              <tbody>
                {ecn.items.map((entry) => (
                  <tr key={`${entry.entityType}:${entry.entityId}`} className="border-b border-carbon-hairline">
                    <td className="py-2 px-3 font-mono-num">{entry.usage ?? entry.entityType}</td>
                    <td className="cell-number py-2 px-3 font-mono-num">{entry.number}</td>
                    <td className="cell-name py-2 px-3">{entry.name}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {entry.from
                        ? `${formatPdmRevisionLabel(entry.from.revisionLabel, entry.from.iteration)} · ${LIFECYCLE_LABELS[entry.from.state]}`
                        : '—'}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {formatPdmRevisionLabel(entry.to.revisionLabel, entry.to.iteration)} · {LIFECYCLE_LABELS[entry.to.state]}{' '}
                      <MissingFileNotice fileAttached={entry.fileAttached} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
          <p className="text-[11px] text-carbon-ink-muted">
            ECN은 ECO당 한 건만 생성되며 발행된 개정과 ECN 내용은 이후 바뀌지 않습니다.
          </p>
          {onRetryScope && ecn.items.some((item) => item.usage === 'MBOM') && (
            <div role="alert" className="space-y-2 text-sm" data-testid="ecn-source-paused">
              <p>{translate(locale, 'ecn.source.paused')}</p>
              <Button variant="tertiary" size="sm" onClick={onRetryScope}>{translate(locale, 'ecn.source.retry')}</Button>
            </div>
          )}
          {historyEnabled && detailQuery.status === 'ready' && ecn.items.some((item) => item.usage === 'MBOM') && (
            <EcnSourcePanel scopeId={scope.id} ecnId={ecn.id} />
          )}
          <EcnImpactEvidence scopeId={scope.id} ecn={ecn} />
        </>
      ) : null}
    </div>
  );
};

export default PdmEcnPage;
