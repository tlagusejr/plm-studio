import React, { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { ApiError, isAbortError, type RequestContext } from '../../../api/client';
import { pdmApi } from '../../../api/pdm';
import type { Approval, BomDetail, Eco, EcoImpactEvidence, EcoItem, PdmItemResponse } from '../../../api/types';
import { Button, StatusBadge } from '../../../components/CarbonUI';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';
import { bomUrl } from '../common/pdmLinks';
import { LINK, WRAP } from './EcoImpactPanel';

/** 화면 전체에서 한꺼번에 보내는 MBOM 상세 조회의 최대 수. 나머지는 차례를 기다린다. */
export const MBOM_WARNING_CONCURRENCY = 4;

let running = 0;
const waiting: Array<() => void> = [];

async function inTurn<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  // 끝난 조회가 자리를 바로 넘겨주므로 기다린 쪽은 running을 다시 세지 않는다.
  if (running >= MBOM_WARNING_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else running += 1;
  try {
    // 기다리는 동안 화면이 바뀌었으면 요청하지 않는다.
    signal?.throwIfAborted();
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/** ECO 대상에 적힌 MBOM 개정. */
export interface MbomTarget {
  bomId: string;
  revisionId: string;
  number: string;
  name: string;
  /** 예: A.1. 개정 이름을 모르면 null이다. */
  revision: string | null;
}

interface Counts {
  /** 원본 없음 행. */
  unmapped: number;
  /** 수량이 다른 묶음에 든 MBOM 행. MBOM 화면과 같은 수이며 비교할 수 없는 묶음의 행은 세지 않는다. */
  different: number;
  /** 연결되지 않은 원본 행. */
  unmappedSource: number;
}

type Outcome = { kind: 'ok'; counts: Counts } | { kind: 'failed' } | { kind: 'forbidden' };

const failure = (error: unknown): Outcome => ({ kind: error instanceof ApiError && error.status === 403 ? 'forbidden' : 'failed' });
const hasWarning = ({ unmapped, different, unmappedSource }: Counts) => unmapped + different + unmappedSource > 0;
const countsText = ({ unmapped, different, unmappedSource }: Counts) =>
  `원본 없음 ${unmapped}행 · 수량 차이 ${different}행 · 연결되지 않은 원본 ${unmappedSource}행`;

function countsOf(bom: BomDetail): Counts | null {
  const { unmappedLineKeys, unmappedSourceLineKeys, quantityComparisons } = bom;
  // 값이 빠진 응답을 경고 0건으로 읽지 않는다.
  if (!unmappedLineKeys || !unmappedSourceLineKeys || !quantityComparisons) return null;
  return {
    unmapped: unmappedLineKeys.length,
    different: quantityComparisons.reduce((sum, { state, lineKeys }) => (state === 'DIFFERENT' ? sum + lineKeys.length : sum), 0),
    unmappedSource: unmappedSourceLineKeys.length,
  };
}

/** 최신 개정이 아니라 대상에 적힌 개정을 읽는다. 실패도 값으로 돌려줘 하나가 실패해도 나머지를 보여 준다. */
async function loadOutcome(scopeId: string, target: MbomTarget, ctx: RequestContext): Promise<Outcome> {
  try {
    const { item } = await inTurn(ctx.signal, () => pdmApi.getBom(scopeId, target.bomId, target.revisionId, ctx));
    const counts = countsOf(item);
    return counts ? { kind: 'ok', counts } : { kind: 'failed' };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return failure(error);
  }
}

const OutcomeView: React.FC<{ outcome: Outcome }> = ({ outcome }) => {
  if (outcome.kind === 'forbidden') return <StatusBadge tone="neutral" iconType="lock" label="MBOM 경고를 볼 권한 없음" />;
  if (outcome.kind === 'failed') {
    return (
      <>
        <StatusBadge tone="error" label="MBOM 경고를 불러오지 못함" /> <span>경고가 없다는 뜻이 아닙니다.</span>
      </>
    );
  }
  if (!hasWarning(outcome.counts)) return <StatusBadge tone="success" label="MBOM 경고 없음" />;
  return (
    <>
      <StatusBadge tone="warning" label="MBOM 경고" /> <span>{countsText(outcome.counts)}</span>
    </>
  );
};

const MbomLink: React.FC<{ scopeId: string; target: MbomTarget }> = ({ scopeId, target }) => (
  <Link className={LINK} to={bomUrl(scopeId, target.bomId, target.revisionId)}>
    MBOM {target.revision ? `${target.revision} ` : ''}열기<span className="sr-only"> ({target.number})</span>
  </Link>
);

const RetryButton: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <Button variant="tertiary" size="sm" data-testid="mbom-warnings-retry" onClick={onClick}>
    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
    경고 다시 불러오기
  </Button>
);

const LINE = 'flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-carbon-ink min-w-0';

/** ECO 대상 목록의 MBOM 한 건. 초안의 MBOM은 더 고칠 수 있으므로 범위 버전이 바뀌면 다시 읽는다. */
export const EcoTargetMbomWarnings: React.FC<{ scopeId: string; target: MbomTarget; version: number }> = ({ scopeId, target, version }) => {
  const query = useScopedQuery<Outcome>({
    scopeId,
    targetId: `mbom-warnings:${target.bomId}:${target.revisionId}:${version}`,
    load: (ctx) => loadOutcome(scopeId, target, ctx),
  });
  return (
    <div className={LINE} data-testid={`eco-mbom-warnings-${target.bomId}`}>
      <span role="status" className={LINE}>
        {query.status === 'ready' && query.data ? <OutcomeView outcome={query.data} /> : 'MBOM 경고를 불러오는 중입니다.'}
      </span>
      {query.data?.kind === 'failed' && <RetryButton onClick={() => void query.reload()} />}
      <MbomLink scopeId={scopeId} target={target} />
    </div>
  );
};

export const mbomTargetOf = ({ entityId, number, name, to }: EcoItem): MbomTarget => ({
  bomId: entityId,
  revisionId: to.revisionId,
  number,
  name,
  revision: formatPdmRevisionLabel(to.revisionLabel, to.iteration),
});

/**
 * 결재함의 ECO 결재에 나오는 MBOM 경고. MBOM이 몇 개든 요약 한 줄이고, 여러 개면 눌러서 MBOM별로 본다.
 *
 * 대상은 이미 받은 상신 당시 근거에서 읽으므로 MBOM이 없는 ECO는 요청을 더 보내지 않는다.
 * 근거로 알 수 없을 때만 ECO를 한 번 읽는다. 결재 중이거나 승인된 ECO의 대상은 상신한 내용과 같다.
 */
export const ApprovalMbomWarnings: React.FC<{
  approval: Approval;
  evidence: ScopedQuery<PdmItemResponse<EcoImpactEvidence> | null>;
}> = ({ approval, evidence }) => {
  const scopeId = approval.projectId;
  const [open, setOpen] = useState(false);
  const listId = useId();
  // 반려하거나 회수하면 대상을 다시 고칠 수 있어, 지금 읽은 값이 상신한 내용이라고 할 수 없다.
  const frozen = approval.status === 'PENDING' || approval.status === 'APPROVED';
  const stored = evidence.data?.item?.impact?.items.map((item) => item.target);
  const known = stored?.every((item) => item.entityType !== 'BOM' || !!item.usage) ? stored : null;
  const settled = evidence.status === 'ready' || evidence.status === 'error';
  const eco = useScopedQuery<PdmItemResponse<Eco>>({
    scopeId,
    targetId: `mbom-warnings-eco:${approval.id}`,
    enabled: frozen && settled && !known,
    load: (ctx) => pdmApi.getEco(scopeId, approval.subjectRef.entityId, ctx),
  });
  const targets = (known ?? eco.data?.item?.items ?? []).filter(({ usage }) => usage === 'MBOM').map(mbomTargetOf);
  const query = useScopedQuery<Outcome[]>({
    scopeId,
    targetId: `mbom-warnings:${approval.id}:${targets.map((target) => target.revisionId).join()}`,
    enabled: frozen && targets.length > 0,
    load: (ctx) => Promise.all(targets.map((target) => loadOutcome(scopeId, target, ctx))),
  });

  let summary: React.ReactNode;
  let retry: (() => void) | null = null;
  if (targets.length === 0) {
    if ((frozen && !settled) || eco.status === 'loading') summary = 'MBOM이 있는지 확인하는 중입니다.';
    else if (eco.status === 'error') {
      summary = <OutcomeView outcome={failure(eco.error)} />;
      retry = () => void eco.reload();
    } else return null;
  } else if (!frozen) {
    summary = `MBOM ${targets.length}개: 반려되거나 회수된 결재는 상신 당시의 경고를 확인할 수 없습니다.`;
  } else if (query.status !== 'ready' || !query.data) {
    summary = `MBOM ${targets.length}개의 경고를 불러오는 중입니다.`;
  } else {
    summary = targets.length === 1 ? <OutcomeView outcome={query.data[0]} /> : <Totals outcomes={query.data} />;
  }
  if (query.data?.some(({ kind }) => kind === 'failed')) retry = () => void query.reload();

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="border border-carbon-hairline px-3 py-2 space-y-2 min-w-0" aria-label="MBOM 경고" data-testid="approval-mbom-warnings">
      <div className={LINE}>
        <span role="status" className={LINE}>
          {summary}
        </span>
        {retry && <RetryButton onClick={retry} />}
        {frozen && targets.length === 1 && <MbomLink scopeId={scopeId} target={targets[0]} />}
        {frozen && targets.length > 1 && (
          <button
            type="button"
            className={`${LINK} inline-flex items-center gap-1`}
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            data-testid="approval-mbom-warnings-toggle"
            onClick={() => setOpen(!open)}
          >
            <Chevron className="w-3.5 h-3.5" aria-hidden="true" />
            MBOM별로 보기
          </button>
        )}
      </div>
      {open && frozen && targets.length > 1 && (
        <ul id={listId} className="divide-y divide-carbon-hairline border-t border-carbon-hairline" aria-label="MBOM별 경고">
          {targets.map((target, index) => (
            <li key={target.bomId} className={`${LINE} py-1.5`}>
              <span className={`font-semibold ${WRAP}`}>
                <span className="font-mono-num">{target.number}</span> {target.name}
              </span>
              {query.status === 'ready' && query.data && <OutcomeView outcome={query.data[index]} />}
              <MbomLink scopeId={scopeId} target={target} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

/** MBOM 여러 개의 합계. 불러오지 못한 MBOM이 있으면 전체 합계처럼 보이지 않게 그 수를 함께 적는다. */
const Totals: React.FC<{ outcomes: Outcome[] }> = ({ outcomes }) => {
  const counts = outcomes.flatMap((outcome) => (outcome.kind === 'ok' ? [outcome.counts] : []));
  const warned = counts.filter(hasWarning);
  const sum = (key: keyof Counts) => warned.reduce((total, item) => total + item[key], 0);
  const failed = outcomes.filter(({ kind }) => kind === 'failed').length;
  const forbidden = outcomes.filter(({ kind }) => kind === 'forbidden').length;
  return (
    <>
      {warned.length > 0 && <StatusBadge tone="warning" label={`MBOM 경고 ${warned.length}개`} />}{' '}
      {warned.length === 0 && counts.length > 0 && <StatusBadge tone="success" label={`MBOM 경고 없음 ${counts.length}개`} />}{' '}
      {failed > 0 && <StatusBadge tone="error" label={`불러오지 못함 ${failed}개`} />}{' '}
      {forbidden > 0 && <StatusBadge tone="neutral" iconType="lock" label={`볼 권한 없음 ${forbidden}개`} />}{' '}
      <span>
        MBOM {outcomes.length}개
        {warned.length > 0 &&
          ` 중 ${countsText({ unmapped: sum('unmapped'), different: sum('different'), unmappedSource: sum('unmappedSource') })}`}
      </span>
    </>
  );
};
