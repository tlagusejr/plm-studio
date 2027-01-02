import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BOM_DIFF_KIND_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDiffKind,
  BomLineView,
  MbomSourceDiff,
  MbomSourceRevisionCreate,
  MbomSourceDiffEntry,
  MbomSourceView,
  PdmItemResponse,
} from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useVisibleRows } from '../../../context/PublicSettingsContext';
import { translate, useCurrentLocale, type Locale, type MessageKey } from '../../../i18n/I18nContext';
import { useScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';
import { isReadDenied } from './bomReadAccess';
import { dropsLinks, releasedSequence, sourceOrder, switchImpact } from './mbomSourceComparison';

const label = (view: MbomSourceView) => formatPdmRevisionLabel(view.revisionLabel, view.iteration);

const lineText = (line: BomLineView) =>
  `${line.childPartNumber} ${line.childPartName} · ${line.quantity} ${line.unit} · ${formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration)}`;

/**
 * Comparison is read-only. The optional review starts a separate, explicitly confirmed revision.
 * 대상이나 세션이 바뀌면 부모가 key로 선택을 초기화한다.
 */
interface Review {
  sourceId: string;
  rootId: string;
  submit: (input: SourceReviewInput, version: number) => Promise<void>;
}

/** acknowledgeCorrection is present only for the opt-in draft correction. The released switch never sends it. */
export type SourceReviewInput = MbomSourceRevisionCreate & { acknowledgeCorrection?: boolean };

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
  source?: MbomSourceView;
  review?: Review;
  pending?: boolean;
  /** The displayed BOM is older than the known scope version, so nothing can be reviewed until it is read again. */
  scopeMoved?: boolean;
  /** The actor owns this latest IN_WORK revision. Its source changes only through the opt-in correction. */
  draft?: boolean;
  draftUnsaved?: boolean;
  /** Reads the BOM and this comparison again. Never repeats a write. */
  onReloadBom?: () => void;
  onReadDenied?: () => void;
}> = ({
  scopeId, bomId, mbomRevisionId, scopeVersion, reloadSeq = 0, lines, source, review: offeredReview, pending,
  scopeMoved = false, draft = false, draftUnsaved = false, onReloadBom, onReadDenied,
}) => {
  const locale = useCurrentLocale();
  const en = locale === 'en';
  /** 빈 값이면 최신 발행본이다. */
  const picker = useRef<HTMLSelectElement>(null);
  const [target, setTarget] = useState('');
  const { listRef, visibleCount, showMore, reset } = useVisibleRows<HTMLUListElement>();

  const latestQuery = useScopedQuery<PdmItemResponse<MbomSourceDiff>>({
    scopeId,
    targetId: `mbom-source-diff:${bomId}:${mbomRevisionId}:v${scopeVersion}`,
    load: (ctx) => pdmApi.getMbomSourceDiff(scopeId, bomId, mbomRevisionId, null, ctx),
  });
  // The validated detail pin is sufficient even when the automatic target fails.
  const pin = source ?? latestQuery.data?.item.source;
  const sourceId = pin?.ebomBomId ?? '';
  const history = useScopedQuery({
    scopeId,
    targetId: JSON.stringify(['mbom-source-history', sourceId, pin?.ebomRevisionId, scopeVersion]),
    enabled: !!sourceId,
    load: (ctx) => pdmApi.listBomRevisions(scopeId, sourceId, ctx),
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
    void history.reload();
  }, [reloadSeq, history.reload, latestQuery.reload, selectedQuery.reload]);

  const denied = [latestQuery.error, selectedQuery.error, history.error].some(isReadDenied);
  React.useLayoutEffect(() => {
    if (denied) onReadDenied?.();
  }, [denied, onReadDenied]);
  if (denied) return null;

  const reloadComparison = () => {
    reset();
    void latestQuery.reload();
    void selectedQuery.reload();
    void history.reload();
  };
  const query = target ? selectedQuery : latestQuery;
  // Only the server can turn the draft correction on. An absent value means off.
  const answered = latestQuery.data ?? selectedQuery.data;
  const correction = draft && answered?.item.draftCorrectionEnabled === true;
  const review = draft && !correction ? undefined : offeredReview;
  const shown = query.status === 'ready' && history.status !== 'loading' ? query.data?.item : null;
  const visibleEntries = shown ? shown.entries.slice(0, visibleCount) : [];
  const remainingCount = shown ? Math.max(0, shown.entries.length - visibleEntries.length) : 0;
  const revisions = history.error ? [] : history.data?.items ?? [];
  const candidates = revisions.filter((rev) => rev.state === 'RELEASED' && rev.revisionId !== pin?.ebomRevisionId);
  const missingTarget = target && !candidates.some(rev => rev.revisionId === target);
  const currentHistory = history.status === 'ready' && history.data?.scopeVersion === scopeVersion;
  const orderHistory = currentHistory ? revisions : [];
  const sourceSequence = releasedSequence(orderHistory, pin?.ebomRevisionId);
  const isOlder = (sequenceNo: number) => sourceSequence !== undefined && sequenceNo < sourceSequence;
  const order = sourceOrder({
    pin,
    target,
    diff: query.data?.scopeVersion === scopeVersion ? shown : null,
    history: orderHistory,
  });
  const older = order === 'older';
  const uncertain = shown?.status === 'CHANGES' && order === 'unconfirmed';
  const ready = history.status === 'ready' && latestQuery.status === 'ready' && selectedQuery.status === 'ready';
  const current = latestQuery.data?.scopeVersion === scopeVersion && history.data?.scopeVersion === scopeVersion && selectedQuery.data?.scopeVersion === scopeVersion;
  // A switch needs a listed, strictly later release and a diff that still describes this exact MBOM and source.
  const reviewable = review && target && ready && current && !missingTarget && order === 'newer' &&
    shown && shown.bomId === bomId && shown.mbomRevisionId === mbomRevisionId &&
    shown.source.ebomRevisionId === review.sourceId &&
    shown.sourceRootPartRevisionId && shown.targetRootPartRevisionId ? shown : null;
  const stale = !!target && ((scopeMoved && (!draft || correction)) || (!!review && ready && !current));
  const automaticFailed = target && shown?.target.ebomRevisionId === target &&
    latestQuery.status === 'error' && history.status === 'ready';
  const lineByKey = new Map(lines.map((line) => [line.lineKey, line]));

  return (
    <section className="border border-carbon-hairline bg-carbon-canvas p-4 space-y-3" aria-label={translate(locale, 'mbomSwitch.compare')} data-testid="pdm-mbom-source-diff-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-carbon-ink">{translate(locale, 'mbomSwitch.compare')}</h3>
          <p className="text-[11px] text-carbon-ink-muted">
            {translate(locale, 'mbomSwitch.intro')}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="pdm-mbom-source-diff-reload"
          onClick={reloadComparison}
        >
          <RefreshCw className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
          {translate(locale, 'mbomSwitch.reload')}
        </Button>
      </div>

      {(candidates.length > 0 || missingTarget) && (
        <div>
          <label htmlFor="pdm-mbom-source-diff-target" className="block text-[11px] text-carbon-ink-muted mb-1">
            {en ? 'Released EBOM revision to compare' : '비교할 EBOM 발행 개정'}
          </label>
          <select
            ref={picker}
            id="pdm-mbom-source-diff-target"
            data-testid="pdm-mbom-source-diff-target"
            disabled={pending}
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              reset();
            }}
            className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          >
            <option value="">{en ? 'Latest released revision' : '최신 발행본'}</option>
            {missingTarget && (
              <option value={target} disabled>
                {target}{en ? ' (unavailable in history)' : ' (이력에서 확인 불가)'}
              </option>
            )}
            {candidates.map((rev) => (
              <option key={rev.revisionId} value={rev.revisionId}>
                {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)}
                {isOlder(rev.sequenceNo) && (en ? ' (earlier than source)' : ' (원본보다 이전)')}
              </option>
            ))}
          </select>
        </div>
      )}

      {review && !target && candidates.some((rev) => sourceSequence !== undefined && rev.sequenceNo > sourceSequence) && (
        <p className="text-xs">{translate(locale, 'mbomSwitch.hint')}</p>
      )}
      {draft && answered && !correction && (
        <div className="border-l-4 border-carbon-accent bg-carbon-surface-1 p-3 text-xs" data-testid="mbom-draft-source-blocked">
          <p className="font-semibold">{translate(locale, 'mbomCorrection.blockedTitle')}</p>
          <p>{translate(locale, 'mbomCorrection.blocked')}</p>
        </div>
      )}
      {correction && draftUnsaved && <p className="text-xs" data-testid="mbom-correction-unsaved">{translate(locale, 'mbomCorrection.unsaved')}</p>}
      {stale && (
        <div role="alert" data-testid="mbom-review-stale" className="flex flex-wrap items-center gap-2 border-l-4 border-carbon-caution p-3 text-sm">
          <p>{translate(locale, 'mbomSwitch.stale')}</p>
          <Button variant="tertiary" size="sm" disabled={pending} data-testid="mbom-review-reload"
            onClick={() => {
              picker.current?.focus();
              if (onReloadBom) onReloadBom();
              else reloadComparison();
            }}>
            {translate(locale, 'mbomSwitch.reloadBom')}
          </Button>
        </div>
      )}
      {review && reviewable && (
        <SwitchReview key={JSON.stringify([target, scopeVersion, reloadSeq, review.sourceId])}
          diff={reviewable} review={review} version={scopeVersion} lines={lineByKey} correction={correction} />
      )}
      {(automaticFailed || (target && review && history.status === 'error')) && (
        <div role="alert" className="border-l-4 border-carbon-error p-3 text-sm">
          <p>{translate(locale, automaticFailed ? 'mbomSwitch.automaticFailed' : 'mbomSwitch.historyFailed')}</p>
          <Button variant="tertiary" size="sm" disabled={pending}
            data-testid={automaticFailed ? 'mbom-automatic-retry' : 'mbom-history-retry'}
            onClick={() => {
              if (automaticFailed) picker.current?.focus();
              reloadComparison();
            }}>
            {translate(locale, 'mbomSwitch.reload')}
          </Button>
        </div>
      )}
      {(!target || !review) && <ErrorBanner error={toDisplayError(history.error)} onReload={reloadComparison} />}
      <ErrorBanner error={toDisplayError(query.error)} onReload={reloadComparison} />
      {query.status === 'loading' || query.status === 'refreshing' || history.status === 'loading' ? (
        <LoadingState label={translate(locale, 'mbomDiff.loading')} />
      ) : shown ? (
        <div className="space-y-2" data-testid="pdm-mbom-source-diff-result">
          <p className="text-xs text-carbon-ink font-mono-num" data-testid="pdm-mbom-source-diff-versions">
            {translate(locale, 'mbomSwitch.pinned')} {label(shown.source)}
            {shown.status !== 'NO_NEW_REVISION' && ` ${uncertain ? '·' : '→'} ${translate(locale, 'mbomSwitch.target')} ${label(shown.target)}`}
          </p>
          {uncertain && !history.error && (
            <p role="status" data-testid="pdm-mbom-source-diff-unordered">
              {en
                ? 'Revision order is unconfirmed. Compare again or reload the BOM to check the order.'
                : '개정 순서를 확인할 수 없습니다. 다시 비교하거나 BOM을 다시 조회하세요.'}
            </p>
          )}
          {older && (
            <p
              className="border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-2 text-xs text-carbon-ink"
              data-testid="pdm-mbom-source-diff-older"
            >
              {en
                ? 'The target predates the pinned source. These differences describe the earlier revision.'
                : '비교 대상은 원본보다 이전 개정입니다. 아래는 이전 개정이 지금 원본과 어떻게 달랐는지이며, MBOM에 새로 반영할 변경이 아닙니다.'}
            </p>
          )}
          {shown.status === 'NO_NEW_REVISION' ? (
            <EmptyState title={translate(locale, 'mbomDiff.noNew')} description={translate(locale, 'mbomDiff.noNewDetail')} />
          ) : shown.status === 'NO_CHANGE' ? (
            <EmptyState title={translate(locale, 'mbomSwitch.equal')} description={translate(locale, 'mbomSwitch.sameRows')} />
          ) : (
            <div className="space-y-2">
              <ul ref={listRef} className="divide-y divide-carbon-hairline border border-carbon-hairline">
                {visibleEntries.map((entry) => (
                  <SourceChange key={entry.sourceLineKey} entry={entry} older={uncertain ? null : older} locale={locale} lineByKey={lineByKey} />
                ))}
              </ul>
              {remainingCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-carbon-ink-muted" data-testid="pdm-mbom-source-diff-pagination-summary">
                    {translate(locale, 'mbomDiff.shown', { count: visibleEntries.length, total: shown.entries.length })}
                  </p>
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="pdm-mbom-source-diff-load-more"
                    onClick={showMore}
                  >
                    {translate(locale, 'mbomDiff.more', { count: remainingCount })}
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
const kindLabel = (kind: BomDiffKind, older: boolean, locale: Locale) => {
  const en = locale === 'en';
  if (older && kind === 'ADDED') return en ? 'Only in earlier revision' : '이전 개정에만 있음';
  if (older && kind === 'REMOVED') return en ? 'Absent in earlier revision' : '이전 개정에 없음';
  return en ? translate(locale, KIND_KEYS[kind]) : BOM_DIFF_KIND_LABELS[kind];
};

const KIND_KEYS: Record<BomDiffKind, MessageKey> = {
  ADDED: 'mbomDiff.kind.added',
  REMOVED: 'mbomDiff.kind.removed',
  QUANTITY_CHANGED: 'mbomDiff.kind.quantity',
  REVISION_CHANGED: 'mbomDiff.kind.revision',
  ATTRIBUTE_CHANGED: 'mbomDiff.kind.attribute',
};

const SourceChange: React.FC<{
  entry: MbomSourceDiffEntry;
  older: boolean | null;
  locale: Locale;
  lineByKey: Map<string, BomLineView>;
}> = ({ entry, older, locale, lineByKey }) => {
  const en = locale === 'en';
  const none = translate(locale, 'mbomDiff.none');
  const { before, after, lineKeys } = entry;
  if (older === null) {
    return (
      <li tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 text-xs" data-testid={`pdm-mbom-source-diff-entry-${entry.sourceLineKey}`}>
        <Side en={en} title={en ? 'Pinned source' : '원본 (고정)'} line={before} background="bg-carbon-surface-1" />
        <Side en={en} title={en ? 'Comparison target' : '비교 대상'} line={after} background="bg-carbon-canvas" />
      </li>
    );
  }
  const added = entry.kinds.includes('ADDED');
  const removed = entry.kinds.includes('REMOVED');
  const childBomChanged = !!before && !!after && before.childBomRevisionId !== after.childBomRevisionId;
  const noteChanged = !!before && !!after && before.note !== after.note;
  const orderChanged = !!before && !!after && before.sortNo !== after.sortNo;
  return (
    <li tabIndex={-1} className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus p-2.5 space-y-1.5 text-xs" data-testid={`pdm-mbom-source-diff-entry-${entry.sourceLineKey}`}>
      <div className="flex flex-wrap items-center gap-2">
        {entry.kinds.map((kind) => (
          <StatusBadge
            key={kind}
            tone={older ? 'neutral' : kind === 'ADDED' ? 'success' : kind === 'REMOVED' ? 'error' : 'warning'}
            label={kindLabel(kind, older, locale)}
          />
        ))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Side en={en} title={en ? 'Pinned source' : '원본 (고정)'} line={before} background="bg-carbon-surface-1" />
        <Side en={en} title={en ? 'Comparison target' : older ? '비교 대상 (이전 개정)' : '비교 대상'} line={after} background="bg-carbon-canvas" />
      </div>
      {childBomChanged && (
        <p className="text-carbon-ink-muted">
          {translate(locale, older ? 'mbomDiff.childDiffers' : 'mbomDiff.childChanged')}
        </p>
      )}
      {noteChanged && (
        <p className="text-carbon-ink-muted break-all">
          {translate(locale, 'mbomDiff.note')}: <Change locale={locale} older={older} before={before.note ?? none} after={after.note ?? none} />
        </p>
      )}
      {orderChanged && (
        <p className="text-carbon-ink-muted">
          {translate(locale, 'mbomDiff.order')}: <Change locale={locale} older={older} before={before.sortNo} after={after.sortNo} />
        </p>
      )}
      {added ? (
        <p className="text-carbon-ink">
          {older
            ? en ? 'This line exists only in the earlier revision.' : '이전 개정에만 있던 행입니다. 고정한 원본에는 없어 대응도 없습니다.'
            : translate(locale, 'mbomDiff.newRow')}
        </p>
      ) : lineKeys.length === 0 ? (
        <p className="text-carbon-ink">{translate(locale, 'mbomDiff.noLinks')}</p>
      ) : (
        <div>
          <p className="text-carbon-ink">
            {translate(locale, older ? 'mbomDiff.linkedOlder' : removed ? 'mbomDiff.linkedRemoved' : 'mbomDiff.linkedAffected')}
          </p>
          <ul className="list-disc pl-5 font-mono-num break-all">
            {lineKeys.map((key) => {
              const line = lineByKey.get(key);
              return (
                <li key={key}>
                  {line ? (
                    <>
                      {lineText(line)} <span className="whitespace-nowrap">({translate(locale, 'mbomDiff.sort', { order: line.sortNo })})</span>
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
const Change: React.FC<{ locale: Locale; older: boolean; before: React.ReactNode; after: React.ReactNode }> = ({ locale, older, before, after }) =>
  older ? (
    <>
      {translate(locale, 'mbomDiff.source')} {before} · {translate(locale, 'mbomDiff.earlier')} {after}
    </>
  ) : (
    <>
      {before} → {after}
    </>
  );

const Side: React.FC<{ en: boolean; title: string; line: BomLineView | null; background: string }> = ({ en, title, line, background }) => (
  <div className={`border border-carbon-hairline p-2 ${background}`}>
    <p className="text-[11px] text-carbon-ink-muted mb-0.5">{title}</p>
    {line ? <p className="text-carbon-ink font-mono-num break-all">{lineText(line)}</p> : <p className="text-carbon-ink-muted">{en ? 'None' : '없음'}</p>}
  </div>
);

function SwitchReview({ diff, review, version, lines, correction }: {
  diff: MbomSourceDiff;
  review: Review;
  version: number;
  lines: Map<string, BomLineView>;
  /** A new iteration of an unreleased draft instead of a new revision of a released MBOM. */
  correction: boolean;
}) {
  const locale = useCurrentLocale();
  const [open, setOpen] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [corrected, setCorrected] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { lostLinks, ambiguous } = switchImpact(diff.entries);
  const describe = (line: BomLineView | null) => line
    ? `${lineText(line)} · ${line.childPartRevisionId} · BOM ${line.childBomRevisionId ?? '—'}` : '—';
  const close = () => {
    setOpen(false);
    setAccepted(false);
    setCorrected(false);
    trigger.current?.focus();
  };
  useEffect(() => { if (open) heading.current?.focus(); }, [open]);
  return (
    <div className="space-y-2 text-xs break-words">
      <button type="button" ref={trigger} aria-expanded={open} data-testid="mbom-switch-review"
        className="text-carbon-accent underline py-2" onClick={() => open ? close() : setOpen(true)}>
        {translate(locale, correction ? 'mbomCorrection.review' : 'mbomSwitch.review')}
      </button>
      {open && (
        <section className="border-l-4 border-carbon-accent bg-carbon-surface-1 p-3 space-y-3"
          onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
          <h4 tabIndex={-1} ref={heading} className="font-semibold">{translate(locale, correction ? 'mbomCorrection.title' : 'mbomSwitch.title')}</h4>
          <div data-testid="mbom-switch-summary">
            <p>MBOM {diff.mbomRevisionId} · {translate(locale, 'mbomSwitch.root')} {review.rootId}</p>
            <p>EBOM {label(diff.source)} ({diff.source.ebomRevisionId}) → {label(diff.target)} ({diff.target.ebomRevisionId})</p>
            <p>{translate(locale, 'mbomSwitch.roots')} {diff.sourceRootPartRevisionId} → {diff.targetRootPartRevisionId}</p>
          </div>
          {correction && <p className="font-semibold">{translate(locale, 'mbomCorrection.policy')}</p>}
          <p>{translate(locale, 'mbomSwitch.policy')}</p>
          {ambiguous && <p className="font-semibold">{translate(locale, 'mbomSwitch.ambiguous')}</p>}
          <ul className="divide-y divide-carbon-hairline-medium">
            {diff.entries.map((entry) => (
              <li key={entry.sourceLineKey} className="py-2">
                <strong>{entry.sourceLineKey}</strong> · {translate(locale,
                  !entry.before ? 'mbomSwitch.added' : !entry.after ? 'mbomSwitch.removed'
                    : dropsLinks(entry) ? 'mbomSwitch.replaced' : 'mbomSwitch.changed')} · {describe(entry.before)} → {describe(entry.after)}
                <p>{!entry.lineKeys.length ? translate(locale, 'mbomSwitch.unlinked')
                  : translate(locale, dropsLinks(entry) ? 'mbomSwitch.drop' : 'mbomSwitch.keep')}</p>
                {entry.lineKeys.map((key) => <p key={key}>MBOM {key} · {describe(lines.get(key) ?? null)}</p>)}
              </li>
            ))}
          </ul>
          {lostLinks > 0 && (
            <label className="flex gap-2 items-center">
              <input type="checkbox" data-testid="mbom-switch-ack" checked={accepted}
                onChange={(event) => setAccepted(event.target.checked)} />
              {translate(locale, 'mbomSwitch.ack', { count: lostLinks })}
            </label>
          )}
          {correction && (
            <label className="flex gap-2 items-center">
              <input type="checkbox" data-testid="mbom-correction-ack" checked={corrected}
                onChange={(event) => setCorrected(event.target.checked)} />
              {translate(locale, 'mbomCorrection.ack')}
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="tertiary" onClick={close}>{translate(locale, 'mbomSwitch.cancel')}</Button>
            <Button type="button" size="sm" data-testid="mbom-switch-confirm" disabled={(lostLinks > 0 && !accepted) || (correction && !corrected)}
              onClick={() => {
                close();
                void review.submit({
                  mbomRevisionId: diff.mbomRevisionId,
                  sourceEbomRevisionId: diff.source.ebomRevisionId,
                  targetEbomRevisionId: diff.target.ebomRevisionId,
                  acknowledgeLostLinks: accepted,
                  ...(correction && { acknowledgeCorrection: corrected }),
                }, version);
              }}>
              {translate(locale, correction ? 'mbomCorrection.confirm' : 'mbomSwitch.confirm')}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
