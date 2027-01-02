import type {
  BomDetail,
  BomLineInput,
  BomLineView,
  BomPut,
  BomTree,
  BomTreeNode,
  BomUsage,
  MbomLineMapping,
  MbomPut,
  MbomQuantityState,
  Part,
  Violation,
} from '../../../api/types';
import { ApiError } from '../../../api/client';
import {
  BOM_ROOT_KEY,
  bomPathKey,
  type BomPathKey,
  type BomPermission,
  type BomViewRow,
} from '../contract/bomView';
import {
  formatPdmRevisionLabel,
  validateNote,
  validateQuantity,
  validateSortNo,
  validateUnit,
} from '../common/pdmHelpers';

export type BomEditableFieldKey = 'quantity' | 'unit' | 'note' | 'sortNo' | 'row';
export type BomFieldErrors = Partial<Record<BomEditableFieldKey, string>>;
export type BomFieldErrorMap = Readonly<Record<string, BomFieldErrors>>;

export interface BomDraftLine {
  lineKey: string;
  temp: boolean;
  sortNo: string;
  childPartId: string;
  childPartRevisionId: string;
  childBomId: string | null;
  childBomRevisionId: string | null;
  childBomUsage?: BomUsage | null;
  quantity: string;
  unit: string;
  note: string;
  childPartNumber: string;
  childPartName: string;
  childPartRevisionLabel: string;
  childPartIteration: number;
}

export interface BomDraftValue {
  rootPartRevisionId: string;
  lines: BomDraftLine[];
  /** 원본 대응. MBOM에만 있고 언제나 normalizeMappings의 순서다. */
  mappings?: MbomLineMapping[];
  /** 대응을 읽은 MBOM 개정과 고정 원본. lineKey는 다른 개정이나 원본에서 다른 부품을 가리킬 수 있다. */
  origin?: MbomDraftOrigin;
}

export interface MbomDraftOrigin {
  mbomRevisionId: string;
  ebomBomId: string | null;
  ebomRevisionId: string | null;
}

export type BomSaveInput = { usage: 'EBOM'; body: BomPut } | { usage: 'MBOM'; body: MbomPut };

export interface BomLoadData {
  detail: BomDetail;
  detailScopeVersion: number;
  /** 깊이 제한을 넘어 서버가 거절하면 null이고 이유는 treeLimit에 있다. */
  tree: BomTree | null;
  treeLimit: BomTreeLimit | null;
  rootPart: Part;
}

/** 상세와 트리를 한 번의 조회에서 맞춰 보는 최대 횟수. 넘으면 사용자가 다시 조회한다. */
export const MAX_BOM_SNAPSHOT_READS = 2;

/** 상세와 트리가 같은 버전의 같은 개정이 아니다. 합쳐서 행이나 누계를 만들면 안 된다. */
export class BomSnapshotMismatchError extends Error {
  constructor() {
    super('BOM detail and tree describe different snapshots.');
    this.name = 'BomSnapshotMismatchError';
  }
}

/**
 * 상세와 트리를 합쳐도 되는지. 두 요청은 같은 범위 경로로 보내므로 범위 버전, BOM, 개정, 루트를 비교한다.
 * 같은 lineKey에 다른 부품이 들어온 경우도 다른 시점으로 본다.
 */
export function matchesBomTree(
  detail: { scopeVersion: number; item: BomDetail },
  tree: { scopeVersion: number; item: BomTree },
): boolean {
  const { item } = detail;
  if (
    detail.scopeVersion !== tree.scopeVersion ||
    item.id !== tree.item.bomId ||
    item.revision.revisionId !== tree.item.bomRevisionId ||
    item.rootPartId !== tree.item.rootPartId ||
    item.rootPartRevisionId !== tree.item.rootPartRevisionId
  ) return false;
  const direct = tree.item.nodes.filter((node) => node.depth === 1);
  const byKey = new Map(direct.map((node) => [node.line.lineKey, node.line]));
  return direct.length === item.lines.length && byKey.size === direct.length && item.lines.every((line) => {
    const other = byKey.get(line.lineKey);
    return !!other &&
      line.childPartId === other.childPartId &&
      line.childPartRevisionId === other.childPartRevisionId &&
      line.childBomId === other.childBomId &&
      line.childBomRevisionId === other.childBomRevisionId &&
      line.quantity === other.quantity &&
      line.unit === other.unit;
  });
}

/** 전체 구조를 볼 수 없는 이유. maxDepth는 서버가 알려 준 제한 레벨이다. */
export interface BomTreeLimit {
  error: ApiError;
  maxDepth: string;
}

/**
 * 트리 조회가 깊이 때문에 거절됐는지. 노드 수 초과도 같은 코드와 필드(OUT_OF_RANGE, tree)로 오므로 문구의 레벨 제한으로 구분한다.
 * 문구는 BomService의 트리 깊이 검사와 같아야 한다. 다르면 다른 오류처럼 처리된다.
 */
export function asBomTreeLimit(err: unknown): BomTreeLimit | null {
  if (!(err instanceof ApiError) || err.status !== 400) return null;
  const violation = err.violations.find((item) => item.code === 'OUT_OF_RANGE' && item.field === 'tree');
  const maxDepth = /^BOM 레벨은 ([0-9]+)을 넘을 수 없습니다\.$/.exec(violation?.message ?? '')?.[1];
  return maxDepth ? { error: err, maxDepth } : null;
}

/** 순서만 다른 대응을 변경으로 보지 않도록 행 키 순으로 놓는다. */
export function normalizeMappings(mappings: readonly MbomLineMapping[]): MbomLineMapping[] {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return mappings
    .map(({ lineKey, sourceLineKey }) => ({ lineKey, sourceLineKey }))
    .sort((a, b) => order(a.lineKey, b.lineKey) || order(a.sourceLineKey, b.sourceLineKey));
}

/** 초안이 다른 MBOM 개정이나 다른 고정 원본에서 시작됐는지. 그런 초안의 대응은 다시 쓰면 안 된다. */
export function isOtherOrigin(value: BomDraftValue | null, detail: BomDetail): boolean {
  const origin = value?.origin;
  return detail.usage === 'MBOM' && !!origin && (
    origin.mbomRevisionId !== detail.revision.revisionId ||
    origin.ebomBomId !== (detail.source?.ebomBomId ?? null) ||
    origin.ebomRevisionId !== (detail.source?.ebomRevisionId ?? null)
  );
}

export function toDraftValue(detail: BomDetail): BomDraftValue {
  return {
    ...(detail.usage === 'MBOM' ? {
      origin: {
        mbomRevisionId: detail.revision.revisionId,
        ebomBomId: detail.source?.ebomBomId ?? null,
        ebomRevisionId: detail.source?.ebomRevisionId ?? null,
      },
    } : {}),
    ...(detail.usage === 'MBOM' && detail.lineMappings ? { mappings: normalizeMappings(detail.lineMappings) } : {}),
    rootPartRevisionId: detail.rootPartRevisionId,
    lines: detail.lines.map((line) => ({
      lineKey: line.lineKey,
      temp: false,
      sortNo: String(line.sortNo),
      childPartId: line.childPartId,
      childPartRevisionId: line.childPartRevisionId,
      childBomId: line.childBomId,
      childBomRevisionId: line.childBomRevisionId,
      childBomUsage: line.childBomUsage ?? null,
      quantity: line.quantity,
      unit: line.unit,
      note: line.note ?? '',
      childPartNumber: line.childPartNumber,
      childPartName: line.childPartName,
      childPartRevisionLabel: line.childPartRevisionLabel,
      childPartIteration: line.childPartIteration,
    })),
  };
}

export function validateLine(line: BomDraftLine): BomFieldErrors {
  const errors: BomFieldErrors = {};
  const quantity = validateQuantity(line.quantity);
  if (quantity) errors.quantity = quantity;
  const unit = validateUnit(line.unit);
  if (unit) errors.unit = unit;
  const note = validateNote(line.note);
  if (note) errors.note = note;
  const sortNo = validateSortNo(line.sortNo);
  if (sortNo) errors.sortNo = sortNo;
  if (!line.childPartId || !line.childPartRevisionId) errors.row = '자품목과 고정 개정을 선택하세요.';
  return errors;
}

export function validateDraft(value: BomDraftValue | null): BomFieldErrorMap {
  const map: Record<string, BomFieldErrors> = {};
  if (!value) return map;
  for (const line of value.lines) {
    const errors = validateLine(line);
    if (Object.keys(errors).length > 0) map[line.lineKey] = errors;
  }
  return map;
}

export function hasFieldErrors(map: BomFieldErrorMap): boolean {
  return Object.values(map).some((entry) => Object.keys(entry).length > 0);
}

export function toBomPut(value: BomDraftValue): BomPut {
  const lines: BomLineInput[] = value.lines.map((line) => ({
    lineKey: line.temp ? null : line.lineKey,
    sortNo: Number(line.sortNo),
    childPartId: line.childPartId,
    childPartRevisionId: line.childPartRevisionId,
    childBomRevisionId: line.childBomRevisionId,
    quantity: line.quantity.trim(),
    unit: line.unit.trim(),
    note: line.note.trim() === '' ? null : line.note,
  }));
  return { rootPartRevisionId: value.rootPartRevisionId, lines };
}

/** 새 행은 초안의 임시 키를 clientLineId로 보내고, 대응도 같은 키로 가리킨다. */
export function toMbomPut(value: BomDraftValue): MbomPut {
  if (!value.mappings) throw new Error('MBOM mappings are unavailable');
  const put = toBomPut(value);
  const temp = new Set(value.lines.filter((line) => line.temp).map((line) => line.lineKey));
  return {
    rootPartRevisionId: put.rootPartRevisionId,
    lines: put.lines.map((line, index) => (line.lineKey ? line : { ...line, clientLineId: value.lines[index].lineKey })),
    mappings: value.mappings.map(({ lineKey, sourceLineKey }) =>
      temp.has(lineKey) ? { clientLineId: lineKey, sourceLineKey } : { targetLineKey: lineKey, sourceLineKey },
    ),
  };
}

/** 행을 지우면 그 행의 대응도 지운다. */
export function removeDraftLine(value: BomDraftValue, lineKey: string): BomDraftValue {
  return {
    ...value,
    lines: value.lines.filter((line) => line.lineKey !== lineKey),
    ...(value.mappings ? { mappings: value.mappings.filter((mapping) => mapping.lineKey !== lineKey) } : {}),
  };
}

export function setMapping(value: BomDraftValue, lineKey: string, sourceLineKey: string, linked: boolean): BomDraftValue {
  const others = (value.mappings ?? []).filter(
    (mapping) => mapping.lineKey !== lineKey || mapping.sourceLineKey !== sourceLineKey,
  );
  return { ...value, mappings: linked ? normalizeMappings([...others, { lineKey, sourceLineKey }]) : others };
}

/** 자품목, 수량, 대응이 같은 새 행을 바로 아래에 넣는다. 수량은 사용자가 나눠 적고, 순서는 다음 빈 순번을 준다. */
export function splitDraftLine(value: BomDraftValue, lineKey: string, newKey: string): BomDraftValue {
  const index = value.lines.findIndex((line) => line.lineKey === lineKey);
  if (index < 0) return value;
  const original = value.lines[index];
  let nextSortNo = original.sortNo;
  if (/^[0-9]{1,9}$/.test(original.sortNo.trim())) {
    const used = new Set(
      value.lines
        .map((line) => (/^[0-9]{1,9}$/.test(line.sortNo.trim()) ? Number(line.sortNo.trim()) : null))
        .filter((n): n is number => n !== null),
    );
    let candidate = Number(original.sortNo.trim()) + 1;
    while (used.has(candidate) && candidate < 999_999_999) candidate += 1;
    if (candidate <= 999_999_999) nextSortNo = String(candidate);
  }
  const copy: BomDraftLine = { ...original, lineKey: newKey, sortNo: nextSortNo, temp: true };
  const links = (value.mappings ?? []).filter((mapping) => mapping.lineKey === lineKey);
  return {
    ...value,
    lines: [...value.lines.slice(0, index + 1), copy, ...value.lines.slice(index + 1)],
    mappings: normalizeMappings([
      ...(value.mappings ?? []),
      ...links.map(({ sourceLineKey }) => ({ lineKey: newKey, sourceLineKey })),
    ]),
  };
}

/** 10진 문자열의 합. 형식이 틀린 값이 하나라도 있으면 null이다. */
export function sumDecimals(values: readonly string[]): string | null {
  let total = 0n;
  for (const value of values) {
    const match = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(value.trim());
    if (!match) return null;
    total += BigInt(match[1] + (match[2] ?? '').padEnd(6, '0'));
  }
  const digits = total.toString().padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return fraction ? `${digits.slice(0, -6)}.${fraction}` : digits.slice(0, -6);
}

export interface DraftComparison {
  state: MbomQuantityState;
  sourceTotal: string | null;
  mbomTotal: string | null;
}

/**
 * 저장 전 초안의 수량 비교. MBOM 행 키마다 그 행이 속한 묶음의 결과를 주며 대응이 없는 행은 없다.
 *
 * 규칙은 서버의 quantityComparisons와 같다. 대응으로 이어진 행을 한 묶음으로 보고, 묶음 전체의 품목 개정과 단위가
 * 하나일 때만 양쪽을 한 번씩 더해 비교한다. 아직 틀린 수량이 있으면 비교하지 않는다.
 */
export function compareDraftQuantities(
  lines: readonly BomDraftLine[],
  mappings: readonly MbomLineMapping[],
  sourceLines: readonly BomLineView[],
): Map<string, DraftComparison> {
  const lineByKey = new Map(lines.map((line) => [line.lineKey, line]));
  const sourceByKey = new Map(sourceLines.map((line) => [line.lineKey, line]));
  const toSource = groupKeys(mappings, 'lineKey', 'sourceLineKey');
  const toLine = groupKeys(mappings, 'sourceLineKey', 'lineKey');
  const result = new Map<string, DraftComparison>();
  for (const start of toSource.keys()) {
    if (result.has(start)) continue;
    const keys = new Set([start]);
    const sourceKeys = new Set<string>();
    // Set은 도는 동안 더한 값도 이어서 돈다.
    for (const key of keys) {
      for (const sourceKey of toSource.get(key) ?? []) {
        if (sourceKeys.has(sourceKey)) continue;
        sourceKeys.add(sourceKey);
        for (const next of toLine.get(sourceKey) ?? []) keys.add(next);
      }
    }
    const own = [...keys].flatMap((key) => lineByKey.get(key) ?? []);
    const source = [...sourceKeys].flatMap((key) => sourceByKey.get(key) ?? []);
    const kinds = new Set([...own, ...source].map((line) => JSON.stringify([line.childPartRevisionId, line.unit.trim()])));
    const mbomTotal = kinds.size === 1 ? sumDecimals(own.map((line) => line.quantity)) : null;
    const sourceTotal = mbomTotal === null ? null : sumDecimals(source.map((line) => line.quantity));
    const comparison: DraftComparison = {
      state: mbomTotal === null || sourceTotal === null ? 'NOT_COMPARABLE' : mbomTotal === sourceTotal ? 'EQUAL' : 'DIFFERENT',
      sourceTotal,
      mbomTotal,
    };
    for (const key of keys) result.set(key, comparison);
  }
  return result;
}

/** 대응을 한쪽 키로 묶는다. */
export function groupKeys(
  mappings: readonly MbomLineMapping[],
  by: keyof MbomLineMapping,
  pick: keyof MbomLineMapping,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const mapping of mappings) {
    const group = groups.get(mapping[by]);
    if (group) group.push(mapping[pick]);
    else groups.set(mapping[by], [mapping[pick]]);
  }
  return groups;
}

/**
 * 정밀한 10진 곱셈. 각 수는 수량 입력 형식만 받고, 중간 곱과 결과의 자릿수는 제한하거나 반올림하지 않는다.
 * 하나라도 형식에 맞지 않으면 null이다.
 */
export function multiplyDecimals(factors: readonly string[]): string | null {
  let product = 1n;
  let scale = 0;
  for (const factor of factors) {
    const match = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(factor.trim());
    if (!match) return null;
    const fraction = match[2] ?? '';
    product *= BigInt(match[1] + fraction);
    scale += fraction.length;
  }
  if (product === 0n) return '0';
  if (scale === 0) return product.toString();
  const digits = product.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  const integer = digits.slice(0, -scale);
  return fraction ? `${integer}.${fraction}` : integer;
}

export const multiplyDecimal = (a: string, b: string): string | null => multiplyDecimals([a, b]);

function componentChanged(line: BomDraftLine, base: BomLineView): boolean {
  return (
    line.childPartId !== base.childPartId ||
    line.childPartRevisionId !== base.childPartRevisionId ||
    (line.childBomRevisionId ?? null) !== (base.childBomRevisionId ?? null)
  );
}

function lineChanged(line: BomDraftLine, base: BomLineView | undefined): boolean {
  if (line.temp || !base) return true;
  return (
    line.quantity !== base.quantity ||
    line.unit !== base.unit ||
    line.note !== (base.note ?? '') ||
    line.sortNo !== String(base.sortNo) ||
    componentChanged(line, base)
  );
}

export function buildBomRows(
  value: BomDraftValue | null,
  detail: BomDetail,
  tree: BomTree | null,
  permission: BomPermission,
): BomViewRow[] {
  const draft = permission.mode === 'edit' && value ? value : toDraftValue(detail);
  const baseLines = new Map(detail.lines.map((line) => [line.lineKey, line]));

  const nodes = tree?.nodes ?? [];
  const nodesByRoot = new Map<string, BomTreeNode[]>();
  const parentPaths = new Set<string>();
  for (const node of nodes) {
    if (node.path.length >= 2) {
      const rootKey = node.path[0];
      const list = nodesByRoot.get(rootKey) ?? [];
      list.push(node);
      nodesByRoot.set(rootKey, list);
    }
    if (node.path.length >= 2) parentPaths.add(node.path.slice(0, -1).join('\u0000'));
  }

  const draftQuantity = new Map<string, string>();
  for (const line of draft.lines) draftQuantity.set(line.lineKey, line.quantity);
  const nodeQuantityByPath = new Map<string, string>();
  for (const node of nodes) nodeQuantityByPath.set(node.path.join('\u0000'), node.line.quantity);

  const rows: BomViewRow[] = [];
  const editableDirect = permission.mode === 'edit';

  for (const line of draft.lines) {
    const base = baseLines.get(line.lineKey);
    const directChanged = lineChanged(line, base);
    const replaced = !!base && componentChanged(line, base);
    const children = !line.temp && !replaced ? nodesByRoot.get(line.lineKey) ?? [] : [];
    const directPath = bomPathKey([line.lineKey]);
    rows.push({
      pathKey: directPath,
      parentKey: BOM_ROOT_KEY,
      depth: 1,
      lineKey: line.lineKey,
      partId: line.childPartId,
      partRevisionId: line.childPartRevisionId,
      number: line.childPartNumber,
      name: line.childPartName,
      partRevision: formatPdmRevisionLabel(line.childPartRevisionLabel, line.childPartIteration),
      hasChildren: children.length > 0 || !!line.childBomRevisionId,
      quantity: line.quantity,
      totalQuantity: line.quantity,
      unit: line.unit,
      note: line.note === '' ? null : line.note,
      sortNo: Number.isFinite(Number(line.sortNo)) ? Number(line.sortNo) : 0,
      editable: editableDirect,
      change: line.temp ? 'added' : directChanged ? 'modified' : null,
    });

    for (const node of children) {
      const pathKey = bomPathKey(node.path);
      const parentKey = bomPathKey(node.path.slice(0, -1));
      const hasChildren =
        parentPaths.has(node.path.join('\u0000')) || node.line.childBomRevisionId !== null;
      let total = node.totalQuantity;
      if (!replaced) {
        const quantities = node.path.map((_, i) =>
          i === 0 ? draftQuantity.get(node.path[0]) : nodeQuantityByPath.get(node.path.slice(0, i + 1).join('\u0000')));
        const product = quantities.every((q) => q !== undefined) ? multiplyDecimals(quantities) : null;
        if (product !== null) total = product;
      }
      rows.push({
        pathKey,
        parentKey,
        depth: node.depth,
        lineKey: node.line.lineKey,
        partId: node.line.childPartId,
        partRevisionId: node.line.childPartRevisionId,
        number: node.line.childPartNumber,
        name: node.line.childPartName,
        partRevision: formatPdmRevisionLabel(node.line.childPartRevisionLabel, node.line.childPartIteration),
        hasChildren,
        quantity: node.line.quantity,
        totalQuantity: total,
        unit: node.line.unit,
        note: node.line.note,
        sortNo: node.line.sortNo,
        editable: false,
        change: null,
      });
    }
  }
  return rows;
}

/** 서버의 수량 정규화(앞뒤 0 제거)와 같은 형태로 비교한다. */
function canonicalQuantity(value: string): string {
  return multiplyDecimal(value, '1') ?? value.trim();
}

/**
 * 저장 요청의 임시 lineKey와 응답의 새 lineKey를 대응시킨다.
 * 서버는 수량을 정규화하고 sortNo 순으로 정렬하므로, 모든 행의 정확한 대응을 먼저 정한 뒤 남은 행만 자품목·고정 개정으로 맞춘다.
 */
export function mapTempLineKeys(
  submitted: BomDraftLine[],
  resultLines: BomLineView[],
): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set(submitted.filter((line) => !line.temp).map((line) => line.lineKey));
  const sameComponent = (line: BomDraftLine, candidate: BomLineView) => !componentChanged(line, candidate);
  const sameContent = (line: BomDraftLine, candidate: BomLineView) =>
    sameComponent(line, candidate) &&
    candidate.sortNo === Number(line.sortNo) &&
    canonicalQuantity(candidate.quantity) === canonicalQuantity(line.quantity) &&
    candidate.unit.trim() === line.unit.trim() &&
    (candidate.note ?? '').trim() === line.note.trim();
  for (const matches of [sameContent, sameComponent]) {
    for (const line of submitted) {
      if (!line.temp || map.has(line.lineKey)) continue;
      const found = resultLines.find((candidate) => !used.has(candidate.lineKey) && matches(line, candidate));
      if (!found) continue;
      map.set(line.lineKey, found.lineKey);
      used.add(found.lineKey);
    }
  }
  return map;
}

export function remapSelectedKey(
  selectedKey: BomPathKey | null,
  map: Map<string, string>,
): BomPathKey | null {
  if (!selectedKey || map.size === 0 || selectedKey === BOM_ROOT_KEY) return selectedKey;
  const raw = selectedKey.slice(1);
  if (!raw) return selectedKey;
  const segments = raw.split('/').map((part) => decodeURIComponent(part));
  const mapped = map.get(segments[0]);
  if (!mapped) return selectedKey;
  return bomPathKey([mapped, ...segments.slice(1)]);
}

export function mapViolationsToFieldErrors(
  violations: readonly Violation[] | undefined,
  lines: BomDraftLine[],
): Record<string, BomFieldErrors> {
  const result: Record<string, BomFieldErrors> = {};
  if (!violations || violations.length === 0) return result;
  const add = (lineKey: string, field: BomEditableFieldKey, message: string) => {
    const entry = result[lineKey] ?? {};
    entry[field] = entry[field] ? `${entry[field]} ${message}` : message;
    result[lineKey] = entry;
  };

  for (const violation of violations) {
    let targetLine: BomDraftLine | undefined;
    let field: BomEditableFieldKey = 'row';
    const fieldName = (name: string | undefined): BomEditableFieldKey =>
      name === 'quantity' || name === 'unit' || name === 'note' || name === 'sortNo' ? name : 'row';

    if (violation.entityId) {
      targetLine = lines.find((line) => line.lineKey === violation.entityId);
    }
    const indexed = violation.field?.match(/^lines(?:\[(\d+)\]|\.(\d+))(?:\.([A-Za-z]+))?/);
    if (!targetLine && indexed) {
      const line = lines[Number(indexed[1] ?? indexed[2])];
      if (line) {
        targetLine = line;
        field = fieldName(indexed[3]);
      }
    }
    if (!targetLine && violation.field) {
      const direct = violation.field.match(/^([^.]+)\.([A-Za-z]+)$/);
      if (direct) {
        const line = lines.find((item) => item.lineKey === direct[1]);
        if (line) {
          targetLine = line;
          field = fieldName(direct[2]);
        }
      } else {
        const line = lines.find((item) => item.lineKey === violation.field);
        if (line) targetLine = line;
      }
    }
    if (!targetLine && violation.entityId) {
      const code = violation.code;
      const matched = lines.find((line) => line.childPartId === violation.entityId);
      if (matched && (code === 'COMPONENT_CYCLE' || code === 'COMPONENT_MISMATCH' || code === 'COMPONENT_NOT_RELEASED')) {
        targetLine = matched;
      }
    }
    if (targetLine) add(targetLine.lineKey, field, violation.message);
  }
  return result;
}

/** 저장 응답으로 발급된 서버 lineKey를 현재 초안에도 반영한다. 그 사이 편집·추가된 다른 행은 보존한다. */
export function remapDraftLineKeys(lines: BomDraftLine[], map: Map<string, string>): BomDraftLine[] {
  if (map.size === 0) return lines;
  let changed = false;
  const next = lines.map((line) => {
    if (!line.temp) return line;
    const mapped = map.get(line.lineKey);
    if (!mapped) return line;
    changed = true;
    return { ...line, lineKey: mapped, temp: false };
  });
  return changed ? next : lines;
}

/** 저장 중 편집한 초안의 임시 키를 행과 대응에서 함께 서버 키로 바꾼다. */
export function remapDraftKeys(value: BomDraftValue, map: Map<string, string>): BomDraftValue {
  const lines = remapDraftLineKeys(value.lines, map);
  if (!value.mappings) return { ...value, lines };
  const mappings = value.mappings.map((mapping) => ({ ...mapping, lineKey: map.get(mapping.lineKey) ?? mapping.lineKey }));
  return { ...value, lines, mappings: normalizeMappings(mappings) };
}

/** 대응에 대한 서버 오류(`mappings[n]…`)를 보낸 순서로 찾아 그 MBOM 행의 오류로 바꾼다. */
export function locateMappingViolations(violations: readonly Violation[] | undefined, value: BomDraftValue): Violation[] {
  return (violations ?? []).map((violation) => {
    const index = /^mappings\[(\d+)\]/.exec(violation.field ?? '')?.[1];
    const lineKey = index === undefined ? undefined : value.mappings?.[Number(index)]?.lineKey;
    return lineKey ? { ...violation, entityId: lineKey } : violation;
  });
}
