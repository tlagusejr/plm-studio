import React, { useState } from 'react';
import { BOM_DIFF_KIND_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type { BomDiff, BomLineView, PdmItemResponse, PdmRevisionView } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';
import { BomRevisionOptions } from './BomRevisionOptions';
import { isReadDenied } from './bomReadAccess';

/** 두 BOM 개정의 비교. 고르지 않으면 직전 개정과 최신 개정을 비교한다. 대상이나 세션이 바뀌면 부모가 key로 선택을 초기화한다. */
export const BomDiffPanel: React.FC<{
  scopeId: string;
  bomId: string;
  /** 최신순 개정 이력. */
  revisions: PdmRevisionView[];
  /** 화면에 보이는 BOM과 확정된 저장 중 더 새로운 범위 버전. 이보다 먼저 계산한 비교는 지금 내용과 다를 수 있다. */
  version: number;
  /** 지금 고른 비교의 읽기가 거절됐다. 일시적인 실패에는 부르지 않는다. */
  onReadDenied?: () => void;
}> = ({ scopeId, bomId, revisions, version, onReadDenied }) => {
  const locale = useCurrentLocale();
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [diffTarget, setDiffTarget] = useState<{ from: string; to: string } | null>(null);
  const [diffValidation, setDiffValidation] = useState<string | null>(null);
  const effectiveDiffFrom = diffFrom || revisions[1]?.revisionId || revisions[0]?.revisionId || '';
  const effectiveDiffTo = diffTo || revisions[0]?.revisionId || '';
  // 고른 두 개정의 비교만 보여 준다. 선택이나 기본 개정이 바뀌면 앞선 결과와 늦은 응답은 쓰지 않는다.
  const current = diffTarget?.from === effectiveDiffFrom && diffTarget.to === effectiveDiffTo;

  const diffQuery = useScopedQuery<PdmItemResponse<BomDiff>>({
    scopeId,
    targetId: `bom-diff:${bomId}:${diffTarget?.from ?? 'none'}:${diffTarget?.to ?? 'none'}`,
    enabled: current,
    load: (ctx) => pdmApi.getBomDiff(scopeId, bomId, diffTarget!.from, diffTarget!.to, ctx),
  });
  const denied = isReadDenied(diffQuery.error);
  React.useLayoutEffect(() => {
    if (denied) onReadDenied?.();
  }, [denied, onReadDenied]);
  const diff = diffQuery.status === 'ready' ? diffQuery.data : null;
  const outdated = diff !== null && diff.scopeVersion < version;

  return (
    <section className="border border-carbon-hairline bg-carbon-canvas p-4 space-y-3" aria-label="BOM 개정 비교" data-testid="pdm-bom-diff-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-carbon-ink">개정 비교 (diff)</h3>
          <p className="text-[11px] text-carbon-ink-muted">lineKey로 대응시킨 추가·삭제·수량·개정·속성 변경을 보여줍니다.</p>
        </div>
      </div>
      {revisions.length < 2 ? (
        <p className="text-xs text-carbon-ink-muted" data-testid="pdm-bom-diff-empty">
          비교할 개정이 두 개 이상 있어야 합니다. 새 반복을 만들어 라인을 바꾼 뒤 비교하세요.
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="pdm-bom-diff-from" className="block text-[11px] text-carbon-ink-muted mb-1">
              이전 개정
            </label>
            <select
              id="pdm-bom-diff-from"
              data-testid="pdm-bom-diff-from"
              value={effectiveDiffFrom}
              onChange={(e) => {
                setDiffFrom(e.target.value);
                setDiffTarget(null);
                setDiffValidation(null);
              }}
              className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
            >
              <BomRevisionOptions revisions={revisions} />
            </select>
          </div>
          <div>
            <label htmlFor="pdm-bom-diff-to" className="block text-[11px] text-carbon-ink-muted mb-1">
              이후 개정
            </label>
            <select
              id="pdm-bom-diff-to"
              data-testid="pdm-bom-diff-to"
              value={effectiveDiffTo}
              onChange={(e) => {
                setDiffTo(e.target.value);
                setDiffTarget(null);
                setDiffValidation(null);
              }}
              className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
            >
              <BomRevisionOptions revisions={revisions} />
            </select>
          </div>
          <Button
            variant="primary"
            size="sm"
            data-testid="pdm-bom-diff-btn"
            disabled={!effectiveDiffFrom || !effectiveDiffTo}
            onClick={() => {
              if (effectiveDiffFrom === effectiveDiffTo) {
                setDiffValidation('서로 다른 두 개정을 선택하세요.');
                return;
              }
              setDiffValidation(null);
              if (current) {
                void diffQuery.reload();
              } else {
                setDiffTarget({ from: effectiveDiffFrom, to: effectiveDiffTo });
              }
            }}
          >
            비교
          </Button>
        </div>
      )}
      {diffValidation && (
        <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-bom-diff-validation">
          {diffValidation}
        </p>
      )}
      {current && (
        <div className="space-y-2" data-testid="pdm-bom-diff-result">
          <ErrorBanner error={toDisplayError(diffQuery.error)} onReload={() => void diffQuery.reload()} />
          {diffQuery.status === 'loading' || diffQuery.status === 'refreshing' ? (
            <LoadingState label="개정 차이를 계산하는 중입니다..." />
          ) : outdated ? (
            <p role="status" lang={locale} className="text-xs text-carbon-ink" data-testid="pdm-bom-diff-outdated">
              {translate(locale, 'pdmBom.diff.outdated')}
            </p>
          ) : diff ? (
            diff.item.entries.length === 0 ? (
              <EmptyState title="변경된 라인이 없습니다." description="두 개정의 라인이 lineKey 기준으로 동일합니다." />
            ) : (
              <ul className="divide-y divide-carbon-hairline border border-carbon-hairline">
                {diff.item.entries.map((entry, index) => (
                  <li key={`${entry.lineKey}:${index}`} className="p-2.5 space-y-1 text-xs" data-testid={`pdm-bom-diff-entry-${entry.lineKey}-${index}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-num text-[11px] text-carbon-ink-muted">{entry.lineKey}</span>
                      {entry.kinds.map((kind) => (
                        <StatusBadge key={kind} tone={kind === 'ADDED' ? 'success' : kind === 'REMOVED' ? 'error' : 'warning'} label={BOM_DIFF_KIND_LABELS[kind]} />
                      ))}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <DiffSide title="이전" line={entry.before} background="bg-carbon-surface-1" />
                      <DiffSide title="이후" line={entry.after} background="bg-carbon-canvas" />
                    </div>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      )}
    </section>
  );
};

const DiffSide: React.FC<{ title: string; line: BomLineView | null; background: string }> = ({ title, line, background }) => (
  <div className={`border border-carbon-hairline p-2 ${background}`}>
    <p className="text-[11px] text-carbon-ink-muted mb-0.5">{title}</p>
    {line ? (
      <p className="text-carbon-ink font-mono-num break-all">
        {line.childPartNumber} {line.childPartName} · {line.quantity} {line.unit} · {formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration)}
      </p>
    ) : (
      <p className="text-carbon-ink-muted">없음</p>
    )}
  </div>
);
