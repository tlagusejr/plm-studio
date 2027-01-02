import React from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { formatUtcDateTime, LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type { Ecn, PdmItemResponse, PdmItemsResponse, PdmScope } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery } from '../../../hooks';
import { PdmNoScope } from '../common/PdmNoScope';
import { PdmScopeHeader } from '../common/PdmScopeHeader';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';
import { ecoUrl } from '../common/pdmLinks';
import { usePdmScope } from '../common/usePdmScope';
import { useResetSelectionOnUserSwitch } from '../common/useResetSelectionOnUserSwitch';
import { ApiError } from '../../../api/client';
import { EcnDenial, useEcnReadAccess } from './ecnReadAccess';
import { EcnSourcePanel } from './EcnSourcePanel';
import { EcnImpactEvidence } from './EcoImpactEvidence';

const ECN_SELECTION_KEYS = ['ecn'] as const;

export const PdmEcnPage: React.FC = () => {
  const scopeState = usePdmScope();
  useResetSelectionOnUserSwitch(ECN_SELECTION_KEYS);
  const { currentLogin, sessionEpoch } = useSession();
  const [params, setParams] = useSearchParams();
  const { scope, scopeId, query, reloadScopes } = scopeState;
  const key = JSON.stringify([currentLogin, sessionEpoch, scopeId]);
  const [denied, setDenied] = React.useState<{ key: string; error: ApiError; retryFrom?: PdmScope } | null>(null);
  const blocked = denied?.key === key && (!denied.retryFrom || denied.retryFrom === scope);
  const recheck = blocked && !denied.retryFrom;
  React.useEffect(() => {
    if (recheck) void reloadScopes();
  }, [recheck, reloadScopes]);
  React.useEffect(() => {
    if (denied && !blocked) setDenied(null);
  }, [denied, blocked]);

  // Bind scope-less links before starting any detail reads. Drop a displaced scope's selection.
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

  React.useLayoutEffect(() => {
    const error = query.error;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      setDenied({ key, error, retryFrom: scope ?? undefined });
    }
  }, [query.error, scope, key]);

  return (
    <div className="space-y-6" data-testid="pdm-ecn-page">
      <PdmScopeHeader
        scopeState={blocked ? {
          ...scopeState,
          reloadScopes: () => {
            if (scope) setDenied({ ...denied, retryFrom: scope });
            return reloadScopes();
          },
        } : scopeState}
        title="ECN (엔지니어링 변경 통지)"
        description="ECO 최종 승인 때 한 건만 생성되는 발행 기록입니다. ECN은 읽기 전용이며 생성 후 바뀌지 않습니다."
      />
      {bindSelection ? null : blocked ? (
        <ErrorBanner error={denied.error} />
      ) : scope ? (
        <EcnDenial.Provider key={key} value={(error) => setDenied({ key, error })}>
          <EcnWorkspace scope={scope} scopeReady={query.status === 'ready'} />
        </EcnDenial.Provider>
      ) : (
        <PdmNoScope scopeState={scopeState} />
      )}
    </div>
  );
};

const EcnWorkspace: React.FC<{ scope: PdmScope; scopeReady: boolean }> = ({ scope, scopeReady }) => {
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

  const selectEcn = (ecnId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('scope', scope.id);
    next.set('ecn', ecnId);
    setSearchParams(next);
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      <section className="xl:col-span-4 border border-[#e0e0e0] bg-white min-w-0" aria-label="ECN 목록">
        <div className="p-3 border-b border-[#e0e0e0] bg-[#f4f4f4] flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#161616]">ECN 목록</h2>
          <Button variant="tertiary" size="sm" data-testid="pdm-ecn-refresh-btn" onClick={() => void listQuery.reload()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
        </div>
        <ErrorBanner error={toDisplayError(listQuery.error)} onReload={() => void listQuery.reload()} />
        {listQuery.status === 'loading' ? (
          <div className="p-3">
            <LoadingState label="ECN 목록을 불러오는 중입니다..." />
          </div>
        ) : ecns.length === 0 ? (
          <div className="p-3">
            <EmptyState
              title="발행된 ECN이 없습니다."
              description="ECO를 만들어 결재를 마치면 최종 승인 때 ECN이 한 건 생성됩니다."
            />
          </div>
        ) : (
          <ul className="divide-y divide-[#e0e0e0]" data-testid="pdm-ecn-list">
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
                      selected ? 'bg-[#edf5ff] border-l-4 border-l-[#0f62fe]' : 'bg-white hover:bg-[#f4f4f4]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-num text-sm font-semibold text-[#161616] [overflow-wrap:anywhere]">{ecn.number}</span>
                      <StatusBadge tone="success" label="발행됨" />
                    </div>
                    <p className="text-xs text-[#161616]">{ecn.title}</p>
                    <p className="text-[11px] text-[#525252]">
                      ECO <span className="font-mono-num">{ecn.ecoNumber}</span> · 대상 {ecn.items.length}건
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="xl:col-span-8 border border-[#e0e0e0] bg-white p-4 min-w-0" aria-label="ECN 상세">
        {ecnParam ? (
          <EcnDetail
            historyEnabled={scopeReady && listQuery.status === 'ready'}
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
  userDisplayName: (id: string | null | undefined) => string;
}> = ({ scope, ecnId, userDisplayName, historyEnabled }) => {
  const detailQuery = useScopedQuery<PdmItemResponse<Ecn>>({
    scopeId: scope.id,
    targetId: `ecn:${ecnId}`,
    load: (ctx) => pdmApi.getEcn(scope.id, ecnId, ctx),
  });
  useEcnReadAccess(detailQuery.error);
  const ecn = detailQuery.error ? null : detailQuery.data?.item ?? null;

  return (
    <div className="space-y-4" data-testid="pdm-ecn-detail">
      {detailQuery.status === 'loading' ? (
        <LoadingState label="ECN 상세를 불러오는 중입니다..." />
      ) : ecn ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e0e0e0] pb-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-num text-sm font-semibold text-[#161616] [overflow-wrap:anywhere]">{ecn.number}</span>
                <StatusBadge tone="success" label="발행됨 · 변경 불가" />
              </div>
              <h2 className="text-lg font-semibold text-[#161616] mt-1">{ecn.title}</h2>
              <p className="text-xs text-[#525252] mt-1">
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
                className="text-xs text-[#0f62fe] hover:underline inline-flex items-center gap-1"
                data-testid="pdm-ecn-eco-link"
              >
                ECO 열기
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>
          <TableScroll label="ECN 대상 표" className="border border-[#e0e0e0]" data-testid="pdm-ecn-items">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-[#525252]">
                  <th className="py-2 px-3 font-semibold">유형</th>
                  <th className="py-2 px-3 font-semibold">번호</th>
                  <th className="py-2 px-3 font-semibold">이름</th>
                  <th className="py-2 px-3 font-semibold">이전 개정</th>
                  <th className="py-2 px-3 font-semibold">발행 개정</th>
                </tr>
              </thead>
              <tbody>
                {ecn.items.map((entry) => (
                  <tr key={`${entry.entityType}:${entry.entityId}`} className="border-b border-[#e0e0e0]">
                    <td className="py-2 px-3 font-mono-num">{entry.usage ?? entry.entityType}</td>
                    <td className="cell-number py-2 px-3 font-mono-num">{entry.number}</td>
                    <td className="cell-name py-2 px-3">{entry.name}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {entry.from
                        ? `${formatPdmRevisionLabel(entry.from.revisionLabel, entry.from.iteration)} · ${LIFECYCLE_LABELS[entry.from.state]}`
                        : '—'}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {formatPdmRevisionLabel(entry.to.revisionLabel, entry.to.iteration)} · {LIFECYCLE_LABELS[entry.to.state]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
          <p className="text-[11px] text-[#525252]">
            ECN은 ECO당 한 건만 생성되며 발행된 개정과 ECN 내용은 이후 바뀌지 않습니다.
          </p>
          {historyEnabled && detailQuery.status === 'ready' && ecn.items.some((item) => item.usage === 'MBOM') && (
            <EcnSourcePanel scopeId={scope.id} ecnId={ecn.id} />
          )}
          <EcnImpactEvidence scopeId={scope.id} ecn={ecn} />
        </>
      ) : (
        <div className="space-y-3">
          <ErrorBanner error={toDisplayError(detailQuery.error)} onReload={() => void detailQuery.reload()} />
        </div>
      )}
    </div>
  );
};

export default PdmEcnPage;
