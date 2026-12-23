import React, { useRef } from 'react';
import {
  AlertOctagon,
  ChevronDown,
  ChevronRight,
  Lock,
  Plus,
} from 'lucide-react';
import {
  BOM_ROOT_KEY,
  type BomDraftState,
  type BomPathKey,
  type BomPermission,
  type BomViewRow,
} from '../contract/bomView';
import { ROW_CHANGE_META } from './bomLabels';
import {
  hasAnyRowFieldError,
  isRowExpandable,
  type BomTreeIndex,
} from './bomTreeModel';

export interface BomTreePanelProps {
  rows: readonly BomViewRow[];
  visibleRows: readonly BomViewRow[];
  treeIndex: BomTreeIndex;
  selectedKey: BomPathKey | null;
  activeTabStopKey: BomPathKey | null;
  collapsedKeys: ReadonlySet<BomPathKey>;
  permission: BomPermission;
  fieldErrors: BomDraftState['fieldErrors'] | undefined;
  saving: boolean;
  onSelect: (pathKey: BomPathKey) => void;
  onFocusRow: (pathKey: BomPathKey) => void;
  onToggleExpand: (pathKey: BomPathKey, row: BomViewRow) => void;
  onSetExpanded: (pathKey: BomPathKey, row: BomViewRow, expanded: boolean) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onAddLine: () => void;
}

function isEditableInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export const BomTreePanel: React.FC<BomTreePanelProps> = ({
  rows,
  visibleRows,
  treeIndex,
  selectedKey,
  activeTabStopKey,
  collapsedKeys,
  permission,
  fieldErrors,
  saving,
  onSelect,
  onFocusRow,
  onToggleExpand,
  onSetExpanded,
  onExpandAll,
  onCollapseAll,
  onAddLine,
}) => {
  const rowRefs = useRef<Map<BomPathKey, HTMLDivElement>>(new Map());
  const canEdit = permission.mode === 'edit';
  const hasAnyExpandable = rows.some((row) => isRowExpandable(treeIndex, row));

  const moveDomFocus = (targetKey: BomPathKey) => {
    onFocusRow(targetKey);
    const el = rowRefs.current.get(targetKey);
    if (el) {
      el.focus();
    }
  };

  const handleRowKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
    row: BomViewRow,
    visibleIndex: number,
  ) => {
    if (isEditableInputTarget(event.target)) return;

    const expandable = isRowExpandable(treeIndex, row);
    const isExpanded = expandable && !collapsedKeys.has(row.pathKey);

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = visibleRows[visibleIndex + 1];
        if (next) moveDomFocus(next.pathKey);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev = visibleRows[visibleIndex - 1];
        if (prev) moveDomFocus(prev.pathKey);
        break;
      }
      case 'Home': {
        event.preventDefault();
        const first = visibleRows[0];
        if (first) moveDomFocus(first.pathKey);
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = visibleRows[visibleRows.length - 1];
        if (last) moveDomFocus(last.pathKey);
        break;
      }
      case 'ArrowRight': {
        event.preventDefault();
        if (!expandable) return;
        if (!isExpanded) {
          onSetExpanded(row.pathKey, row, true);
        } else {
          const children = treeIndex.childrenByParent.get(row.pathKey);
          const firstChild = children?.[0];
          if (firstChild) {
            moveDomFocus(firstChild.pathKey);
          }
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (expandable && isExpanded) {
          onSetExpanded(row.pathKey, row, false);
        } else if (row.parentKey !== BOM_ROOT_KEY && treeIndex.byPathKey.has(row.parentKey)) {
          moveDomFocus(row.parentKey);
        }
        break;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        onFocusRow(row.pathKey);
        onSelect(row.pathKey);
        break;
      }
      default:
        break;
    }
  };

  return (
    <section
      className="bom-view__pane"
      aria-label="BOM 구조 트리 영역"
      data-testid="bom-tree-pane"
    >
      <div className="bom-view__pane-header">
        <div>
          <h2 className="bom-view__pane-title">BOM 구성 트리</h2>
          <span className="bom-view__pane-meta" data-testid="bom-row-count">
            표시 {visibleRows.length}건 / 전체 {rows.length}건
          </span>
        </div>
        {hasAnyExpandable && (
          <div className="bom-view__actions">
            <button
              type="button"
              className="bom-view__btn bom-view__btn--ghost bom-view__btn--sm"
              onClick={onExpandAll}
              data-testid="bom-expand-all"
            >
              모두 펼치기
            </button>
            <button
              type="button"
              className="bom-view__btn bom-view__btn--ghost bom-view__btn--sm"
              onClick={onCollapseAll}
              data-testid="bom-collapse-all"
            >
              모두 접기
            </button>
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="bom-view__state-panel" data-testid="bom-empty-state">
          <p className="bom-view__banner-title">등록된 하위 구성 품목이 없습니다.</p>
          <p className="bom-view__banner-meta">
            {canEdit
              ? '하위 품목을 추가해 BOM 구조를 구성할 수 있습니다.'
              : '현재 BOM에는 등록된 하위 품목이 없습니다.'}
          </p>
          {canEdit && (
            <button
              type="button"
              className="bom-view__btn bom-view__btn--primary"
              disabled={saving}
              onClick={onAddLine}
              data-testid="bom-empty-add-line"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>하위 품목 추가</span>
            </button>
          )}
        </div>
      ) : (
        <div
          role="tree"
          aria-label="BOM 구조 트리"
          className="bom-view__tree"
          data-testid="bom-tree"
        >
          {visibleRows.map((row, visibleIndex) => {
            const expandable = isRowExpandable(treeIndex, row);
            const isExpanded = expandable && !collapsedKeys.has(row.pathKey);
            const isSelected = row.pathKey === selectedKey;
            const isTabStop = row.pathKey === activeTabStopKey;
            const isSubBomRow = row.parentKey !== BOM_ROOT_KEY;
            const pos = treeIndex.siblingPositions.get(row.pathKey) ?? {
              posInSet: 1,
              setSize: 1,
            };
            const rowHasError = canEdit && row.editable && hasAnyRowFieldError(fieldErrors, row.lineKey);
            const changeMeta = row.change ? ROW_CHANGE_META[row.change] : null;
            const clampedDepth = Math.min(Math.max(row.depth - 1, 0), 6);

            const rowClasses = [
              'bom-view__tree-row',
              isSelected ? 'bom-view__tree-row--selected' : '',
              rowHasError ? 'bom-view__tree-row--error' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <div
                key={row.pathKey}
                ref={(el) => {
                  if (el) {
                    rowRefs.current.set(row.pathKey, el);
                  } else {
                    rowRefs.current.delete(row.pathKey);
                  }
                }}
                role="treeitem"
                tabIndex={isTabStop ? 0 : -1}
                aria-level={row.depth}
                aria-setsize={pos.setSize}
                aria-posinset={pos.posInSet}
                aria-selected={isSelected}
                aria-expanded={expandable ? isExpanded : undefined}
                data-testid={`bom-row-${row.pathKey}`}
                data-path-key={row.pathKey}
                data-line-key={row.lineKey}
                style={{ '--bom-depth': clampedDepth } as React.CSSProperties}
                className={rowClasses}
                onFocus={() => onFocusRow(row.pathKey)}
                onClick={() => {
                  onFocusRow(row.pathKey);
                  onSelect(row.pathKey);
                }}
                onKeyDown={(e) => handleRowKeyDown(e, row, visibleIndex)}
              >
                <div className="bom-view__tree-row-left">
                  {expandable ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`${row.number} ${row.name} ${isExpanded ? '접기' : '펼치기'}`}
                      data-testid={`bom-toggle-${row.pathKey}`}
                      className="bom-view__toggle-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFocusRow(row.pathKey);
                        onToggleExpand(row.pathKey, row);
                      }}
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  ) : (
                    <span className="bom-view__toggle-spacer" aria-hidden="true" />
                  )}

                  <div className="bom-view__row-identity">
                    <div className="bom-view__row-headline">
                      <span className="bom-view__part-number bom-view__mono">{row.number}</span>
                      <span className="bom-view__part-name">{row.name}</span>
                      <span className="bom-view__badge bom-view__badge--neutral bom-view__mono">
                        {row.partRevision}
                      </span>
                      {changeMeta && (
                        <span className={`bom-view__badge bom-view__badge--${changeMeta.tone}`}>
                          <span>{changeMeta.label}</span>
                        </span>
                      )}
                      {isSubBomRow && (
                        <span
                          className="bom-view__badge bom-view__badge--neutral"
                          title="하위 BOM에 속한 행은 해당 하위 BOM에서 편집할 수 있습니다."
                        >
                          <Lock className="w-3 h-3" aria-hidden="true" />
                          <span>하위 BOM</span>
                        </span>
                      )}
                      {rowHasError && (
                        <span
                          className="bom-view__badge bom-view__badge--error"
                          data-testid={`bom-row-error-badge-${row.pathKey}`}
                        >
                          <AlertOctagon className="w-3 h-3" aria-hidden="true" />
                          <span>입력 오류</span>
                        </span>
                      )}
                    </div>
                    <div className="bom-view__row-subline">
                      <span className="bom-view__mono">L{row.depth}</span>
                      <span className="bom-view__mono">순번 {row.sortNo}</span>
                      <span className="bom-view__mono" title={`선택 경로 ${row.pathKey}`}>
                        경로 {row.pathKey}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="bom-view__tree-row-right">
                  <span className="bom-view__qty-main bom-view__mono">
                    {row.quantity} {row.unit}
                  </span>
                  <span className="bom-view__qty-total bom-view__mono">
                    누계 {row.totalQuantity}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
