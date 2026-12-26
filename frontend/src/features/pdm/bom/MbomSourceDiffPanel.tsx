import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BOM_DIFF_KIND_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDiffKind,
  BomLineView,
  MbomSourceDiff,
  MbomSourceDiffEntry,
  MbomSourceView,
  PdmItemResponse,
  PdmRevisionView,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useVisibleRows } from '../../../context/PublicSettingsContext';
import { useScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';

const label = (view: MbomSourceView) => formatPdmRevisionLabel(view.revisionLabel, view.iteration);

const lineText = (line: BomLineView) =>
  `${line.childPartNumber} ${line.childPartName} · ${line.quantity} ${line.unit} · ${formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration)}`;

/**
 * MBOM이 고정한 원본 EBOM 개정과 그 EBOM의 다른 발행 개정의 비교. 보여 주기만 하고 아무것도 바꾸지 않는다.
 * 대상이나 세션이 바뀌면 부모가 key로 선택을 초기화한다.
 */
export const MbomSourceDiffPanel: React.FC<{
  scopeId: string;
  bomId: string;
  mbomRevisionId: string;
  /** 보고 있는 MBOM 상세의 범위 버전. 저장하면 올라가 바뀐 대응으로 다시 비교한다. */
  scopeVersion: number;
  /** 부모의 "다시 조회" 시 올라가 범위 버전이 그대로여도 비교를 다시 불러온다. */
  reloadSeq?: number;
  /** 보고 있는 MBOM 개정의 저장된 행. */
  lines: BomLineView[];
}> = ({ scopeId, bomId, mbomRevisionId, scopeVersion, reloadSeq = 0, lines }) => {
  /** 빈 값이면 최신 발행본이다. */
  const [target, setTarget] = useState('');
  const { listRef, visibleCount, showMore, reset } = useVisibleRows<HTMLUListElement>();

  const latestQuery = useScopedQuery<{ diff: MbomSourceDiff; revisions: PdmRevisionView[] }>({
    scopeId,
    targetId: `mbom-source-diff:${bomId}:${mbomRevisionId}:v${scopeVersion}`,
    load: async (ctx) => {
      const diff = (await pdmApi.getMbomSourceDiff(scopeId, bomId, mbomRevisionId, null, ctx)).item;
      const history = await pdmApi.listBomRevisions(scopeId, diff.source.ebomBomId, ctx);
      return { diff, revisions: history.items };
    },
  });
  const selectedQuery = useScopedQuery<PdmItemResponse<MbomSourceDiff>>({
    scopeId,
    targetId: `mbom-source-diff:${bomId}:${mbomRevisionId}:v${scopeVersion}:${target}`,
    enabled: !!target,
    load: (ctx) => pdmApi.getMbomSourceDiff(scopeId, bomId, mbomRevisionId, target, ctx),
  });

  useEffect(() => {
    reset();
  }, [scopeId, bomId, mbomRevisionId, scopeVersion, reloadSeq, target, reset]);

  const prevReloadSeqRef = useRef(reloadSeq);
  useEffect(() => {
    if (prevReloadSeqRef.current === reloadSeq) return;
    prevReloadSeqRef.current = reloadSeq;
    void latestQuery.reload();
    void selectedQuery.reload();
  }, [reloadSeq, latestQuery.reload, selectedQuery.reload]);

  const base = latestQuery.data;
  const query = target ? selectedQuery : latestQuery;
  const shown = target ? (selectedQuery.data?.item ?? null) : (base?.diff ?? null);
  const visibleEntries = shown ? shown.entries.slice(0, visibleCount) : [];
  const remainingCount = shown ? Math.max(0, shown.entries.length - visibleEntries.length) : 0;
  const candidates = base
    ? base.revisions.filter((rev) => rev.state === 'RELEASED' && rev.revisionId !== base.diff.source.ebomRevisionId)
    : [];
  const sequenceOf = (revisionId: string | undefined) =>
    base?.revisions.find((rev) => rev.revisionId === revisionId)?.sequenceNo ?? null;
  const sourceSequence = sequenceOf(base?.diff.source.ebomRevisionId);
  const isOlder = (sequenceNo: number | null) =>
    sequenceNo !== null && sourceSequence !== null && sequenceNo < sourceSequence;
  /** 원본보다 먼저 만든 개정과 비교하면 차이의 방향이 시간과 반대다. */
  const older = isOlder(sequenceOf(shown?.target.ebomRevisionId));
  const lineByKey = new Map(lines.map((line) => [line.lineKey, line]));

  return (
    <section className="border border-[#e0e0e0] bg-white p-4 space-y-3" aria-label="원본 EBOM 비교" data-testid="pdm-mbom-source-diff-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[#161616]">원본 EBOM 비교</h3>
          <p className="text-[11px] text-[#525252]">
            고정한 원본과 같은 EBOM의 발행 개정을 원본 행 기준으로 비교합니다. MBOM은 바뀌지 않습니다.
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-testid="pdm-mbom-source-diff-reload"
          onClick={() => {
            reset();
            void latestQuery.reload();
            void selectedQuery.reload();
          }}
        >
          <RefreshCw className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
          다시 비교
        </Button>
      </div>

      {candidates.length > 0 && (
        <div>
          <label htmlFor="pdm-mbom-source-diff-target" className="block text-[11px] text-[#525252] mb-1">
            비교할 EBOM 발행 개정
          </label>
          <select
            id="pdm-mbom-source-diff-target"
            data-testid="pdm-mbom-source-diff-target"
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              reset();
            }}
            className="h-8 bg-white border border-[#8d8d8d] px-2 text-xs"
          >
            <option value="">최신 발행본</option>
            {candidates.map((rev) => (
              <option key={rev.revisionId} value={rev.revisionId}>
                {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                {isOlder(rev.sequenceNo) && ' (원본보다 이전)'}
              </option>
            ))}
          </select>
        </div>
      )}

      <ErrorBanner error={toDisplayError(query.error)} onReload={() => void query.reload()} />
      {query.status === 'loading' ? (
        <LoadingState label="원본 차이를 계산하는 중입니다..." />
      ) : shown ? (
        <div className="space-y-2" data-testid="pdm-mbom-source-diff-result">
          <p className="text-xs text-[#161616] font-mono-num" data-testid="pdm-mbom-source-diff-versions">
            고정한 원본 {label(shown.source)}
            {shown.status !== 'NO_NEW_REVISION' && ` → 비교 대상 ${label(shown.target)}`}
          </p>
          {older && (
            <p
              className="border-l-4 border-l-[#f1c21b] bg-[#f4f4f4] p-2 text-xs text-[#161616]"
              data-testid="pdm-mbom-source-diff-older"
            >
              비교 대상은 원본보다 이전 개정입니다. 아래는 이전 개정이 지금 원본과 어떻게 달랐는지이며, MBOM에 새로
              반영할 변경이 아닙니다.
            </p>
          )}
          {shown.status === 'NO_NEW_REVISION' ? (
            <EmptyState title="새 개정 없음" description="원본 EBOM의 최신 발행본이 지금 고정한 원본입니다." />
          ) : shown.status === 'NO_CHANGE' ? (
            <EmptyState title="차이 없음" description="비교 대상의 직접 행이 고정한 원본과 같습니다." />
          ) : (
            <div className="space-y-2">
              <ul ref={listRef} className="divide-y divide-[#e0e0e0] border border-[#e0e0e0]">
                {visibleEntries.map((entry) => (
                  <SourceChange key={entry.sourceLineKey} entry={entry} older={older} lineByKey={lineByKey} />
                ))}
              </ul>
              {remainingCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-[#525252]" data-testid="pdm-mbom-source-diff-pagination-summary">
                    {visibleEntries.length} / {shown.entries.length}건 표시 중
                  </p>
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="pdm-mbom-source-diff-load-more"
                    onClick={showMore}
                  >
                    더 보기 ({remainingCount}건 남음)
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
};

/** 이전 개정과 비교할 때의 이름표. 추가와 삭제가 원본에서 일어난 일과 반대로 온다. */
const kindLabel = (kind: BomDiffKind, older: boolean) => {
  if (older && kind === 'ADDED') return '이전 개정에만 있음';
  if (older && kind === 'REMOVED') return '이전 개정에 없음';
  return BOM_DIFF_KIND_LABELS[kind];
};

const SourceChange: React.FC<{
  entry: MbomSourceDiffEntry;
  older: boolean;
  lineByKey: Map<string, BomLineView>;
}> = ({ entry, older, lineByKey }) => {
  const { before, after, lineKeys } = entry;
  const added = entry.kinds.includes('ADDED');
  const removed = entry.kinds.includes('REMOVED');
  const childBomChanged = !!before && !!after && before.childBomRevisionId !== after.childBomRevisionId;
  const noteChanged = !!before && !!after && before.note !== after.note;
  const orderChanged = !!before && !!after && before.sortNo !== after.sortNo;
  return (
    <li tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#0f62fe] p-2.5 space-y-1.5 text-xs" data-testid={`pdm-mbom-source-diff-entry-${entry.sourceLineKey}`}>
      <div className="flex flex-wrap items-center gap-2">
        {entry.kinds.map((kind) => (
          <StatusBadge
            key={kind}
            tone={older ? 'neutral' : kind === 'ADDED' ? 'success' : kind === 'REMOVED' ? 'error' : 'warning'}
            label={kindLabel(kind, older)}
          />
        ))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Side title="원본 (고정)" line={before} background="bg-[#f4f4f4]" />
        <Side title={older ? '비교 대상 (이전 개정)' : '비교 대상'} line={after} background="bg-white" />
      </div>
      {childBomChanged && (
        <p className="text-[#525252]">
          {older ? '하위 BOM의 고정 개정이 다릅니다.' : '하위 BOM의 고정 개정이 바뀌었습니다.'}
        </p>
      )}
      {noteChanged && (
        <p className="text-[#525252] break-all">
          비고: <Change older={older} before={before.note ?? '없음'} after={after.note ?? '없음'} />
        </p>
      )}
      {orderChanged && (
        <p className="text-[#525252]">
          정렬 번호: <Change older={older} before={before.sortNo} after={after.sortNo} />
        </p>
      )}
      {added ? (
        <p className="text-[#161616]">
          {older
            ? '이전 개정에만 있던 행입니다. 고정한 원본에는 없어 대응도 없습니다.'
            : '대응 없음: 새 원본 행입니다. MBOM에 자동으로 추가하지 않습니다.'}
        </p>
      ) : lineKeys.length === 0 ? (
        <p className="text-[#161616]">대응된 MBOM 행이 없습니다.</p>
      ) : (
        <div>
          <p className="text-[#161616]">
            {older ? '이 원본 행에 대응된 MBOM 행' : removed ? '사라진 원본 행에 대응된 MBOM 행' : '영향받는 MBOM 행'}
          </p>
          <ul className="list-disc pl-5 font-mono-num break-all">
            {lineKeys.map((key) => {
              const line = lineByKey.get(key);
              return (
                <li key={key}>
                  {line ? (
                    <>
                      {lineText(line)} <span className="whitespace-nowrap">(정렬 {line.sortNo})</span>
                    </>
                  ) : (
                    key
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
};

/** 원본(before)과 비교 대상(after)의 값. 화살표는 시간 순서일 때만 쓴다. */
const Change: React.FC<{ older: boolean; before: React.ReactNode; after: React.ReactNode }> = ({ older, before, after }) =>
  older ? (
    <>
      원본 {before} · 이전 개정 {after}
    </>
  ) : (
    <>
      {before} → {after}
    </>
  );

const Side: React.FC<{ title: string; line: BomLineView | null; background: string }> = ({ title, line, background }) => (
  <div className={`border border-[#e0e0e0] p-2 ${background}`}>
    <p className="text-[11px] text-[#525252] mb-0.5">{title}</p>
    {line ? <p className="text-[#161616] font-mono-num break-all">{lineText(line)}</p> : <p className="text-[#525252]">없음</p>}
  </div>
);
