import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Info,
  Loader2,
  Lock,
  MinusCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  XCircle,
} from 'lucide-react';
import type { BomPathKey, BomViewProps, BomViewRow } from '../contract/bomView';
import {
  BOM_STATE_META,
  READONLY_REASON_META,
  type BomBadgeIcon,
} from './bomLabels';
import {
  buildBomTreeIndex,
  collectFieldErrorSummary,
  getAncestorKeys,
  getVisibleRows,
  isRowExpandable,
} from './bomTreeModel';
import { BomTreePanel } from './BomTreePanel';
import { BomDetailPanel } from './BomDetailPanel';
import './bom-view.css';

function renderBadgeIcon(icon: BomBadgeIcon): React.ReactNode {
  const cls = 'w-3.5 h-3.5 shrink-0';
  switch (icon) {
    case 'check':
      return <CheckCircle2 className={cls} aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle className={cls} aria-hidden="true" />;
    case 'error':
      return <XCircle className={cls} aria-hidden="true" />;
    case 'lock':
      return <Lock className={cls} aria-hidden="true" />;
    case 'clock':
      return <Clock className={cls} aria-hidden="true" />;
    case 'minus':
      return <MinusCircle className={cls} aria-hidden="true" />;
    case 'info':
    default:
      return <Info className={cls} aria-hidden="true" />;
  }
}

const BomViewContent: React.FC<BomViewProps> = ({
  load,
  root,
  rows,
  selectedKey,
  permission,
  draft,
  onSelect,
  onEditLine,
  onAddLine,
  onReplaceComponent,
  onRemoveLine,
  onSave,
  onDiscard,
  onRebase,
  onReload,
  onOpenPart,
}) => {
  const [collapsedKeys, setCollapsedKeys] = useState<Set<BomPathKey>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<BomPathKey | null>(null);
  const [liveMessage, setLiveMessage] = useState<string>('');

  const treeIndex = useMemo(() => buildBomTreeIndex(rows), [rows]);

  const selectedRow = useMemo(
    () => (selectedKey ? treeIndex.byPathKey.get(selectedKey) ?? null : null),
    [selectedKey, treeIndex],
  );

  // Auto-expand collapsed ancestors whenever selectedKey changes or newly resolves to a row.
  const prevSelectionRef = useRef<{ key: BomPathKey | null; found: boolean }>({
    key: null,
    found: false,
  });

  useEffect(() => {
    const found = selectedRow !== null;
    const prev = prevSelectionRef.current;
    prevSelectionRef.current = { key: selectedKey, found };

    if (!selectedKey || !found) return;
    if (prev.key === selectedKey && prev.found) return;

    const ancestors = getAncestorKeys(treeIndex, selectedKey);
    if (ancestors.length === 0) return;

    setCollapsedKeys((current) => {
      const needsChange = ancestors.some((ancestorKey) => current.has(ancestorKey));
      if (!needsChange) return current;
      const next = new Set(current);
      for (const ancestorKey of ancestors) {
        next.delete(ancestorKey);
      }
      return next;
    });
  }, [selectedKey, selectedRow, treeIndex]);

  const visibleRows = useMemo(
    () => getVisibleRows(rows, treeIndex, collapsedKeys),
    [rows, treeIndex, collapsedKeys],
  );

  const visibleKeySet = useMemo(
    () => new Set(visibleRows.map((row) => row.pathKey)),
    [visibleRows],
  );

  const activeTabStopKey: BomPathKey | null = useMemo(() => {
    if (focusedKey && visibleKeySet.has(focusedKey)) return focusedKey;
    if (selectedKey && visibleKeySet.has(selectedKey)) return selectedKey;
    return visibleRows[0]?.pathKey ?? null;
  }, [focusedKey, selectedKey, visibleKeySet, visibleRows]);

  const canEdit = permission.mode === 'edit';
  const activeDraft = canEdit ? draft : null;
  const saving = Boolean(activeDraft?.saving);
  const conflict = activeDraft?.conflict ?? null;
  const saveDisabled = !activeDraft || !activeDraft.dirty || saving || conflict !== null;
  const discardDisabled = !activeDraft || !activeDraft.dirty || saving;

  const fieldErrorEntries = useMemo(
    () => (canEdit ? collectFieldErrorSummary(rows, activeDraft?.fieldErrors) : []),
    [canEdit, rows, activeDraft?.fieldErrors],
  );

  const statusAnnouncement = useMemo(() => {
    if (load.kind === 'loading') return 'BOM 데이터를 불러오는 중입니다.';
    if (load.kind === 'error') return `BOM 조회 실패: ${load.error.message}`;
    if (load.refreshing) return '최신 BOM 데이터를 다시 불러오는 중입니다.';
    if (saving) return 'BOM 변경 사항을 저장하는 중입니다.';
    if (liveMessage) return liveMessage;
    return '';
  }, [load, saving, liveMessage]);

  const handleSetExpanded = (pathKey: BomPathKey, row: BomViewRow, expanded: boolean) => {
    setCollapsedKeys((prev) => {
      const currentlyCollapsed = prev.has(pathKey);
      if (expanded && !currentlyCollapsed) return prev;
      if (!expanded && currentlyCollapsed) return prev;
      const next = new Set(prev);
      if (expanded) {
        next.delete(pathKey);
      } else {
        next.add(pathKey);
      }
      return next;
    });
    setLiveMessage(`${row.number} ${row.name} 하위 항목 ${expanded ? '펼침' : '접힘'}`);
  };

  const handleToggleExpand = (pathKey: BomPathKey, row: BomViewRow) => {
    const willExpand = collapsedKeys.has(pathKey);
    handleSetExpanded(pathKey, row, willExpand);
  };

  const handleExpandAll = () => {
    setCollapsedKeys(new Set());
    setLiveMessage('모든 하위 BOM 항목을 펼쳤습니다.');
  };

  const handleCollapseAll = () => {
    const next = new Set<BomPathKey>();
    for (const row of rows) {
      if (isRowExpandable(treeIndex, row)) {
        next.add(row.pathKey);
      }
    }
    setCollapsedKeys(next);
    setLiveMessage('모든 하위 BOM 항목을 접었습니다.');
  };

  if (load.kind === 'loading') {
    return (
      <div className="bom-view" data-testid="bom-view">
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="bom-view__state-panel"
          data-testid="bom-loading-state"
        >
          <Loader2 className="w-5 h-5 animate-spin text-carbon-accent" aria-hidden="true" />
          <p className="bom-view__banner-title">BOM 데이터를 불러오는 중입니다...</p>
          <p className="bom-view__banner-meta">트리 구조와 최신 개정 정보를 조회하고 있습니다.</p>
        </div>
      </div>
    );
  }

  if (load.kind === 'error') {
    return (
      <div className="bom-view" data-testid="bom-view">
        <div
          role="alert"
          className="bom-view__state-panel bom-view__state-panel--error"
          data-testid="bom-error-state"
        >
          <div className="bom-view__banner-body">
            <AlertOctagon className="w-5 h-5 shrink-0 text-carbon-error" aria-hidden="true" />
            <div className="bom-view__banner-content">
              <p className="bom-view__banner-title bom-view__banner-title--error">
                BOM을 불러오지 못했습니다.
              </p>
              <p className="bom-view__banner-text">{load.error.message}</p>
              {load.error.traceId && (
                <p className="bom-view__banner-meta bom-view__mono" data-testid="bom-error-trace-id">
                  traceId: {load.error.traceId}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            className="bom-view__btn bom-view__btn--primary"
            onClick={onReload}
            data-testid="bom-error-reload-btn"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>다시 조회</span>
          </button>
        </div>
      </div>
    );
  }

  const rootStateMeta = root ? BOM_STATE_META[root.state] : null;
  const readonlyMeta = permission.mode === 'readonly' ? READONLY_REASON_META[permission.reason] : null;

  return (
    <div className="bom-view" data-testid="bom-view">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="bom-view__sr-only"
        data-testid="bom-live-region"
      >
        {statusAnnouncement}
      </div>

      {/* Header & Global Command Bar */}
      <header className="bom-view__header" data-testid="bom-header">
        <div className="bom-view__header-main">
          {root ? (
            <>
              <div className="bom-view__header-eyebrow">
                <span className="bom-view__mono" data-testid="bom-root-number">
                  {root.number}
                </span>
                <span className="bom-view__badge bom-view__badge--neutral bom-view__mono">
                  품목 {root.partRevision}
                </span>
                <span className="bom-view__badge bom-view__badge--neutral bom-view__mono">
                  BOM {root.bomRevision}
                </span>
                {rootStateMeta && (
                  <span
                    className={`bom-view__badge bom-view__badge--${rootStateMeta.tone}`}
                    data-testid="bom-root-state"
                  >
                    {renderBadgeIcon(rootStateMeta.icon)}
                    <span>{rootStateMeta.label}</span>
                  </span>
                )}
                {readonlyMeta ? (
                  <span className="bom-view__badge bom-view__badge--neutral" data-testid="bom-permission-badge">
                    <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>읽기 전용 · {readonlyMeta.shortLabel}</span>
                  </span>
                ) : (
                  <span className="bom-view__badge bom-view__badge--info" data-testid="bom-permission-badge">
                    <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>편집 가능</span>
                  </span>
                )}
                {activeDraft && (
                  <span className="bom-view__mono" data-testid="bom-base-version">
                    {activeDraft.pendingVersionLabel ?? `기준 v${activeDraft.baseVersion}`}
                  </span>
                )}
                {activeDraft?.dirty && (
                  <span className="bom-view__badge bom-view__badge--warning" data-testid="bom-dirty-badge">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>저장되지 않은 변경</span>
                  </span>
                )}
              </div>
              <div className="bom-view__header-title-row">
                <h1 className="bom-view__title">{root.name}</h1>
                <button
                  type="button"
                  className="bom-view__btn bom-view__btn--ghost bom-view__btn--sm"
                  onClick={() => onOpenPart(root.partId, root.partRevisionId)}
                  data-testid="bom-open-root-part-btn"
                >
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>루트 품목 보기</span>
                </button>
              </div>
            </>
          ) : (
            <div className="bom-view__header-eyebrow">
              <h1 className="bom-view__title">BOM 구조</h1>
              {readonlyMeta && (
                <span className="bom-view__badge bom-view__badge--neutral" data-testid="bom-permission-badge">
                  <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>읽기 전용 · {readonlyMeta.shortLabel}</span>
                </span>
              )}
              {activeDraft && (
                <span className="bom-view__mono" data-testid="bom-base-version">
                  {activeDraft.pendingVersionLabel ?? `기준 v${activeDraft.baseVersion}`}
                </span>
              )}
              {activeDraft?.dirty && (
                <span className="bom-view__badge bom-view__badge--warning" data-testid="bom-dirty-badge">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>저장되지 않은 변경</span>
                </span>
              )}
            </div>
          )}
        </div>

        <div className="bom-view__actions">
          <button
            type="button"
            className="bom-view__btn bom-view__btn--tertiary"
            onClick={onReload}
            data-testid="bom-reload-btn"
          >
            <RefreshCw className={`w-4 h-4 ${load.refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>다시 조회</span>
          </button>

          {canEdit && (
            <>
              <button
                type="button"
                className="bom-view__btn bom-view__btn--secondary"
                disabled={saving}
                onClick={onAddLine}
                data-testid="bom-add-line-btn"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>하위 품목 추가</span>
              </button>

              {activeDraft && !conflict && (
                <button
                  type="button"
                  className="bom-view__btn bom-view__btn--tertiary"
                  disabled={discardDisabled}
                  onClick={onDiscard}
                  data-testid="bom-discard-btn"
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  <span>변경 버리기</span>
                </button>
              )}

              {activeDraft && (
                <button
                  type="button"
                  className="bom-view__btn bom-view__btn--primary"
                  disabled={saveDisabled}
                  onClick={onSave}
                  data-testid="bom-save-btn"
                >
                  {saving ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Save className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{saving ? '저장 중...' : '저장'}</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Banners: Readonly, Refreshing, Refresh Error, Saving, Conflict, Save Error, Field Errors */}
      <div className="bom-view__banners">
        {readonlyMeta && (
          <div
            role="status"
            className="bom-view__banner bom-view__banner--info"
            data-testid="bom-readonly-banner"
          >
            <div className="bom-view__banner-body">
              <Lock className="w-4 h-4 shrink-0 text-carbon-ink" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title">읽기 전용 · {readonlyMeta.shortLabel}</p>
                <p className="bom-view__banner-text">{readonlyMeta.message}</p>
              </div>
            </div>
          </div>
        )}

        {load.refreshing && (
          <div
            role="status"
            className="bom-view__banner bom-view__banner--info"
            data-testid="bom-refreshing-banner"
          >
            <div className="bom-view__banner-body">
              <Loader2 className="w-4 h-4 shrink-0 animate-spin text-carbon-accent" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title">최신 BOM 데이터를 다시 불러오는 중입니다.</p>
                <p className="bom-view__banner-meta">현재 표시된 행과 편집 초안은 그대로 유지됩니다.</p>
              </div>
            </div>
          </div>
        )}

        {load.refreshError && (
          <div
            role="alert"
            className="bom-view__banner bom-view__banner--error"
            data-testid="bom-refresh-error-banner"
          >
            <div className="bom-view__banner-body">
              <AlertOctagon className="w-4 h-4 shrink-0 text-carbon-error" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title bom-view__banner-title--error">
                  재조회 실패 (현재 화면과 초안은 유지됩니다)
                </p>
                <p className="bom-view__banner-text">{load.refreshError.message}</p>
                {load.refreshError.traceId && (
                  <p className="bom-view__banner-meta bom-view__mono">
                    traceId: {load.refreshError.traceId}
                  </p>
                )}
              </div>
            </div>
            <div className="bom-view__actions">
              <button
                type="button"
                className="bom-view__btn bom-view__btn--tertiary bom-view__btn--sm"
                onClick={onReload}
                data-testid="bom-refresh-retry-btn"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>다시 조회</span>
              </button>
            </div>
          </div>
        )}

        {saving && (
          <div
            role="status"
            className="bom-view__banner bom-view__banner--info"
            data-testid="bom-saving-banner"
          >
            <div className="bom-view__banner-body">
              <Loader2 className="w-4 h-4 shrink-0 animate-spin text-carbon-accent" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title">변경 사항을 저장하는 중입니다...</p>
                <p className="bom-view__banner-meta">입력을 유지한 상태로 중복 저장을 방지합니다.</p>
              </div>
            </div>
          </div>
        )}

        {activeDraft && conflict && (
          <div
            role="alert"
            className="bom-view__banner bom-view__banner--conflict"
            data-testid="bom-conflict-banner"
          >
            <div className="bom-view__banner-body">
              <AlertTriangle className="w-4 h-4 shrink-0 text-carbon-error" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title bom-view__banner-title--error">
                  {conflict.kind === 'unconfirmed' ? '서버의 저장 결과를 확인하지 못했습니다' : conflict.kind === 'save-rejected'
                    ? '버전 충돌로 저장이 거절되었습니다 (409 STALE_VERSION)'
                    : '편집 중 서버에서 새 버전이 감지되었습니다'}
                </p>
                {conflict.remoteVersion !== null ? (
                  <p className="bom-view__banner-text">
                    현재 편집 기준 <strong className="bom-view__mono">v{activeDraft.baseVersion}</strong> · 서버
                    최신 <strong className="bom-view__mono">v{conflict.remoteVersion}</strong>. 초안은 그대로
                    보존됩니다. 최신 버전 위에 내 변경을 유지하거나 변경을 버리고 최신본을 적용하세요.
                  </p>
                ) : (
                  <p className="bom-view__banner-text">
                    현재 편집 기준 <strong className="bom-view__mono">v{activeDraft.baseVersion}</strong>. 아직
                    서버 최신본을 받지 못했습니다. 초안은 그대로 보존되며, 먼저 최신본을 다시 조회하세요.
                  </p>
                )}
              </div>
            </div>

            <div className="bom-view__actions">
              {conflict.remoteVersion !== null ? (
                <>
                  <button
                    type="button"
                    className="bom-view__btn bom-view__btn--primary bom-view__btn--sm"
                    disabled={saving}
                    onClick={onRebase}
                    data-testid="bom-conflict-rebase-btn"
                  >
                    <span>내 변경 유지 (v{conflict.remoteVersion} 기준)</span>
                  </button>
                  <button
                    type="button"
                    className="bom-view__btn bom-view__btn--tertiary bom-view__btn--sm"
                    disabled={saving}
                    onClick={onDiscard}
                    data-testid="bom-conflict-discard-btn"
                  >
                    <span>변경 버리고 최신본 적용</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="bom-view__btn bom-view__btn--primary bom-view__btn--sm"
                  disabled={saving}
                  onClick={onReload}
                  data-testid="bom-conflict-reload-btn"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>최신본 다시 조회</span>
                </button>
              )}
            </div>
          </div>
        )}

        {activeDraft?.saveError && (
          <div
            role="alert"
            className="bom-view__banner bom-view__banner--error"
            data-testid="bom-save-error-banner"
          >
            <div className="bom-view__banner-body">
              <AlertOctagon className="w-4 h-4 shrink-0 text-carbon-error" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title bom-view__banner-title--error">
                  저장 실패 (초안은 그대로 유지됩니다)
                </p>
                <p className="bom-view__banner-text">{activeDraft.saveError.message}</p>
                {activeDraft.saveError.traceId && (
                  <p className="bom-view__banner-meta bom-view__mono" data-testid="bom-save-error-trace-id">
                    traceId: {activeDraft.saveError.traceId}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {fieldErrorEntries.length > 0 && (
          <div
            role="alert"
            className="bom-view__banner bom-view__banner--error"
            data-testid="bom-field-errors-summary"
          >
            <div className="bom-view__banner-body">
              <AlertOctagon className="w-4 h-4 shrink-0 text-carbon-error" aria-hidden="true" />
              <div className="bom-view__banner-content">
                <p className="bom-view__banner-title bom-view__banner-title--error">
                  입력 검증 오류 {fieldErrorEntries.length}건을 확인하세요
                </p>
                <ul className="bom-view__error-list">
                  {fieldErrorEntries.map((entry) => (
                    <li key={entry.id}>
                      {entry.pathKey ? (
                        <button
                          type="button"
                          className="bom-view__link-btn"
                          onClick={() => onSelect(entry.pathKey!)}
                        >
                          [{entry.rowLabel} · {entry.fieldLabel}] {entry.message}
                        </button>
                      ) : (
                        <span>
                          [{entry.rowLabel} · {entry.fieldLabel}] {entry.message}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Main Split Workspace: Tree + Selected Row Detail */}
      <div className="bom-view__workspace" data-testid="bom-workspace">
        <BomTreePanel
          rows={rows}
          visibleRows={visibleRows}
          treeIndex={treeIndex}
          selectedKey={selectedKey}
          activeTabStopKey={activeTabStopKey}
          collapsedKeys={collapsedKeys}
          permission={permission}
          fieldErrors={activeDraft?.fieldErrors}
          saving={saving}
          onSelect={onSelect}
          onFocusRow={setFocusedKey}
          onToggleExpand={handleToggleExpand}
          onSetExpanded={handleSetExpanded}
          onExpandAll={handleExpandAll}
          onCollapseAll={handleCollapseAll}
          onAddLine={onAddLine}
        />

        <BomDetailPanel
          root={root}
          selectedRow={selectedRow}
          treeIndex={treeIndex}
          permission={permission}
          draft={activeDraft}
          onEditLine={onEditLine}
          onReplaceComponent={onReplaceComponent}
          onRemoveLine={onRemoveLine}
          onOpenPart={onOpenPart}
        />
      </div>
    </div>
  );
};

/**
 * BOM 트리 + 선택 행 상세 통합 표현 컴포넌트 (Wave 2 D).
 *
 * `contextKey`가 변경되면 내부 펼침·포커스·안내 상태를 동일 렌더에서 즉시 초기화한다.
 */
export const BomView: React.FC<BomViewProps> = (props) => (
  <BomViewContent key={props.contextKey} {...props} />
);
