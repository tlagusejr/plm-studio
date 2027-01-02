import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { BOM_DIFF_KIND_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDiffEntry,
  BomLineView,
  Eco,
  EcoImpact,
  EcoImpactItem,
  EcoImpactStatus,
  EcoItem,
  PdmItemResponse,
  WhereUsedPath,
  WhereUsedStep,
} from '../../../api/types';
import { Button, ErrorBanner, LoadingState, StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { useScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';
import { MissingFileNotice } from '../common/MissingFileNotice';
import { bomUrl, documentUrl, partUrl } from '../common/pdmLinks';
import { useEcnReadAccess } from './ecnReadAccess';

/** 처음 그리는 경로·행 수와 "더 보기" 한 번에 늘리는 수. 상한(20,000단계)까지의 응답을 한꺼번에 그리지 않는다. */
export const IMPACT_FIRST_ROWS = 20;
export const IMPACT_MORE_ROWS = 50;
/** 저장된 근거의 대상이 이 수 이상이거나 펼쳐질 행이 이 수 이상이면 대상마다 한 줄 요약으로 접는다. */
export const IMPACT_COLLAPSE_TARGETS = 3;
export const IMPACT_COLLAPSE_ROWS = 4;

export const LINK = 'text-carbon-accent underline underline-offset-2';
/** 긴 번호·이름은 칸 안에서 줄을 바꾼다. */
export const WRAP = 'min-w-0 [overflow-wrap:anywhere]';

const TYPE_LABELS: Record<string, string> = { PART: '품목', BOM: 'BOM', DOCUMENT: '문서' };

/** BOM은 서버가 준 용도로 구분한다. 용도가 없는 저장된 근거는 추측하지 않고 BOM으로 둔다. */
const typeLabel = ({ usage, entityType }: EcoItem) => usage ?? TYPE_LABELS[entityType] ?? entityType;

type ViewState = 'NO_IMPACT' | 'NO_LINE_CHANGES' | 'IMPACT' | Exclude<EcoImpactStatus, 'CALCULATED'>;

const STATE_BADGES: Record<ViewState, { tone: BadgeTone; label: string }> = {
  IMPACT: { tone: 'info', label: '영향 있음' },
  NO_IMPACT: { tone: 'success', label: '영향 없음' },
  NO_LINE_CHANGES: { tone: 'neutral', label: '직속 행 변경 없음' },
  FIRST_RELEASE: { tone: 'neutral', label: '첫 발행' },
  NOT_APPLICABLE: { tone: 'neutral', label: '계산 대상 아님' },
  PARTIAL: { tone: 'warning', label: '일부만 계산됨' },
};

function viewState(item: EcoImpactItem): ViewState {
  if (item.status !== 'CALCULATED') return item.status;
  if (item.lineChanges !== null) {
    return item.lineChanges.length > 0 ? 'IMPACT' : 'NO_LINE_CHANGES';
  }
  return (item.usedIn?.length ?? 0) > 0 ? 'IMPACT' : 'NO_IMPACT';
}

const shortLineKey = (lineKey: string): string => (lineKey.length > 8 ? lineKey.slice(0, 8) : lineKey);

function targetUrl(scopeId: string, target: EcoItem, revisionId: string): string {
  if (target.entityType === 'PART') return partUrl(scopeId, target.entityId, revisionId);
  if (target.entityType === 'BOM') return bomUrl(scopeId, target.entityId, revisionId);
  return documentUrl(scopeId, target.entityId, revisionId);
}

/** 비교할 때마다 정렬기를 만들면 경로가 수천 개일 때 화면이 멈추므로 한 번만 만든다. */
const { compare: compareText } = new Intl.Collator('ko', { numeric: true });

/**
 * 직속 상위부터 차례로 비교한다. 같은 BOM을 거치는 경로는 모아 두고, 그 안에서는 최신 발행본을 이전 개정보다 앞에,
 * 이전 개정끼리는 새 것부터 둔다.
 */
export function sortPaths(paths: WhereUsedPath[], superseded: ReadonlySet<string>): WhereUsedPath[] {
  const compareStep = (a: WhereUsedStep, b: WhereUsedStep) =>
    compareText(a.rootPartNumber, b.rootPartNumber) ||
    compareText(a.bomId, b.bomId) ||
    Number(superseded.has(a.bomRevisionId)) - Number(superseded.has(b.bomRevisionId)) ||
    compareText(b.revisionLabel, a.revisionLabel) ||
    b.iteration - a.iteration ||
    compareText(a.lineKey, b.lineKey);
  return [...paths].sort((a, b) => {
    for (let i = 0; i < Math.min(a.steps.length, b.steps.length); i += 1) {
      const result = compareStep(a.steps[i], b.steps[i]);
      if (result !== 0) return result;
    }
    return a.steps.length - b.steps.length;
  });
}

/**
 * ECO 상세의 "변경 영향". 서버는 저장된 대상으로 계산하므로 범위 버전이 바뀌면(저장·충돌 해결·상신 등) 다시 조회한다.
 * 사용자·범위·ECO·버전이 바뀌면 이전 결과와 늦게 온 응답은 useScopedQuery가 버린다.
 */
export const EcoImpactPanel: React.FC<{
  scopeId: string;
  eco: Eco;
  version: number;
  /** 저장하지 않은 초안 변경이 있다. */
  dirty: boolean;
}> = ({ scopeId, eco, version, dirty }) => {
  const query = useScopedQuery<PdmItemResponse<EcoImpact>>({
    scopeId,
    targetId: `eco-impact:${eco.id}:${version}`,
    load: (ctx) => pdmApi.getEcoImpact(scopeId, eco.id, ctx),
  });
  useEcnReadAccess(query.error);
  const impact = query.data?.item ?? null;
  const busy = query.status === 'loading' || query.status === 'refreshing';
  const reloadBtnId = useId();
  const restoreReloadFocusRef = useRef(false);
  useEffect(() => {
    restoreReloadFocusRef.current = false;
  }, [scopeId, eco.id]);
  useEffect(() => {
    if (busy || !restoreReloadFocusRef.current) return;
    restoreReloadFocusRef.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || active.matches(':disabled')) {
      document.getElementById(reloadBtnId)?.focus();
    }
  }, [busy, reloadBtnId]);
  // 다시 계산에 실패한 뒤 남은 결과. 다시 시도하는 동안에도 표시가 남고, 새 결과를 받으면 값이 달라져 사라진다.
  const [staleImpact, setStaleImpact] = useState<EcoImpact | null>(null);
  useEffect(() => {
    if (query.status === 'error') setStaleImpact(impact);
  }, [query.status, impact]);
  const stale = impact !== null && impact === staleImpact;

  return (
    <section className="border border-carbon-hairline p-3 space-y-3 min-w-0" aria-label="변경 영향" data-testid="pdm-eco-impact">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-carbon-ink">변경 영향</h3>
          <p className="text-[11px] text-carbon-ink-muted">저장된 대상을 기준으로 계산합니다. 상위 경로는 직속 상위부터 보여 줍니다.</p>
        </div>
        <Button
          id={reloadBtnId}
          variant="tertiary"
          size="sm"
          data-testid="pdm-eco-impact-reload"
          disabled={busy}
          onClick={() => {
            restoreReloadFocusRef.current = true;
            void query.reload();
          }}
        >
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          영향 다시 계산
        </Button>
      </div>

      {dirty && (
        <p role="status" className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink">
          저장하지 않은 변경이 있습니다. 아래 영향은 마지막으로 저장한 내용 기준입니다.
        </p>
      )}

      <ErrorBanner error={toDisplayError(query.error)} onReload={() => void query.reload()} />

      {busy && <LoadingState label="변경 영향을 계산하는 중입니다..." />}

      {/* 낭독기가 놓치지 않도록 영역은 늘 두고 글만 넣는다. 비었을 때는 자리를 차지하지 않는다. */}
      <div role="status" className="!mt-0" data-testid="pdm-eco-impact-stale">
        {stale && (
          <p className="mt-3 border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink">
            아래는 이전 계산 결과입니다. 지금의 영향과 다를 수 있습니다.
          </p>
        )}
      </div>

      {!impact ? (
        query.status === 'error' && <p className="text-xs text-carbon-ink-muted">영향을 확인하지 못했습니다. 영향이 없다는 뜻이 아닙니다.</p>
      ) : (
        <EcoImpactResult scopeId={scopeId} impact={impact} />
      )}
    </section>
  );
};

/** 펼쳤을 때 그릴 행 수. 경로는 단계마다 한 줄씩 차지하므로 단계로 센다. */
function openRows(items: EcoImpactItem[]): number {
  return items.reduce(
    (sum, item) => sum + (item.usedIn ?? []).reduce((steps, path) => steps + path.steps.length, 0) + (item.lineChanges?.length ?? 0),
    0,
  );
}

const shouldCollapse = (items: EcoImpactItem[]) => items.length >= IMPACT_COLLAPSE_TARGETS || openRows(items) >= IMPACT_COLLAPSE_ROWS;

/** 영향의 내용만 그린다. 지금 계산한 값과 상신할 때 저장한 근거가 같이 쓴다. */
export const EcoImpactResult: React.FC<{
  scopeId: string;
  impact: EcoImpact;
  /** 경로의 rootPartRevisionId → 품목 이름. 저장된 근거에만 있다. */
  rootPartNames?: Record<string, string> | null;
  /** 대상이나 행이 많으면 한 줄 요약으로 접는다. 결재 버튼이 멀리 밀리지 않아야 하는 화면에서 쓴다. */
  collapsible?: boolean;
}> = ({ scopeId, impact, rootPartNames = null, collapsible = false }) => (
  <>
    {impact.partial && (
      <p role="status" className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-3 py-2 text-xs text-carbon-ink">
        전개·경로 상한을 넘어 일부만 계산했습니다. 여기에 없는 상위 조립품도 영향을 받을 수 있습니다.
      </p>
    )}
    {impact.items.length === 0 ? (
      <p className="text-xs text-carbon-ink-muted">저장된 변경 대상이 없어 계산할 영향이 없습니다.</p>
    ) : collapsible && shouldCollapse(impact.items) ? (
      <CollapsedTargets scopeId={scopeId} items={impact.items} rootPartNames={rootPartNames} />
    ) : (
      <ul className="space-y-3">
        {impact.items.map((item) => (
          <ImpactTarget key={`${item.target.entityType}:${item.target.entityId}`} scopeId={scopeId} item={item} rootPartNames={rootPartNames} />
        ))}
      </ul>
    )}
  </>
);

type PartNames = Record<string, string> | null;

const TARGET_BODY = 'p-2.5 space-y-2 text-xs text-carbon-ink';

const TargetRevisions: React.FC<{ scopeId: string; target: EcoItem }> = ({ scopeId, target }) => (
  <p className="flex flex-wrap gap-x-3 gap-y-1">
    {target.from && (
      <Link className={LINK} to={targetUrl(scopeId, target, target.from.revisionId)}>
        변경 전 {formatPdmRevisionLabel(target.from.revisionLabel, target.from.iteration)}
      </Link>
    )}
    <Link className={LINK} to={targetUrl(scopeId, target, target.to.revisionId)}>
      변경 후 {formatPdmRevisionLabel(target.to.revisionLabel, target.to.iteration)}
    </Link>
    <MissingFileNotice fileAttached={target.fileAttached} />
  </p>
);

/** 대상 하나의 영향 내용. 펼친 카드와 접었다 편 요약이 같이 쓴다. */
const TargetImpact: React.FC<{ scopeId: string; item: EcoImpactItem; rootPartNames: PartNames }> = ({ scopeId, item, rootPartNames }) => {
  const state = viewState(item);
  const type = typeLabel(item.target);
  return (
    <>
      {state === 'FIRST_RELEASE' && <p>변경 전 개정이 없어 비교할 영향이 없습니다.</p>}
      {state === 'NOT_APPLICABLE' && <p>{type}는 영향을 계산하지 않습니다.</p>}
      {state === 'NO_IMPACT' && <p>이 품목의 변경 전 개정을 쓰는 상위 조립품이 없습니다.</p>}
      {state === 'NO_LINE_CHANGES' && (
        <p>변경 전과 후의 직속 BOM 행이 같습니다. 상위 조립품의 사용 영향은 별도로 계산하지 않습니다.</p>
      )}
      {state === 'PARTIAL' && (
        <p>전개·경로 상한을 넘어 일부만 계산했습니다.{!item.usedIn?.length && ' 이 대상의 경로는 보여 줄 수 없습니다.'}</p>
      )}
      {!!item.usedIn?.length && (
        <ImpactPaths scopeId={scopeId} paths={item.usedIn} superseded={item.supersededBomRevisionIds} rootPartNames={rootPartNames} />
      )}
      {!!item.lineChanges?.length && <ImpactLines scopeId={scopeId} entries={item.lineChanges} />}
    </>
  );
};

/** 접힌 요약의 건수. 일부만 계산된 값은 전체처럼 보이지 않게 한다. */
function countText(item: EcoImpactItem): string | null {
  if (item.status === 'PARTIAL') return item.usedIn?.length ? `상위 경로 ${item.usedIn.length}건 이상` : '상위 경로 확인 못 함';
  if (item.lineChanges) return `BOM 행 차이 ${item.lineChanges.length}건`;
  return item.usedIn ? `상위 경로 ${item.usedIn.length}건` : null;
}

const usesSuperseded = (item: EcoImpactItem) => !!item.supersededBomRevisionIds?.length;

/** 대상마다 한 줄 요약만 보여 주고 누르면 펼친다. 아직 그리지 않은 대상의 상태도 맨 위 집계로 알린다. */
const CollapsedTargets: React.FC<{ scopeId: string; items: EcoImpactItem[]; rootPartNames: PartNames }> = ({ scopeId, items, rootPartNames }) => {
  const { limit, listRef, more } = useShowMore<HTMLUListElement>(items.length, '대상 더 보기');
  const states = items.map(viewState);
  const totals = (Object.keys(STATE_BADGES) as ViewState[])
    .map((state) => ({ label: STATE_BADGES[state].label, count: states.filter((s) => s === state).length }))
    .concat({ label: '이전 개정을 통해 사용 중', count: items.filter(usesSuperseded).length })
    .filter(({ count }) => count > 0);
  return (
    <>
      <p className="text-xs text-carbon-ink" data-testid="eco-impact-totals">
        <span className="font-semibold">대상 {items.length}개</span>
        {totals.map(({ label, count }) => ` · ${label} ${count}개`).join('')}
      </p>
      <ul ref={listRef} className="space-y-1.5" aria-label="대상별 영향">
        {items.slice(0, limit).map((item) => (
          <CollapsedTarget key={`${item.target.entityType}:${item.target.entityId}`} scopeId={scopeId} item={item} rootPartNames={rootPartNames} />
        ))}
      </ul>
      {more}
    </>
  );
};

const CollapsedTarget: React.FC<{ scopeId: string; item: EcoImpactItem; rootPartNames: PartNames }> = ({ scopeId, item, rootPartNames }) => {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { target } = item;
  const badge = STATE_BADGES[viewState(item)];
  const type = typeLabel(target);
  const count = countText(item);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li tabIndex={-1} className="border border-carbon-hairline min-w-0" aria-label={`${type} ${target.number} 영향`}>
      <h4>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={() => setOpen(!open)}
          className="w-full flex items-start gap-2 bg-carbon-surface-1 hover:bg-carbon-hover-strong p-2 text-left text-xs text-carbon-ink"
        >
          <Chevron className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="flex flex-1 flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
            <span className={`font-semibold ${WRAP}`}>
              {type} <span className="font-mono-num">{target.number}</span> {target.name}
            </span>{' '}
            <StatusBadge tone={badge.tone} label={badge.label} />{' '}
            {usesSuperseded(item) && <StatusBadge tone="warning" label="이전 개정을 통해 사용 중" />}{' '}
            {count && <span className="text-carbon-ink-muted">{count}</span>}
            <MissingFileNotice fileAttached={target.fileAttached} />
          </span>
        </button>
      </h4>
      {open && (
        <div id={bodyId} className={TARGET_BODY}>
          <TargetRevisions scopeId={scopeId} target={target} />
          <TargetImpact scopeId={scopeId} item={item} rootPartNames={rootPartNames} />
        </div>
      )}
    </li>
  );
};

const ImpactTarget: React.FC<{ scopeId: string; item: EcoImpactItem; rootPartNames: PartNames }> = ({ scopeId, item, rootPartNames }) => {
  const { target } = item;
  const state = viewState(item);
  const badge = STATE_BADGES[state];
  const type = typeLabel(target);
  return (
    <li className="border border-carbon-hairline min-w-0" aria-label={`${type} ${target.number} 영향`}>
      <div className="bg-carbon-surface-1 p-2.5 space-y-1 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={badge.tone} label={badge.label} />
          <h4 className={`font-semibold text-carbon-ink ${WRAP}`}>
            {type} <span className="font-mono-num">{target.number}</span> {target.name}
          </h4>
        </div>
        <TargetRevisions scopeId={scopeId} target={target} />
      </div>
      <div className={TARGET_BODY}>
        <TargetImpact scopeId={scopeId} item={item} rootPartNames={rootPartNames} />
      </div>
    </li>
  );
};

/** 긴 목록을 나눠 그린다. 더 보기를 누르면 새로 나온 첫 항목으로 초점을 옮긴다. */
function useShowMore<T extends HTMLElement = HTMLOListElement>(total: number, label = '더 보기') {
  const [limit, setLimit] = useState(IMPACT_FIRST_ROWS);
  const listRef = useRef<T>(null);
  const focusRef = useRef<number | null>(null);
  useEffect(() => {
    if (focusRef.current === null) return;
    (listRef.current?.children[focusRef.current] as HTMLElement | undefined)?.focus();
    focusRef.current = null;
  }, [limit]);
  const more =
    total > limit ? (
      <Button
        variant="tertiary"
        size="sm"
        onClick={() => {
          focusRef.current = limit;
          setLimit(limit + IMPACT_MORE_ROWS);
        }}
      >
        {label} ({limit} / {total})
      </Button>
    ) : null;
  return { limit, listRef, more };
}

const ImpactPaths: React.FC<{ scopeId: string; paths: WhereUsedPath[]; superseded: string[] | null; rootPartNames: PartNames }> = ({
  scopeId,
  paths,
  superseded,
  rootPartNames,
}) => {
  const old = useMemo(() => new Set(superseded), [superseded]);
  const sorted = useMemo(() => sortPaths(paths, old), [paths, old]);
  const { limit, listRef, more } = useShowMore(sorted.length);
  return (
    <>
      <p className="font-semibold">상위 경로 {sorted.length}건</p>
      <ol ref={listRef} className="space-y-2" aria-label="상위 경로">
        {sorted.slice(0, limit).map((path, index) => (
          <li key={index} tabIndex={-1} className="border border-carbon-hairline p-2">
            <p className="text-[11px] text-carbon-ink-muted mb-1">경로 {index + 1}</p>
            <ol className="space-y-1.5">
              {path.steps.map((step, depth) => (
                <li key={`${step.bomRevisionId}:${step.lineKey}:${depth}`} className={`border-l-2 border-carbon-hairline-medium pl-2 space-y-0.5 ${WRAP}`}>
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Link className={`${LINK} font-mono-num`} to={partUrl(scopeId, step.rootPartId, step.rootPartRevisionId)}>
                      품목 {step.rootPartNumber}
                    </Link>
                    {rootPartNames?.[step.rootPartRevisionId] && <span>{rootPartNames[step.rootPartRevisionId]}</span>}
                    <Link className={LINK} to={bomUrl(scopeId, step.bomId, step.bomRevisionId)}>
                      BOM {formatPdmRevisionLabel(step.revisionLabel, step.iteration)}
                      <span className="sr-only"> ({step.rootPartNumber})</span>
                    </Link>
                    <span className="text-carbon-ink-muted">
                      수량 {step.quantity} · 행{' '}
                      <span className="font-mono-num" title={step.lineKey}>
                        {shortLineKey(step.lineKey)}
                      </span>
                    </span>
                  </p>
                  {old.has(step.bomRevisionId) && <StatusBadge tone="warning" label="이전 개정을 통해 사용 중" />}
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ol>
      {more}
    </>
  );
};

const ImpactLines: React.FC<{ scopeId: string; entries: BomDiffEntry[] }> = ({ scopeId, entries }) => {
  const { limit, listRef, more } = useShowMore(entries.length);
  return (
    <>
      <p className="font-semibold">BOM 행 차이 {entries.length}건</p>
      <ol ref={listRef} className="space-y-2" aria-label="BOM 행 차이">
        {entries.slice(0, limit).map((entry, index) => (
          <li key={`${entry.lineKey}:${index}`} tabIndex={-1} className="border border-carbon-hairline p-2 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`font-mono-num text-[11px] text-carbon-ink-muted ${WRAP}`} title={entry.lineKey}>
                행 {shortLineKey(entry.lineKey)}
              </span>
              {entry.kinds.map((kind) => (
                <StatusBadge
                  key={kind}
                  tone={kind === 'ADDED' ? 'success' : kind === 'REMOVED' ? 'error' : 'warning'}
                  label={BOM_DIFF_KIND_LABELS[kind]}
                />
              ))}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <LineSide scopeId={scopeId} title="변경 전" line={entry.before} />
              <LineSide scopeId={scopeId} title="변경 후" line={entry.after} />
            </div>
          </li>
        ))}
      </ol>
      {more}
    </>
  );
};

const LineSide: React.FC<{ scopeId: string; title: string; line: BomLineView | null }> = ({ scopeId, title, line }) => (
  <div className={`border border-carbon-hairline bg-carbon-surface-1 p-2 space-y-0.5 ${WRAP}`}>
    <p className="text-[11px] text-carbon-ink-muted">{title}</p>
    {line ? (
      <>
        <p>
          <Link className={LINK} to={partUrl(scopeId, line.childPartId, line.childPartRevisionId)}>
            <span className="font-mono-num">{line.childPartNumber}</span> {line.childPartName}{' '}
            {formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration)}
          </Link>
        </p>
        <p>
          수량 {line.quantity} {line.unit} · 순서 {line.sortNo}
        </p>
        {line.childBomId && line.childBomRevisionId && (
          <p>
            <Link className={LINK} to={bomUrl(scopeId, line.childBomId, line.childBomRevisionId)}>
              하위 {line.childBomUsage ?? 'BOM'}{' '}
              {line.childBomRevisionLabel && line.childBomIteration != null
                ? `${formatPdmRevisionLabel(line.childBomRevisionLabel, line.childBomIteration)} `
                : ''}
              열기<span className="sr-only"> ({line.childPartNumber})</span>
            </Link>
          </p>
        )}
        {line.note && <p>비고: {line.note}</p>}
      </>
    ) : (
      <p className="text-carbon-ink-muted">없음</p>
    )}
  </div>
);
