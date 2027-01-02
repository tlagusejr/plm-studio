import React from 'react';
import { RefreshCw } from 'lucide-react';
import { formatUtcDateTime } from '../../../api/labels';
import { useEcnReadAccess } from './ecnReadAccess';
import { pdmApi } from '../../../api/pdm';
import type { Approval, Ecn, EcoImpactEvidence, PdmItemResponse } from '../../../api/types';
import { Button, ErrorBanner, LoadingState } from '../../../components/CarbonUI';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';
import { toDisplayError } from '../common/pdmHelpers';
import { EcoImpactResult } from './EcoImpactPanel';

type EvidenceQuery = ScopedQuery<PdmItemResponse<EcoImpactEvidence> | null>;

const NOTICE = 'border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink';

const NOTICE_ID = 'approval-impact-notice';

function noticeOf(query: EvidenceQuery): 'partial' | 'failed' | 'loading' | null {
  if (query.data?.item?.impact?.partial) return 'partial';
  if (query.status === 'loading' || query.status === 'refreshing') return 'loading';
  return query.status === 'error' ? 'failed' : null;
}

/** ECO 결재의 상신 당시 근거. 다른 결재에서는 요청하지 않고 null을 돌려준다. 저장된 값이라 결재가 진행돼도 다시 읽지 않는다. */
export function useApprovalImpactEvidence(approval: Approval | null): {
  scopeId: string;
  query: EvidenceQuery;
  /** 승인·반려 버튼의 aria-describedby. 알림이 있을 때만 값이 있다. */
  noticeId: string | undefined;
} | null {
  const eco = approval?.subjectRef.module === 'PDM' && approval.subjectRef.entityType === 'ECO' ? approval : null;
  const scopeId = eco?.projectId ?? '';
  const query: EvidenceQuery = useScopedQuery({
    scopeId,
    targetId: `eco-impact-evidence:${eco?.id ?? ''}`,
    enabled: eco !== null,
    load: (ctx) => pdmApi.getEcoImpactEvidence(scopeId, eco!.subjectRef.entityId, eco!.id, ctx),
  });
  return eco ? { scopeId, query, noticeId: noticeOf(query) ? NOTICE_ID : undefined } : null;
}

/** 결재 버튼 옆의 짧은 알림. 자세한 내용은 위의 근거 영역에 있다. */
export const ApprovalImpactNotice: React.FC<{ query: EvidenceQuery }> = ({ query }) => {
  const notice = noticeOf(query);
  if (notice === 'partial') {
    return (
      <p id={NOTICE_ID} role="status" className={NOTICE} data-testid="approval-impact-partial">
        일부만 계산됨: 이 ECO의 영향은 전개·경로 상한을 넘어 일부만 계산된 채 상신됐습니다. 근거에 없는 상위 조립품도 영향을 받을 수 있습니다.
      </p>
    );
  }
  if (notice === 'failed') {
    return (
      <p id={NOTICE_ID} role="status" className={NOTICE} data-testid="approval-impact-failed">
        상신 당시 영향을 불러오지 못했습니다. 결재는 그대로 할 수 있습니다.
      </p>
    );
  }
  if (notice === 'loading') {
    return (
      <p id={NOTICE_ID} role="status" className="text-xs text-carbon-ink-muted" data-testid="approval-impact-loading">
        상신 당시 영향을 불러오는 중입니다.
      </p>
    );
  }
  return null;
};

/** 상신할 때 저장한 영향 근거. 읽기 전용이며 다시 계산하지 않는다. */
export const EcoImpactEvidenceSection: React.FC<{ scopeId: string; query: EvidenceQuery }> = ({ scopeId, query }) => {
  const evidence = query.data?.item ?? null;
  return (
    <section className="border border-carbon-hairline p-3 space-y-3 min-w-0" aria-label="상신 당시 영향" data-testid="eco-impact-evidence">
      <div>
        <h3 className="text-sm font-semibold text-carbon-ink">상신 당시 영향</h3>
        <p className="text-[11px] text-carbon-ink-muted">
          상신할 때 저장한 값입니다. 뒤에 BOM이나 이름이 바뀌어도 그대로입니다.
          {evidence && (
            <>
              {' '}
              상신 시각 <span className="font-mono-num">{formatUtcDateTime(evidence.submittedAt)}</span>
            </>
          )}
        </p>
      </div>
      <ErrorBanner error={toDisplayError(query.error)} />
      {(query.status === 'loading' || query.status === 'refreshing') && <LoadingState label="상신 당시 영향을 불러오는 중입니다..." />}
      {query.status === 'error' && (
        <div className="space-y-2">
          <p className="text-xs text-carbon-ink-muted">상신 당시 영향을 불러오지 못했습니다. 영향이 없다는 뜻이 아닙니다.</p>
          <Button variant="tertiary" size="sm" data-testid="eco-impact-evidence-retry" onClick={() => void query.reload()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            근거 다시 불러오기
          </Button>
        </div>
      )}
      {query.status === 'ready' && !evidence?.impact && (
        <p className="text-xs text-carbon-ink-muted">근거 없음: 영향을 저장하는 기능이 생기기 전에 상신한 결재입니다. 영향이 없다는 뜻이 아닙니다.</p>
      )}
      {evidence?.impact && (
        // key: 다른 결재로 바뀌면 펼친 대상과 더 보기를 처음 상태로 되돌린다.
        <EcoImpactResult key={evidence.approvalId} scopeId={scopeId} impact={evidence.impact} rootPartNames={evidence.rootPartNames} collapsible />
      )}
    </section>
  );
};

/** ECN을 발행한 최종 승인의 근거. 발행된 ECO는 다시 상신할 수 없으므로 마지막 결재가 최종 승인된 결재다. */
export const EcnImpactEvidence: React.FC<{ scopeId: string; ecn: Ecn }> = ({ scopeId, ecn }) => {
  const query: EvidenceQuery = useScopedQuery({
    scopeId,
    targetId: `ecn-impact-evidence:${ecn.id}`,
    load: async (ctx) => {
      const eco = await pdmApi.getEco(scopeId, ecn.ecoId, ctx);
      return eco.item.lastApprovalId ? pdmApi.getEcoImpactEvidence(scopeId, ecn.ecoId, eco.item.lastApprovalId, ctx) : null;
    },
  });
  useEcnReadAccess(query.error);
  return <EcoImpactEvidenceSection scopeId={scopeId} query={query} />;
};
