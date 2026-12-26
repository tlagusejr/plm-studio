import { describe, expect, it } from 'vitest';
import { toDraftValue, type BomDraftLine } from '../../src/features/pdm/bom/bomDraft';
import { mergeEbom } from '../../src/features/pdm/bom/mergeEbom';
import { makeBomDetail, makeLine } from './testUtils';

const base = toDraftValue(makeBomDetail({ lines: [makeLine(), makeLine({ lineKey: 'k2', sortNo: 20 })] }));
const [bolt, nut] = base.lines;
const value = (...lines: BomDraftLine[]) => ({ ...base, lines });
const mine = value({ ...bolt, quantity: '55' }, nut);
const extra = { ...nut, lineKey: 'k3', sortNo: '30' };

describe('EBOM의 기준·초안·최신본 비교', () => {
  it('같은 품번과 다른 순서에서도 최신 루트·추가·고정 대상·단위·비고를 유지한다', () => {
    const remote = { rootPartRevisionId: 'a2', lines: [
      { ...nut, sortNo: '1', quantity: '3.5', childPartRevisionId: 'n2', childBomId: 'sub', childBomRevisionId: 's2' },
      extra, { ...bolt, sortNo: '50', unit: 'kg', note: '최신' },
    ] };
    expect(mergeEbom(base, mine, remote)).toEqual({
      value: { ...remote, lines: [...remote.lines.slice(0, 2), { ...remote.lines[2], quantity: '55' }] }, overlaps: [],
    });
  });

  it('수정하지 않은 행의 삭제를 보존하고 같은 필드의 덮어쓸 값을 구분한다', () => {
    const merged = mergeEbom(base, mine, value({ ...bolt, quantity: '6' }));
    expect(merged?.value.lines).toEqual([mine.lines[0]]);
    expect(merged?.overlaps).toMatchObject([{ field: 'quantity', latest: '6', mine: '55' }]);
  });

  it.each([value(nut), ...['childPartId', 'childPartRevisionId', 'childBomId', 'childBomRevisionId'].map(
    key => value({ ...bolt, [key]: 'other' }, nut),
  )])('수정할 행 삭제 또는 교체는 막는다 %#', remote => {
    expect(mergeEbom(base, mine, remote)).toBeNull();
  });

  it('비교 근거가 없거나 키가 겹치면 막는다', () => {
    expect(mergeEbom(null, mine, base)).toBeNull();
    expect(mergeEbom(base, mine, value(bolt, bolt))).toBeNull();
    expect(mergeEbom(base, value(extra), base)).toBeNull();
  });

  it('구조 변경끼리 겹치거나 다른 창이 고친 행을 삭제·교체할 때 막는다', () => {
    const add = value(bolt, nut, { ...extra, temp: true, lineKey: 'tmp' });
    expect(mergeEbom(base, add, value(bolt, nut, extra))).toBeNull();
    expect(mergeEbom(base, add, value(bolt, { ...nut, sortNo: '5' }))).toBeNull();
    expect(mergeEbom(base, value(nut), mine)).toBeNull();
    expect(mergeEbom(base, value({ ...bolt, childPartId: 'new' }, nut), mine)).toBeNull();
    expect(mergeEbom(base, add, mine)?.value.lines).toEqual([...mine.lines, add.lines[2]]);
  });

  it('같은 수량의 표기 차이는 최신 수량을 덮어쓰지 않는다', () => {
    const local = value({ ...bolt, quantity: '1.00', note: '작성' }, nut);
    expect(mergeEbom(base, local, mine)?.value.lines[0]).toEqual({ ...mine.lines[0], note: '작성' });
  });
});

describe('응답이 유실된 EBOM 제출과 원본을 모두 비교한다', () => {
  it('서버가 원래 값으로 돌아간 모든 필드를 알리고 이미 같은 값은 제외한다', () => {
    const sent = value({ ...bolt, quantity: '10', unit: 'kg', note: '임시', sortNo: '15' }, nut);
    const draft = value({ ...sent.lines[0], quantity: '3' }, nut);
    const remote = value({ ...bolt, quantity: '2', unit: 'EA', note: '검증 완료', sortNo: '10' }, nut);
    expect(mergeEbom(remote, draft, remote, sent)?.overlaps.map(row => row.field))
      .toEqual(['quantity', 'unit', 'note', 'sortNo']);
    // 양쪽 순번 변경은 구조 충돌이다. 순번이 그대로인 동일 필드만 비교에서 빠진다.
    expect(mergeEbom(remote, draft, draft, sent)).toBeNull();
    const same = value({ ...draft.lines[0], sortNo: '10' }, nut);
    expect(mergeEbom(remote, same, same, sent)?.overlaps).toEqual([]);
  });

  it('응답이 없는 추가·삭제·교체의 반영 여부가 불확실하면 병합하지 않는다', () => {
    for (const sent of [value(bolt, nut, { ...extra, temp: true }), value(bolt), value({ ...bolt, childPartId: 'new' }, nut)]) {
      expect(mergeEbom(base, sent, base, sent)).toBeNull();
      expect(mergeEbom(base, base, base, sent)).toBeNull();
    }
  });
});
