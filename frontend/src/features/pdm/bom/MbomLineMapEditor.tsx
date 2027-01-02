import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Split, Trash2 } from 'lucide-react';
import { pdmApi } from '../../../api/pdm';
import type { BomDetail, BomLineView, MbomLineMapping, MbomSourceView, PdmItemResponse } from '../../../api/types';
import { Button, ErrorBanner, LoadingState, StatusBadge } from '../../../components/CarbonUI';
import { useScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel, toDisplayError } from '../common/pdmHelpers';
import { bomUrl } from '../common/pdmLinks';
import { compareDraftQuantities, groupKeys, type BomDraftLine, type BomFieldErrorMap, type DraftComparison } from './bomDraft';

/** 한 번에 그리는 원본 행의 수. 나머지는 찾거나 더 보기로 연다. */
const OPTION_PAGE = 50;
const NO_KEYS: readonly string[] = [];

export interface MbomLineMapEditing {
  /** 펼친 행. 트리에서 고른 행과 같다. */
  openKey: string | null;
  saving: boolean;
  fieldErrors: BomFieldErrorMap;
  /** 저장으로 행 키가 바뀌어도 그대로인 React key. 저장 중에 입력하던 칸의 포커스를 지킨다. */
  rowId: (lineKey: string) => string;
  onOpen: (lineKey: string | null) => void;
  onQuantity: (lineKey: string, quantity: string) => void;
  onLink: (lineKey: string, sourceLineKey: string, linked: boolean) => void;
  /** 같은 자품목과 대응의 새 행을 만들고 그 키를 돌려준다. */
  onSplit: (lineKey: string) => string;
  onRemove: (lineKey: string) => void;
}

interface NumberedSource {
  no: number;
  line: BomLineView;
}

interface RowActions {
  toggle: (lineKey: string, open: boolean) => void;
  quantity: MbomLineMapEditing['onQuantity'];
  link: MbomLineMapEditing['onLink'];
  split: (lineKey: string) => void;
  remove: (lineKey: string) => void;
  /** 방금 나눈 행이면 한 번만 true다. */
  takeFocus: (lineKey: string) => boolean;
}

type RowFilter = 'ALL' | 'UNMAPPED' | 'DIFFERENT';

const partText = (line: BomDraftLine | BomLineView) =>
  `${line.childPartNumber} ${line.childPartName} ${formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration)}`;

const sourceText = ({ no, line }: NumberedSource) => `#${no} ${partText(line)} · ${line.quantity} ${line.unit}`;

/**
 * MBOM 행과 고정한 원본 EBOM 행의 대응. 경고는 저장 전 초안으로 바로 계산하며 저장이나 발행을 막지 않는다.
 * `editing`이 null이면 보여 주기만 한다.
 */
export const MbomLineMapEditor: React.FC<{
  scopeId: string;
  source: MbomSourceView;
  rootPartRevisionId: string;
  lines: BomDraftLine[];
  mappings: MbomLineMapping[];
  editing: MbomLineMapEditing | null;
}> = ({ scopeId, source, rootPartRevisionId, lines, mappings, editing }) => {
  const [filter, setFilter] = useState<RowFilter>('ALL');
  const [message, setMessage] = useState('');
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const focusKeyRef = useRef<string | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;

  const sourceQuery = useScopedQuery<PdmItemResponse<BomDetail>>({
    scopeId,
    targetId: `mbom-source:${source.ebomBomId}:${source.ebomRevisionId}`,
    load: (ctx) => pdmApi.getBom(scopeId, source.ebomBomId, source.ebomRevisionId, ctx),
  });
  const sourceDetail = sourceQuery.data?.item ?? null;

  const sources = useMemo<NumberedSource[]>(
    () => (sourceDetail?.lines ?? []).map((line, index) => ({ no: index + 1, line })),
    [sourceDetail],
  );
  const sourceByKey = useMemo(() => new Map(sources.map((item) => [item.line.lineKey, item])), [sources]);
  const linksByLine = useMemo(() => groupKeys(mappings, 'lineKey', 'sourceLineKey'), [mappings]);
  const linesBySource = useMemo(() => groupKeys(mappings, 'sourceLineKey', 'lineKey'), [mappings]);
  const comparisons = useMemo(
    () => compareDraftQuantities(lines, mappings, sourceDetail?.lines ?? []),
    [lines, mappings, sourceDetail],
  );

  // 행마다 다시 그리지 않도록 콜백의 정체성을 고정하고 최신 값은 ref로 읽는다.
  const actions = useMemo<RowActions>(
    () => ({
      toggle: (lineKey, open) => editingRef.current?.onOpen(open ? lineKey : null),
      quantity: (lineKey, quantity) => editingRef.current?.onQuantity(lineKey, quantity),
      link: (lineKey, sourceLineKey, linked) => editingRef.current?.onLink(lineKey, sourceLineKey, linked),
      split: (lineKey) => {
        if (!editingRef.current) return;
        focusKeyRef.current = editingRef.current.onSplit(lineKey);
        setMessage('행을 나눠 바로 아래에 새 행을 만들었습니다. 두 행의 수량을 나눠 적으세요.');
      },
      remove: (lineKey) => {
        if (!editingRef.current) return;
        // 지운 행에 있던 포커스를 이웃한 행으로 옮긴다.
        const toggles = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-map-toggle]') ?? [])];
        const index = toggles.findIndex((element) => element.dataset.mapToggle === lineKey);
        editingRef.current.onRemove(lineKey);
        (toggles[index + 1] ?? toggles[index - 1] ?? headingRef.current)?.focus();
        setMessage('행과 그 행의 원본 대응을 지웠습니다.');
      },
      takeFocus: (lineKey) => {
        if (focusKeyRef.current !== lineKey) return false;
        focusKeyRef.current = null;
        return true;
      },
    }),
    [],
  );

  const unmappedSources = sources.filter((item) => !linesBySource.has(item.line.lineKey));
  const isUnmapped = (line: BomDraftLine) => !linksByLine.has(line.lineKey);
  const isDifferent = (line: BomDraftLine) => comparisons.get(line.lineKey)?.state === 'DIFFERENT';
  const unmappedCount = lines.filter(isUnmapped).length;
  const differentCount = lines.filter(isDifferent).length;
  const matches = (line: BomDraftLine) =>
    filter === 'ALL' || line.lineKey === editing?.openKey || (filter === 'UNMAPPED' ? isUnmapped(line) : isDifferent(line));

  return (
    <section
      className="border border-carbon-hairline bg-carbon-canvas p-4 space-y-3"
      aria-label="원본 EBOM 대응"
      data-testid="pdm-mbom-line-map"
    >
      <div className="space-y-1">
        <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-carbon-ink">
          원본 EBOM 대응
        </h3>
        <p className="text-xs text-carbon-ink">
          고정한 원본{' '}
          <Link
            to={bomUrl(scopeId, source.ebomBomId, source.ebomRevisionId)}
            className="text-carbon-accent hover:underline font-mono-num"
            data-testid="pdm-mbom-source-link"
          >
            EBOM {formatPdmRevisionLabel(source.revisionLabel, source.iteration)}
          </Link>
          <span className="text-carbon-ink-muted"> · 원본의 새 개정이 발행돼도 바뀌지 않습니다.</span>
        </p>
        {sourceDetail && sourceDetail.rootPartRevisionId !== rootPartRevisionId && (
          <p className="text-xs text-carbon-ink">이 MBOM과 원본의 루트 품목 개정이 다릅니다.</p>
        )}
      </div>

      <ErrorBanner error={toDisplayError(sourceQuery.error)} onReload={() => void sourceQuery.reload()} />
      {!sourceDetail ? (
        sourceQuery.status === 'loading' && <LoadingState label="원본 EBOM 행을 불러오는 중입니다..." />
      ) : (
        <>
          <p role="status" className="sr-only">
            {message}
          </p>
          <div className="border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-2.5 text-xs text-carbon-ink space-y-1" data-testid="pdm-mbom-map-summary">
            <p>
              원본 없음 {unmappedCount}행 · 수량 차이 {differentCount}행 · 연결되지 않은 원본 {unmappedSources.length}행
            </p>
            <p className="text-[11px] text-carbon-ink-muted">확인할 점을 알릴 뿐이며 저장과 발행을 막지 않습니다.</p>
          </div>

          {unmappedSources.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-xs font-semibold text-carbon-ink">MBOM에 연결되지 않은 원본 행</h4>
              <ul
                tabIndex={0}
                aria-label="MBOM에 연결되지 않은 원본 행"
                className="max-h-40 overflow-y-auto border border-carbon-hairline divide-y divide-carbon-hairline text-xs font-mono-num"
                data-testid="pdm-mbom-unmapped-sources"
              >
                {unmappedSources.map((item) => (
                  <li key={item.line.lineKey} className="p-2 [overflow-wrap:anywhere]">
                    {sourceText(item)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-end justify-between gap-2">
            <h4 className="text-xs font-semibold text-carbon-ink">MBOM 행 {lines.length}개</h4>
            <div className="flex items-center gap-2">
              <label htmlFor="pdm-mbom-map-filter" className="text-[11px] text-carbon-ink-muted">
                보기
              </label>
              <select
                id="pdm-mbom-map-filter"
                data-testid="pdm-mbom-map-filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value as RowFilter)}
                className="h-8 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
              >
                <option value="ALL">모든 행</option>
                <option value="UNMAPPED">원본 없음</option>
                <option value="DIFFERENT">수량 차이</option>
              </select>
            </div>
          </div>
          <ul
            ref={listRef}
            tabIndex={0}
            aria-label="MBOM 행의 원본 대응"
            className="relative max-h-[40rem] overflow-y-auto border border-carbon-hairline divide-y divide-carbon-hairline"
            data-testid="pdm-mbom-map-rows"
          >
            {lines.map((line, index) => {
              if (!matches(line)) return null;
              const open = editing?.openKey === line.lineKey;
              const comparison = comparisons.get(line.lineKey);
              return (
                <LineRow
                  key={editing ? editing.rowId(line.lineKey) : line.lineKey}
                  no={index + 1}
                  line={line}
                  links={linksByLine.get(line.lineKey) ?? NO_KEYS}
                  sourceByKey={sourceByKey}
                  state={comparison?.state ?? null}
                  sourceTotal={comparison?.sourceTotal ?? null}
                  mbomTotal={comparison?.mbomTotal ?? null}
                  editable={editing !== null}
                  // 펼친 행만 원본 목록을 받아, 대응을 바꿔도 다른 행은 원본 목록을 그리지 않는다.
                  panel={open ? { sources, linesBySource, saving: editing.saving, error: editing.fieldErrors[line.lineKey]?.quantity } : null}
                  actions={actions}
                />
              );
            })}
            {lines.every((line) => !matches(line)) && <li className="p-3 text-xs text-carbon-ink-muted">해당하는 행이 없습니다.</li>}
          </ul>
        </>
      )}
    </section>
  );
};

interface PanelData {
  sources: NumberedSource[];
  linesBySource: Map<string, string[]>;
  saving: boolean;
  error?: string;
}

interface LineRowProps {
  no: number;
  line: BomDraftLine;
  links: readonly string[];
  sourceByKey: Map<string, NumberedSource>;
  state: DraftComparison['state'] | null;
  sourceTotal: string | null;
  mbomTotal: string | null;
  editable: boolean;
  panel: PanelData | null;
  actions: RowActions;
}

const LineRow = React.memo<LineRowProps>(
  ({ no, line, links, sourceByKey, state, sourceTotal, mbomTotal, editable, panel, actions }) => {
    const panelId = useId();
    const rowRef = useRef<HTMLLIElement | null>(null);
    const open = panel !== null;

    useEffect(() => {
      // 트리에서 고른 행도 보이게 한다. 페이지는 움직이지 않도록 목록 안에서만 옮긴다.
      const row = rowRef.current;
      const list = row?.parentElement;
      if (!open || !row || !list) return;
      const hidden = row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight;
      if (hidden) list.scrollTop = row.offsetTop;
    }, [open]);

    return (
      <li ref={rowRef} className={`p-2.5 text-xs space-y-2 ${open ? 'bg-carbon-selected' : 'bg-carbon-canvas'}`} data-testid={`pdm-mbom-map-row-${line.lineKey}`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-56 space-y-1">
            <p className="font-mono-num text-carbon-ink [overflow-wrap:anywhere]">
              #{no} {partText(line)} · {line.quantity} {line.unit}
            </p>
            {line.childBomRevisionId && line.childBomUsage && (
              <p className="text-[11px] text-carbon-ink-muted">
                하위 BOM: {line.childBomUsage === 'EBOM' ? '발행된 EBOM 개정 고정' : 'MBOM 개정 고정'}
              </p>
            )}
            {links.length > 0 && (
              <ul className="text-carbon-ink-muted font-mono-num [overflow-wrap:anywhere]" aria-label="연결된 원본 행">
                {links.map((key) => {
                  const item = sourceByKey.get(key);
                  return <li key={key}>← 원본 {item ? sourceText(item) : key}</li>;
                })}
              </ul>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {state === null ? (
              <StatusBadge tone="warning" label="원본 없음" />
            ) : state === 'DIFFERENT' ? (
              <StatusBadge tone="warning" label={`수량 차이: 원본 ${sourceTotal} / MBOM ${mbomTotal}`} />
            ) : (
              <StatusBadge tone="neutral" label={state === 'EQUAL' ? '수량 같음' : '수량 비교 불가'} />
            )}
            {editable && (
              <Button
                variant="tertiary"
                size="sm"
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                aria-label={`#${no} ${line.childPartNumber} ${open ? '닫기' : '대응 편집'}`}
                data-map-toggle={line.lineKey}
                data-testid={`pdm-mbom-map-toggle-${line.lineKey}`}
                onClick={() => actions.toggle(line.lineKey, !open)}
              >
                {open ? '닫기' : '대응 편집'}
              </Button>
            )}
          </div>
        </div>
        {editable && panel && <LinePanel id={panelId} no={no} line={line} links={links} actions={actions} {...panel} />}
      </li>
    );
  },
);
LineRow.displayName = 'LineRow';

const LinePanel: React.FC<
  PanelData & { id: string; no: number; line: BomDraftLine; links: readonly string[]; actions: RowActions }
> = ({ id, no, line, links, actions, sources, linesBySource, saving, error }) => {
  const quantityRef = useRef<HTMLInputElement | null>(null);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(OPTION_PAGE);
  /** 펼칠 때 연결돼 있던 행을 앞에 둔다. 체크하는 동안에는 순서를 바꾸지 않는다. */
  const [first] = useState(() => new Set(links));

  useEffect(() => {
    if (!actions.takeFocus(line.lineKey)) return;
    quantityRef.current?.focus();
    quantityRef.current?.select();
    // 펼칠 때 한 번만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const query = search.trim().toLowerCase();
  const found = useMemo(() => {
    const all = query ? sources.filter((item) => sourceText(item).toLowerCase().includes(query)) : sources;
    return [...all.filter((item) => first.has(item.line.lineKey)), ...all.filter((item) => !first.has(item.line.lineKey))];
  }, [sources, query, first]);
  const linked = new Set(links);

  return (
    <div id={id} className="border border-carbon-accent bg-carbon-canvas p-3 space-y-3" data-testid="pdm-mbom-map-panel">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor={`${id}-quantity`} className="block text-[11px] text-carbon-ink-muted mb-1">
            이 행의 수량 ({line.unit})
          </label>
          <input
            ref={quantityRef}
            id={`${id}-quantity`}
            data-testid="pdm-mbom-map-quantity"
            value={line.quantity}
            onChange={(e) => actions.quantity(line.lineKey, e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-quantity-error` : undefined}
            className="h-8 w-32 bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs font-mono-num"
            inputMode="decimal"
            autoComplete="off"
          />
        </div>
        <Button variant="tertiary" size="sm" disabled={saving} data-testid="pdm-mbom-map-split" onClick={() => actions.split(line.lineKey)}>
          <Split className="w-3.5 h-3.5" aria-hidden="true" />
          행 나누기
        </Button>
        <Button variant="danger" size="sm" disabled={saving} data-testid="pdm-mbom-map-remove" onClick={() => actions.remove(line.lineKey)}>
          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
          행 삭제
        </Button>
      </div>
      {error && (
        <p id={`${id}-quantity-error`} role="alert" className="text-[11px] text-carbon-error">
          {error}
        </p>
      )}
      <div>
        <label htmlFor={`${id}-search`} className="block text-[11px] text-carbon-ink-muted mb-1">
          원본 행 찾기 (품번·이름)
        </label>
        <input
          id={`${id}-search`}
          data-testid="pdm-mbom-map-search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setLimit(OPTION_PAGE);
          }}
          className="h-8 w-full bg-carbon-canvas border border-carbon-hairline-control px-2 text-xs"
          autoComplete="off"
        />
      </div>
      <fieldset>
        <legend className="text-[11px] text-carbon-ink-muted mb-1">#{no} 행에 연결할 원본 행 (여러 개 선택 가능)</legend>
        <div className="max-h-64 overflow-y-auto border border-carbon-hairline divide-y divide-carbon-hairline">
          {found.slice(0, limit).map((item) => {
            const key = item.line.lineKey;
            const used = linesBySource.get(key)?.length ?? 0;
            return (
              <label key={key} className="flex items-start gap-2 p-2 cursor-pointer hover:bg-carbon-hover">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={linked.has(key)}
                  data-testid={`pdm-mbom-map-source-${key}`}
                  onChange={(e) => actions.link(line.lineKey, key, e.target.checked)}
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-mono-num text-carbon-ink">{sourceText(item)}</span>{' '}
                  <span className="text-carbon-ink-muted">{used === 0 ? '연결 안 됨' : `MBOM 행 ${used}개와 연결됨`}</span>
                </span>
              </label>
            );
          })}
          {found.length === 0 && (
            <p className="p-2 text-carbon-ink-muted">{sources.length === 0 ? '원본에 행이 없습니다.' : '찾는 원본 행이 없습니다.'}</p>
          )}
        </div>
        {found.length > limit && (
          <Button variant="ghost" size="sm" onClick={() => setLimit((prev) => prev + OPTION_PAGE)}>
            원본 행 더 보기 ({found.length - limit}개 남음)
          </Button>
        )}
      </fieldset>
    </div>
  );
};
