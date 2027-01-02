import React, { useEffect, useState } from 'react';
import { LIFECYCLE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDetail,
  BomSummary,
  BomUsage,
  Part,
  PdmItemResponse,
  PdmItemsResponse,
  PdmRevisionView,
  PdmScope,
} from '../../../api/types';
import { Button, ErrorBanner, Modal } from '../../../components/CarbonUI';
import { useScopedQuery } from '../../../hooks';
import {
  formatPdmRevisionLabel,
  toDisplayError,
  validateNote,
  validateQuantity,
  validateSortNo,
  validateUnit,
} from '../common/pdmHelpers';
import type { BomDraftLine } from './bomDraft';
import { BomRevisionOptions } from './BomRevisionOptions';

/** 자품목·고정 개정·하위 BOM 개정을 골라 초안 라인 하나를 만든다. 저장은 하지 않고 고른 값만 넘긴다. */
export const BomPartPickerModal: React.FC<{
  scoped: PdmScope;
  /** 행을 넣을 BOM의 용도. MBOM은 하위로 MBOM이나 발행된 EBOM을 고정할 수 있다. */
  usage: BomUsage;
  mode: 'add' | 'replace';
  initialLine?: BomDraftLine;
  defaultSortNo: number;
  onClose: () => void;
  onSubmit: (line: BomDraftLine) => void;
}> = ({ scoped, usage, mode, initialLine, defaultSortNo, onClose, onSubmit }) => {
  const [partId, setPartId] = useState(initialLine?.childPartId ?? '');
  const [revisionId, setRevisionId] = useState(initialLine?.childPartRevisionId ?? '');
  const [childBomId, setChildBomId] = useState(initialLine?.childBomId ?? '');
  const [childBomRevisionId, setChildBomRevisionId] = useState(initialLine?.childBomRevisionId ?? '');
  const [quantity, setQuantity] = useState(initialLine?.quantity ?? '1');
  const [unit, setUnit] = useState(initialLine?.unit ?? 'EA');
  const [note, setNote] = useState(initialLine?.note ?? '');
  const [sortNo, setSortNo] = useState(initialLine?.sortNo ?? String(defaultSortNo));
  const [formError, setFormError] = useState<string | null>(null);

  const partsQuery = useScopedQuery<PdmItemsResponse<Part>>({
    scopeId: scoped.id,
    targetId: 'bom-picker-parts',
    load: (ctx) => pdmApi.listParts(scoped.id, '', ctx),
  });

  const revisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-picker-revs:${partId || 'none'}`,
    enabled: !!partId,
    load: (ctx) => pdmApi.listPartRevisions(scoped.id, partId, ctx),
  });
  const bomsQuery = useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId: scoped.id,
    targetId: `bom-picker-boms:${usage}:${partId || 'none'}`,
    enabled: !!partId,
    load: (ctx) => pdmApi.listBoms(scoped.id, partId, ctx, usage === 'MBOM' ? 'ALL' : undefined),
  });
  const childBomRevisionsQuery = useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId: scoped.id,
    targetId: `bom-picker-child-bom-revs:${childBomId || 'none'}`,
    enabled: !!childBomId,
    load: (ctx) => pdmApi.listBomRevisions(scoped.id, childBomId, ctx),
  });
  const childBomDetailQuery = useScopedQuery<PdmItemResponse<BomDetail>>({
    scopeId: scoped.id,
    targetId: `bom-picker-child-bom-detail:${childBomId || 'none'}:${childBomRevisionId || 'none'}`,
    enabled: !!childBomId && !!childBomRevisionId,
    load: (ctx) => pdmApi.getBom(scoped.id, childBomId, childBomRevisionId || null, ctx),
  });

  const parts = partsQuery.data?.items ?? [];
  const selectedPart = parts.find((part) => part.id === partId) ?? null;
  const revisions = revisionsQuery.data?.items ?? [];
  const childBoms = bomsQuery.data?.items ?? [];
  const childBomUsage =
    childBoms.find((bom) => bom.id === childBomId)?.usage ??
    (childBomId && childBomId === initialLine?.childBomId ? (initialLine.childBomUsage ?? null) : null);
  /** MBOM의 하위 EBOM은 이미 발행된 개정만 고정할 수 있다. */
  const releasedOnly = usage === 'MBOM' && childBomUsage === 'EBOM';
  const childBomRevisions = (childBomRevisionsQuery.data?.items ?? []).filter(
    (rev) => !releasedOnly || rev.state === 'RELEASED',
  );
  const selectedRevision =
    revisions.find((rev) => rev.revisionId === revisionId) ??
    (selectedPart && selectedPart.revision.revisionId === revisionId ? selectedPart.revision : null);
  const selectedChildBomRevision =
    childBomRevisions.find((rev) => rev.revisionId === childBomRevisionId) ?? null;
  const selectedChildBomDetail = childBomDetailQuery.data?.item ?? null;
  const childBomPending =
    !!childBomId &&
    (childBomRevisionsQuery.status === 'loading' ||
      !selectedChildBomRevision ||
      childBomDetailQuery.status === 'loading' ||
      !selectedChildBomDetail ||
      selectedChildBomDetail.id !== childBomId ||
      selectedChildBomDetail.revision.revisionId !== childBomRevisionId ||
      selectedChildBomDetail.rootPartRevisionId !== revisionId);

  useEffect(() => {
    if (!partId) return;
    if (initialLine && partId === initialLine.childPartId && revisionId === initialLine.childPartRevisionId) {
      // 교체 모드의 초기 선택은 그대로 둔다.
      return;
    }
    if (!revisionId) {
      const part = partsQuery.data?.items.find((item) => item.id === partId);
      if (part) setRevisionId(part.revision.revisionId);
    }
  }, [partId, revisionId, partsQuery.data, initialLine]);

  useEffect(() => {
    if (!childBomId || !childBomRevisionId) return;
    const detail = childBomDetailQuery.data?.item;
    if (!detail) return;
    if (detail.id !== childBomId || detail.revision.revisionId !== childBomRevisionId) return;
    if (revisionId !== detail.rootPartRevisionId) setRevisionId(detail.rootPartRevisionId);
  }, [childBomId, childBomRevisionId, childBomDetailQuery.data, revisionId]);

  // 최신 개정이 발행 전인 EBOM은 이력을 받은 뒤 가장 최근 발행본을 고른다.
  const newestReleasedId = releasedOnly ? childBomRevisions[0]?.revisionId : undefined;
  useEffect(() => {
    if (childBomId && !childBomRevisionId && newestReleasedId) setChildBomRevisionId(newestReleasedId);
  }, [childBomId, childBomRevisionId, newestReleasedId]);

  const pickPart = (nextPartId: string) => {
    setPartId(nextPartId);
    setChildBomId('');
    setChildBomRevisionId('');
    const part = parts.find((item) => item.id === nextPartId);
    setRevisionId(part?.revision.revisionId ?? '');
    setFormError(null);
  };

  const pickRevision = (nextRevisionId: string) => {
    if (childBomId && nextRevisionId !== revisionId) {
      setChildBomId('');
      setChildBomRevisionId('');
    }
    setRevisionId(nextRevisionId);
  };

  const pickChildBom = (nextBomId: string) => {
    if (!nextBomId) {
      setChildBomId('');
      setChildBomRevisionId('');
      return;
    }
    const bom = childBoms.find((item) => item.id === nextBomId);
    if (!bom) return;
    setChildBomId(bom.id);
    const preferredPinned =
      initialLine?.childBomId === bom.id && initialLine.childBomRevisionId ? initialLine.childBomRevisionId : null;
    const latestAllowed = usage !== 'MBOM' || bom.usage === 'MBOM' || bom.revision.state === 'RELEASED';
    const nextRevisionId = preferredPinned ?? (latestAllowed ? bom.revision.revisionId : '');
    setChildBomRevisionId(nextRevisionId);
    if (nextRevisionId === bom.revision.revisionId) setRevisionId(bom.rootPartRevisionId);
    setFormError(null);
  };

  const pickChildBomRevision = (nextRevisionId: string) => {
    setChildBomRevisionId(nextRevisionId);
    setFormError(null);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!partId || !selectedPart) {
      setFormError('자품목을 선택하세요.');
      return;
    }
    if (!revisionId || !selectedRevision) {
      setFormError('고정할 자품목 개정을 선택하세요.');
      return;
    }
    if (childBomId) {
      if (!childBomRevisionId) {
        setFormError('고정할 하위 BOM 개정을 선택하세요.');
        return;
      }
      if (childBomPending || !selectedChildBomDetail) {
        setFormError('하위 BOM 개정 정보를 불러온 뒤 다시 시도하세요.');
        return;
      }
      if (selectedChildBomDetail.id !== childBomId || selectedChildBomDetail.revision.revisionId !== childBomRevisionId) {
        setFormError('선택한 하위 BOM 개정 정보가 일치하지 않습니다.');
        return;
      }
      if (selectedChildBomDetail.rootPartRevisionId !== selectedRevision.revisionId) {
        setFormError('하위 BOM 루트 개정과 자품목 개정이 일치하지 않습니다.');
        return;
      }
    }
    const errors = [
      validateQuantity(quantity),
      validateUnit(unit),
      validateNote(note),
      validateSortNo(sortNo),
    ].filter((message): message is string => !!message);
    if (errors.length > 0) {
      setFormError(errors[0]);
      return;
    }
    onSubmit({
      lineKey: initialLine?.lineKey ?? '',
      temp: initialLine?.temp ?? true,
      sortNo: sortNo.trim(),
      childPartId: selectedPart.id,
      childPartRevisionId: selectedRevision.revisionId,
      childBomId: childBomId || null,
      childBomRevisionId: childBomRevisionId || null,
      childBomUsage,
      quantity: quantity.trim(),
      unit: unit.trim(),
      note,
      childPartNumber: selectedPart.number,
      childPartName: selectedPart.name,
      childPartRevisionLabel: selectedRevision.revisionLabel,
      childPartIteration: selectedRevision.iteration,
    });
  };

  const failedReads = [partsQuery, revisionsQuery, bomsQuery, childBomRevisionsQuery, childBomDetailQuery].filter((query) => !!query.error);

  return (
    <Modal
      open
      title={mode === 'replace' ? '자품목 교체' : '하위 품목 추가'}
      subtitle={scoped.name}
      onClose={onClose}
      maxWidthClass="max-w-2xl"
      testId="pdm-bom-picker-modal"
    >
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner
          error={toDisplayError(failedReads[0]?.error)}
          onRetry={() => Promise.all(failedReads.map((query) => query.reload()))}
        />
        {formError && (
          <p role="alert" className="text-xs text-carbon-error" data-testid="pdm-bom-picker-error">
            {formError}
          </p>
        )}
        <div>
          <label htmlFor="pdm-bom-picker-part" className="block text-xs font-semibold text-carbon-ink mb-1">
            자품목
          </label>
          <select
            id="pdm-bom-picker-part"
            data-testid="pdm-bom-picker-part"
            value={partId}
            disabled={partsQuery.status === 'loading'}
            onChange={(e) => pickPart(e.target.value)}
            className="h-9 w-full bg-carbon-surface-1 border-b border-carbon-hairline-control px-2 text-sm"
          >
            <option value="">{partsQuery.status === 'loading' ? '품목 불러오는 중...' : !partsQuery.data ? '품목을 불러오지 못함' : parts.length === 0 ? '등록된 품목 없음' : '품목 선택'}</option>
            {parts.map((part) => (
              <option key={part.id} value={part.id}>
                {part.number} — {part.name} ({formatPdmRevisionLabel(part.revision.revisionLabel, part.revision.iteration)}{' '}
                {LIFECYCLE_LABELS[part.revision.state]})
              </option>
            ))}
          </select>
          {selectedPart && (
            <p className="text-[11px] text-carbon-ink-muted mt-1">
              단위 {selectedPart.unit} · 소유자 {selectedPart.ownerId.slice(0, 8)} · {selectedPart.name}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-revision" className="block text-xs font-semibold text-carbon-ink mb-1">
              고정 자품목 개정
            </label>
            <select
              id="pdm-bom-picker-revision"
              data-testid="pdm-bom-picker-revision"
              value={revisionId}
              disabled={!partId || revisionsQuery.status === 'loading' || (!!childBomId && childBomDetailQuery.status === 'loading')}
              onChange={(e) => pickRevision(e.target.value)}
              className="h-9 w-full bg-carbon-surface-1 border-b border-carbon-hairline-control px-2 text-sm"
            >
              <option value="">{revisionsQuery.status === 'loading' ? '개정 불러오는 중...' : revisionsQuery.status === 'error' ? '개정을 불러오지 못함' : '개정 선택'}</option>
              <BomRevisionOptions revisions={revisions} />
            </select>
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-child-bom" className="block text-xs font-semibold text-carbon-ink mb-1">
              하위 BOM (선택)
            </label>
            <select
              id="pdm-bom-picker-child-bom"
              data-testid="pdm-bom-picker-child-bom"
              value={childBomId}
              disabled={!partId || bomsQuery.status === 'loading'}
              onChange={(e) => pickChildBom(e.target.value)}
              className="h-9 w-full bg-carbon-surface-1 border-b border-carbon-hairline-control px-2 text-sm"
            >
              <option value="">
                {bomsQuery.status === 'loading'
                  ? '하위 BOM 불러오는 중...'
                  : bomsQuery.status === 'error'
                    ? '하위 BOM 목록을 불러오지 못함'
                    : '하위 BOM 없음'}
              </option>
              {childBoms.map((bom) => (
                <option key={bom.id} value={bom.id}>
                  {usage === 'MBOM' && `${bom.usage} · `}
                  {bom.rootPartNumber} {bom.rootPartName}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-child-bom-revision" className="block text-xs font-semibold text-carbon-ink mb-1">
              하위 BOM 개정 (선택)
            </label>
            <select
              id="pdm-bom-picker-child-bom-revision"
              data-testid="pdm-bom-picker-child-bom-revision"
              value={childBomRevisionId}
              disabled={!childBomId || childBomRevisionsQuery.status === 'loading'}
              onChange={(e) => pickChildBomRevision(e.target.value)}
              className="h-9 w-full bg-carbon-surface-1 border-b border-carbon-hairline-control px-2 text-sm"
            >
              <option value="">
                {!childBomId
                  ? '하위 BOM 없음'
                  : childBomRevisionsQuery.status === 'loading'
                    ? '하위 BOM 개정 불러오는 중...'
                    : childBomRevisionsQuery.status === 'error'
                      ? '하위 BOM 개정을 불러오지 못함'
                    : '하위 BOM 개정 선택'}
              </option>
              <BomRevisionOptions revisions={childBomRevisions} />
            </select>
          </div>
          <div className="flex items-end">
            {childBomId ? (
              <p
                className="text-[11px] text-carbon-ink-muted break-all"
                data-testid="pdm-bom-picker-child-bom-pin"
              >
                {childBomRevisionsQuery.status === 'loading'
                  ? '하위 BOM 개정을 불러오는 중입니다.'
                  : childBomRevisionsQuery.status === 'error'
                    ? '하위 BOM 개정을 불러오지 못했습니다.'
                  : selectedChildBomRevision
                    ? `고정 하위 BOM 개정 ${formatPdmRevisionLabel(
                        selectedChildBomRevision.revisionLabel,
                        selectedChildBomRevision.iteration,
                      )} (${LIFECYCLE_LABELS[selectedChildBomRevision.state]}) · ${selectedChildBomRevision.revisionId}`
                    : releasedOnly && childBomRevisions.length === 0
                      ? '발행된 개정이 없는 EBOM은 MBOM의 하위로 고정할 수 없습니다.'
                      : '선택한 하위 BOM 개정이 없습니다.'}
              </p>
            ) : (
              <p className="text-[11px] text-carbon-ink-muted">하위 BOM을 연결하지 않습니다.</p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="pdm-bom-picker-quantity" className="block text-xs font-semibold text-carbon-ink mb-1">
              수량
            </label>
            <input
              id="pdm-bom-picker-quantity"
              data-testid="pdm-bom-picker-quantity"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="carbon-input font-mono-num"
              inputMode="decimal"
              autoComplete="off"
            />
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-unit" className="block text-xs font-semibold text-carbon-ink mb-1">
              단위
            </label>
            <input
              id="pdm-bom-picker-unit"
              data-testid="pdm-bom-picker-unit"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              className="carbon-input"
              autoComplete="off"
            />
          </div>
          <div>
            <label htmlFor="pdm-bom-picker-sort" className="block text-xs font-semibold text-carbon-ink mb-1">
              순서
            </label>
            <input
              id="pdm-bom-picker-sort"
              data-testid="pdm-bom-picker-sort"
              value={sortNo}
              onChange={(e) => setSortNo(e.target.value)}
              className="carbon-input font-mono-num"
              inputMode="numeric"
              autoComplete="off"
            />
          </div>
        </div>
        <div>
          <label htmlFor="pdm-bom-picker-note" className="block text-xs font-semibold text-carbon-ink mb-1">
            비고 (선택, 1000자 이하)
          </label>
          <textarea
            id="pdm-bom-picker-note"
            data-testid="pdm-bom-picker-note"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="carbon-input"
          />
        </div>
        <p className="text-[11px] text-carbon-ink-muted">
          저장 전 새 행은 겹치지 않는 임시 lineKey를 쓰며 저장 요청에서 {usage === 'MBOM' ? 'clientLineId로' : 'lineKey: null로'} 보냅니다. 저장되면 서버가 발급한 키로 선택을 옮깁니다.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" size="md" onClick={onClose}>
            취소
          </Button>
          <Button
            variant="primary"
            size="md"
            type="submit"
            disabled={!partId || partsQuery.status === 'loading' || revisionsQuery.status === 'loading' || childBomPending}
            data-testid="pdm-bom-picker-submit"
          >
            {mode === 'replace' ? '교체 적용' : '라인 추가'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
