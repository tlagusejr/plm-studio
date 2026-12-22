import {
  BOM_ROOT_KEY,
  type BomDraftState,
  type BomEditableField,
  type BomPathKey,
  type BomViewRow,
} from '../contract/bomView';
import { FIELD_LABELS } from './bomLabels';

export interface SiblingPosition {
  posInSet: number;
  setSize: number;
}

export interface BomTreeIndex {
  byPathKey: Map<BomPathKey, BomViewRow>;
  childrenByParent: Map<BomPathKey, BomViewRow[]>;
  siblingPositions: Map<BomPathKey, SiblingPosition>;
}

export interface FieldErrorSummaryEntry {
  id: string;
  lineKey: string;
  pathKey: BomPathKey | null;
  rowLabel: string;
  field: BomEditableField | 'row';
  fieldLabel: string;
  message: string;
}

const ORDERED_ERROR_FIELDS: readonly (BomEditableField | 'row')[] = [
  'row',
  'quantity',
  'unit',
  'sortNo',
  'note',
];

export function buildBomTreeIndex(rows: readonly BomViewRow[]): BomTreeIndex {
  const byPathKey = new Map<BomPathKey, BomViewRow>();
  const childrenByParent = new Map<BomPathKey, BomViewRow[]>();

  for (const row of rows) {
    byPathKey.set(row.pathKey, row);
    const siblings = childrenByParent.get(row.parentKey);
    if (siblings) {
      siblings.push(row);
    } else {
      childrenByParent.set(row.parentKey, [row]);
    }
  }

  const siblingPositions = new Map<BomPathKey, SiblingPosition>();
  for (const siblings of childrenByParent.values()) {
    const setSize = siblings.length;
    siblings.forEach((row, idx) => {
      siblingPositions.set(row.pathKey, { posInSet: idx + 1, setSize });
    });
  }

  return { byPathKey, childrenByParent, siblingPositions };
}

export function isRowExpandable(index: BomTreeIndex, row: BomViewRow): boolean {
  return row.hasChildren || (index.childrenByParent.get(row.pathKey)?.length ?? 0) > 0;
}

export function getAncestorKeys(index: BomTreeIndex, pathKey: BomPathKey): BomPathKey[] {
  const ancestors: BomPathKey[] = [];
  const visited = new Set<BomPathKey>([pathKey]);
  let current = index.byPathKey.get(pathKey);

  while (current && current.parentKey !== BOM_ROOT_KEY) {
    const parentKey = current.parentKey;
    if (visited.has(parentKey)) break;
    visited.add(parentKey);
    ancestors.push(parentKey);
    current = index.byPathKey.get(parentKey);
  }

  return ancestors;
}

export function getPathChain(index: BomTreeIndex, pathKey: BomPathKey): BomViewRow[] {
  const chain: BomViewRow[] = [];
  const visited = new Set<BomPathKey>();
  let current = index.byPathKey.get(pathKey);

  while (current) {
    if (visited.has(current.pathKey)) break;
    visited.add(current.pathKey);
    chain.push(current);
    if (current.parentKey === BOM_ROOT_KEY) break;
    current = index.byPathKey.get(current.parentKey);
  }

  return chain.reverse();
}

export function getVisibleRows(
  rows: readonly BomViewRow[],
  index: BomTreeIndex,
  collapsedKeys: ReadonlySet<BomPathKey>,
): BomViewRow[] {
  if (collapsedKeys.size === 0) {
    return [...rows];
  }

  const visible: BomViewRow[] = [];
  for (const row of rows) {
    const ancestors = getAncestorKeys(index, row.pathKey);
    const hidden = ancestors.some((key) => collapsedKeys.has(key));
    if (!hidden) {
      visible.push(row);
    }
  }
  return visible;
}

export function getRowFieldErrors(
  fieldErrors: BomDraftState['fieldErrors'] | undefined,
  lineKey: string,
): Partial<Record<BomEditableField | 'row', string>> | undefined {
  return fieldErrors?.[lineKey];
}

export function hasAnyRowFieldError(
  fieldErrors: BomDraftState['fieldErrors'] | undefined,
  lineKey: string,
): boolean {
  const errors = getRowFieldErrors(fieldErrors, lineKey);
  if (!errors) return false;
  return ORDERED_ERROR_FIELDS.some((field) => Boolean(errors[field]));
}

export function collectFieldErrorSummary(
  rows: readonly BomViewRow[],
  fieldErrors: BomDraftState['fieldErrors'] | undefined,
): FieldErrorSummaryEntry[] {
  if (!fieldErrors) return [];

  const rowByLineKey = new Map<string, BomViewRow>();
  for (const row of rows) {
    const existing = rowByLineKey.get(row.lineKey);
    if (!existing || (!existing.editable && row.editable)) {
      rowByLineKey.set(row.lineKey, row);
    }
  }

  const entries: FieldErrorSummaryEntry[] = [];
  for (const [lineKey, errorMap] of Object.entries(fieldErrors)) {
    if (!errorMap) continue;
    const matched = rowByLineKey.get(lineKey) ?? null;
    const rowLabel = matched ? `${matched.number} ${matched.name}` : lineKey;

    for (const field of ORDERED_ERROR_FIELDS) {
      const message = errorMap[field];
      if (!message) continue;
      entries.push({
        id: `${lineKey}:${field}`,
        lineKey,
        pathKey: matched ? matched.pathKey : null,
        rowLabel,
        field,
        fieldLabel: FIELD_LABELS[field],
        message,
      });
    }
  }

  return entries;
}
