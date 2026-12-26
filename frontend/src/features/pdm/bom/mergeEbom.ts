import { multiplyDecimal, type BomDraftLine, type BomDraftValue } from './bomDraft';

const fields = ['quantity', 'unit', 'note', 'sortNo'] as const;
type Field = typeof fields[number];
interface Overlap {
  line: BomDraftLine;
  field: Field;
  latest: string;
  mine: string;
}

function sameTarget(a: BomDraftLine, b: BomDraftLine) {
  return a.childPartId === b.childPartId && a.childPartRevisionId === b.childPartRevisionId &&
    a.childBomId === b.childBomId && a.childBomRevisionId === b.childBomRevisionId;
}

function normalized(line: BomDraftLine, field: Field) {
  const text = line[field].trim();
  if (field === 'quantity') return multiplyDecimal(text, '1') ?? text;
  if (field === 'sortNo' && /^\d+$/.test(text)) return String(Number(text));
  return text;
}

function index(value: BomDraftValue) {
  return new Map(value.lines.map(line => [line.lineKey, line]));
}

function structuralChange(base: Map<string, BomDraftLine>, next: BomDraftValue) {
  return base.size !== next.lines.length || next.lines.some(line => {
    const original = base.get(line.lineKey);
    return !original || !sameTarget(original, line) || normalized(original, 'sortNo') !== normalized(line, 'sortNo');
  });
}

/** null이면 초안 전체를 다시 보내지 않는다. 최신 행 순서와 고정 연결을 기준으로 편집한 필드만 옮긴다. */
export function mergeEbom(base: BomDraftValue | null, draft: BomDraftValue, latest: BomDraftValue, uncertainSubmission?: BomDraftValue) {
  if (!base || base.rootPartRevisionId !== draft.rootPartRevisionId) return null;
  const original = index(base);
  const submitted = uncertainSubmission && index(uncertainSubmission);
  const local = index(draft);
  const remote = index(latest);
  if (original.size !== base.lines.length || local.size !== draft.lines.length || remote.size !== latest.lines.length ||
      base.lines.some(line => !line.lineKey || line.temp) || latest.lines.some(line => !line.lineKey || line.temp) ||
      draft.lines.some(line => !line.lineKey || (line.temp ? original.has(line.lineKey) : !original.has(line.lineKey)))) {
    return null;
  }
  // 응답을 잃은 구조 변경은 새 행의 서버 키나 삭제·교체의 반영 여부를 확정할 수 없다.
  if (uncertainSubmission && [uncertainSubmission, draft].some(candidate =>
    candidate.lines.length !== original.size || candidate.lines.some(line => {
      const prior = original.get(line.lineKey);
      return !prior || line.temp || !sameTarget(prior, line);
    }))) return null;
  if (structuralChange(original, draft) && structuralChange(original, latest)) return null;

  const overlaps: Overlap[] = [];
  for (const [key, before] of original) {
    const edited = local.get(key);
    const server = remote.get(key);
    if (!edited || !sameTarget(before, edited)) {
      // 내가 삭제·교체할 행은 서버에서 그대로여야 한다.
      if (!server || !sameTarget(before, server) || fields.some(f => normalized(before, f) !== normalized(server, f))) return null;
      if (edited) remote.set(key, edited);
      else remote.delete(key);
      continue;
    }
    // 제출 뒤 원래 값으로 돌아온 필드도 사용자가 선택한 변경이다.
    const sent = submitted?.get(key);
    const changes = fields.filter(f => normalized(before, f) !== normalized(edited, f) ||
      (sent && normalized(sent, f) !== normalized(edited, f)));
    if (!changes.length) continue;
    if (!server || !sameTarget(before, server)) return null;
    const next = { ...server };
    for (const field of changes) {
      if (normalized(server, field) === normalized(edited, field)) continue;
      // 제출이 성공했다면 다른 창이 원본으로 복원한 값일 수도 있다.
      // 결과가 불명확한 동안은 실제로 바뀔 모든 필드를 유지 전에 알린다.
      if (uncertainSubmission || normalized(server, field) !== normalized(before, field)) {
        overlaps.push({ line: server, field, latest: server[field], mine: edited[field] });
      }
      next[field] = edited[field];
    }
    remote.set(key, next);
  }
  const lines = [...remote.values(), ...draft.lines.filter(line => line.temp)];
  return { value: { ...latest, lines }, overlaps };
}
