import React, { useId } from 'react';
import {
  AlertOctagon,
  ExternalLink,
  Lock,
  Repeat2,
  Trash2,
} from 'lucide-react';
import type {
  BomDraftState,
  BomLineEdit,
  BomPermission,
  BomViewRoot,
  BomViewRow,
} from '../contract/bomView';
import { READONLY_REASON_META, ROW_CHANGE_META } from './bomLabels';
import { getPathChain, getRowFieldErrors, type BomTreeIndex } from './bomTreeModel';

export interface BomDetailPanelProps {
  root: BomViewRoot | null;
  selectedRow: BomViewRow | null;
  treeIndex: BomTreeIndex;
  permission: BomPermission;
  draft: BomDraftState | null;
  onEditLine: (lineKey: string, edit: BomLineEdit) => void;
  onReplaceComponent: (lineKey: string) => void;
  onRemoveLine: (lineKey: string) => void;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}

export const BomDetailPanel: React.FC<BomDetailPanelProps> = ({
  root,
  selectedRow,
  treeIndex,
  permission,
  draft,
  onEditLine,
  onReplaceComponent,
  onRemoveLine,
  onOpenPart,
}) => {
  const baseId = useId();
  const isReadonlyMode = permission.mode === 'readonly';
  const saving = Boolean(draft?.saving);

  if (!selectedRow) {
    return (
      <aside
        className="bom-view__pane"
        aria-label="선택 행 상세"
        data-testid="bom-detail-pane"
      >
        <div className="bom-view__pane-header">
          <h2 className="bom-view__pane-title">선택 행 상세</h2>
        </div>
        <div className="bom-view__detail-body">
          <div className="bom-view__empty-detail" data-testid="bom-no-selection">
            <p className="bom-view__banner-title">선택된 BOM 행이 없습니다.</p>
            <p className="bom-view__banner-meta">
              트리에서 행을 클릭하거나 방향키로 이동 후 Enter를 눌러 상세 정보와 편집 항목을 확인하세요.
            </p>
          </div>
        </div>
      </aside>
    );
  }

  const pathChain = getPathChain(treeIndex, selectedRow.pathKey);
  const canEditThisRow = !isReadonlyMode && selectedRow.editable;
  const rowErrors = canEditThisRow
    ? getRowFieldErrors(draft?.fieldErrors, selectedRow.lineKey)
    : undefined;
  const changeMeta = selectedRow.change ? ROW_CHANGE_META[selectedRow.change] : null;

  const qtyId = `${baseId}-quantity`;
  const qtyErrId = `${baseId}-quantity-error`;
  const unitId = `${baseId}-unit`;
  const unitErrId = `${baseId}-unit-error`;
  const sortNoId = `${baseId}-sortNo`;
  const sortNoErrId = `${baseId}-sortNo-error`;
  const noteId = `${baseId}-note`;
  const noteErrId = `${baseId}-note-error`;

  const sortNoValue = Number.isFinite(selectedRow.sortNo) ? String(selectedRow.sortNo) : '';

  return (
    <aside
      className="bom-view__pane"
      aria-label="선택 행 상세"
      data-testid="bom-detail-pane"
    >
      <div className="bom-view__pane-header">
        <div>
          <h2 className="bom-view__pane-title">선택 행 상세</h2>
          <span className="bom-view__pane-meta bom-view__mono" data-testid="bom-detail-path-key">
            {selectedRow.pathKey}
          </span>
        </div>
        {changeMeta && (
          <span className={`bom-view__badge bom-view__badge--${changeMeta.tone}`}>
            {changeMeta.label}
          </span>
        )}
      </div>

      <div className="bom-view__detail-body">
        <div className="bom-view__breadcrumb" aria-label="선택 행 경로">
          <span className="bom-view__meta-label">발생 경로</span>
          <div className="bom-view__breadcrumb-trail" data-testid="bom-detail-breadcrumb">
            {root && (
              <>
                <span className="bom-view__mono">{root.number}</span>
                <span aria-hidden="true">&gt;</span>
              </>
            )}
            {pathChain.map((node, idx) => (
              <React.Fragment key={node.pathKey}>
                {idx > 0 && <span aria-hidden="true">&gt;</span>}
                <span>
                  <strong className="bom-view__mono">{node.number}</strong> {node.name}
                </span>
              </React.Fragment>
            ))}
          </div>
        </div>

        <div className="bom-view__detail-top">
          <div style={{ minWidth: 0, flex: '1 1 180px' }}>
            <div className="bom-view__row-headline">
              <span className="bom-view__part-number bom-view__mono">{selectedRow.number}</span>
              <span className="bom-view__badge bom-view__badge--neutral bom-view__mono">
                {selectedRow.partRevision}
              </span>
            </div>
            <h3 className="bom-view__detail-part-title">{selectedRow.name}</h3>
          </div>

          <button
            type="button"
            className="bom-view__btn bom-view__btn--tertiary bom-view__btn--sm"
            onClick={() => onOpenPart(selectedRow.partId, selectedRow.partRevisionId)}
            data-testid="bom-open-part-btn"
          >
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            <span>품목 상세 열기</span>
          </button>
        </div>

        <dl className="bom-view__meta-grid">
          <div className="bom-view__meta-item">
            <dt className="bom-view__meta-label">누계 수량</dt>
            <dd className="bom-view__meta-value bom-view__mono" data-testid="bom-detail-total-qty">
              {selectedRow.totalQuantity} {selectedRow.unit}
            </dd>
          </div>
          <div className="bom-view__meta-item">
            <dt className="bom-view__meta-label">트리 단계</dt>
            <dd className="bom-view__meta-value bom-view__mono">Level {selectedRow.depth}</dd>
          </div>
          <div className="bom-view__meta-item">
            <dt className="bom-view__meta-label">행 키 (lineKey)</dt>
            <dd className="bom-view__meta-value bom-view__mono">{selectedRow.lineKey}</dd>
          </div>
          <div className="bom-view__meta-item">
            <dt className="bom-view__meta-label">편집 가능 여부</dt>
            <dd className="bom-view__meta-value">
              {canEditThisRow ? '직접 하위 행 (편집 가능)' : '읽기 전용'}
            </dd>
          </div>
        </dl>

        {isReadonlyMode ? (
          <div className="bom-view__form" data-testid="bom-detail-readonly">
            <div className="bom-view__banner bom-view__banner--info" role="note">
              <div className="bom-view__banner-body">
                <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
                <div className="bom-view__banner-content">
                  <p className="bom-view__banner-title">
                    읽기 전용 ({READONLY_REASON_META[permission.reason].shortLabel})
                  </p>
                  <p className="bom-view__banner-text">
                    {READONLY_REASON_META[permission.reason].message}
                  </p>
                </div>
              </div>
            </div>
            <dl className="bom-view__readonly-dl">
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">수량</dt>
                <dd className="bom-view__meta-value bom-view__mono">{selectedRow.quantity}</dd>
              </div>
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">단위</dt>
                <dd className="bom-view__meta-value">{selectedRow.unit}</dd>
              </div>
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">순번</dt>
                <dd className="bom-view__meta-value bom-view__mono">{sortNoValue}</dd>
              </div>
              <div className="bom-view__meta-item bom-view__readonly-dl-full">
                <dt className="bom-view__meta-label">비고</dt>
                <dd className="bom-view__meta-value">{selectedRow.note || '—'}</dd>
              </div>
            </dl>
          </div>
        ) : !selectedRow.editable ? (
          <div className="bom-view__form" data-testid="bom-detail-subbom-readonly">
            <div className="bom-view__banner bom-view__banner--info" role="note">
              <div className="bom-view__banner-body">
                <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
                <div className="bom-view__banner-content">
                  <p className="bom-view__banner-title">편집 불가 행 (하위 BOM 소속)</p>
                  <p className="bom-view__banner-text">
                    하위 BOM의 행은 이 화면에서 직접 수정할 수 없습니다. 해당 하위 품목의 BOM에서 편집하세요.
                  </p>
                </div>
              </div>
            </div>
            <dl className="bom-view__readonly-dl">
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">수량</dt>
                <dd className="bom-view__meta-value bom-view__mono">{selectedRow.quantity}</dd>
              </div>
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">단위</dt>
                <dd className="bom-view__meta-value">{selectedRow.unit}</dd>
              </div>
              <div className="bom-view__meta-item">
                <dt className="bom-view__meta-label">순번</dt>
                <dd className="bom-view__meta-value bom-view__mono">{sortNoValue}</dd>
              </div>
              <div className="bom-view__meta-item bom-view__readonly-dl-full">
                <dt className="bom-view__meta-label">비고</dt>
                <dd className="bom-view__meta-value">{selectedRow.note || '—'}</dd>
              </div>
            </dl>
          </div>
        ) : (
          <div className="bom-view__form" data-testid="bom-detail-editor">
            {rowErrors?.row && (
              <div
                role="alert"
                className="bom-view__banner bom-view__banner--error"
                data-testid="bom-row-level-error"
              >
                <div className="bom-view__banner-body">
                  <AlertOctagon className="w-4 h-4 shrink-0 text-carbon-error" aria-hidden="true" />
                  <div className="bom-view__banner-content">
                    <p className="bom-view__banner-title bom-view__banner-title--error">행 오류</p>
                    <p className="bom-view__banner-text">{rowErrors.row}</p>
                  </div>
                </div>
              </div>
            )}

            <div className="bom-view__form-grid">
              <div className="bom-view__field">
                <label htmlFor={qtyId} className="bom-view__label">
                  수량
                </label>
                <input
                  id={qtyId}
                  name="quantity"
                  type="text"
                  inputMode="decimal"
                  className={`bom-view__input bom-view__mono ${rowErrors?.quantity ? 'bom-view__input--error' : ''}`}
                  value={selectedRow.quantity}
                  aria-invalid={rowErrors?.quantity ? 'true' : undefined}
                  aria-describedby={rowErrors?.quantity ? qtyErrId : undefined}
                  onChange={(e) => onEditLine(selectedRow.lineKey, { quantity: e.target.value })}
                />
                {rowErrors?.quantity && (
                  <p id={qtyErrId} role="alert" className="bom-view__field-error">
                    <AlertOctagon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{rowErrors.quantity}</span>
                  </p>
                )}
              </div>

              <div className="bom-view__field">
                <label htmlFor={unitId} className="bom-view__label">
                  단위
                </label>
                <input
                  id={unitId}
                  name="unit"
                  type="text"
                  className={`bom-view__input ${rowErrors?.unit ? 'bom-view__input--error' : ''}`}
                  value={selectedRow.unit}
                  aria-invalid={rowErrors?.unit ? 'true' : undefined}
                  aria-describedby={rowErrors?.unit ? unitErrId : undefined}
                  onChange={(e) => onEditLine(selectedRow.lineKey, { unit: e.target.value })}
                />
                {rowErrors?.unit && (
                  <p id={unitErrId} role="alert" className="bom-view__field-error">
                    <AlertOctagon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{rowErrors.unit}</span>
                  </p>
                )}
              </div>

              <div className="bom-view__field">
                <label htmlFor={sortNoId} className="bom-view__label">
                  순번
                </label>
                <input
                  id={sortNoId}
                  name="sortNo"
                  type="text"
                  inputMode="numeric"
                  className={`bom-view__input bom-view__mono ${rowErrors?.sortNo ? 'bom-view__input--error' : ''}`}
                  value={sortNoValue}
                  aria-invalid={rowErrors?.sortNo ? 'true' : undefined}
                  aria-describedby={rowErrors?.sortNo ? sortNoErrId : undefined}
                  onChange={(e) => onEditLine(selectedRow.lineKey, { sortNo: e.target.value })}
                />
                {rowErrors?.sortNo && (
                  <p id={sortNoErrId} role="alert" className="bom-view__field-error">
                    <AlertOctagon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{rowErrors.sortNo}</span>
                  </p>
                )}
              </div>

              <div className="bom-view__field bom-view__field--full">
                <label htmlFor={noteId} className="bom-view__label">
                  비고
                </label>
                <textarea
                  id={noteId}
                  name="note"
                  rows={2}
                  className={`bom-view__input bom-view__textarea ${rowErrors?.note ? 'bom-view__input--error' : ''}`}
                  value={selectedRow.note ?? ''}
                  aria-invalid={rowErrors?.note ? 'true' : undefined}
                  aria-describedby={rowErrors?.note ? noteErrId : undefined}
                  onChange={(e) => onEditLine(selectedRow.lineKey, { note: e.target.value })}
                />
                {rowErrors?.note && (
                  <p id={noteErrId} role="alert" className="bom-view__field-error">
                    <AlertOctagon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{rowErrors.note}</span>
                  </p>
                )}
              </div>
            </div>

            <div className="bom-view__detail-actions">
              <button
                type="button"
                className="bom-view__btn bom-view__btn--tertiary bom-view__btn--sm"
                disabled={saving}
                onClick={() => onReplaceComponent(selectedRow.lineKey)}
                data-testid="bom-replace-component-btn"
              >
                <Repeat2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>자품목 교체</span>
              </button>
              <button
                type="button"
                className="bom-view__btn bom-view__btn--danger bom-view__btn--sm"
                disabled={saving}
                onClick={() => onRemoveLine(selectedRow.lineKey)}
                data-testid="bom-remove-line-btn"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>행 삭제</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
