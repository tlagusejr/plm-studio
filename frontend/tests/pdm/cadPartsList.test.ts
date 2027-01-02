import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CadPartsListError,
  findAmbiguousQuantity,
  mapCadPartsList,
  parseCadPartsList,
  type CadColumnMapping,
} from '../../src/features/pdm/bom/cadPartsList';

const MIB = 1024 * 1024;

function failure(action: () => unknown) {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CadPartsListError);
    expect(error).toBeInstanceOf(Error);
    const { code, rowNumber } = error as CadPartsListError;
    return { code, rowNumber };
  }
  throw new Error('Expected a CadPartsListError.');
}

const parseFailure = (text: string) => failure(() => parseCadPartsList(text));
const load = (text: string) => {
  const parsed = parseCadPartsList(text);
  return mapCadPartsList(parsed, parsed.mapping);
};
const sample = (name: string) =>
  readFileSync(resolve(process.cwd(), '../docs/pdm/cad-comparison', name), 'utf8');

describe('parseCadPartsList', () => {
  it.each([
    [',', '\n'], [',', '\r\n'], [';', '\n'], [';', '\r\n'], ['\t', '\n'], ['\t', '\r\n'],
  ])('reads delimiter %j with line ending %j', (delimiter, newline) => {
    const text = [['Part Number', 'Qty', 'Unit'], ['001-a', '2', 'EA'], ['001-A', '3', '']]
      .map((cells) => cells.join(delimiter)).join(newline);
    const expected = {
      headers: ['Part Number', 'Qty', 'Unit'],
      rows: [
        { rowNumber: 2, cells: ['001-a', '2', 'EA'] },
        { rowNumber: 3, cells: ['001-A', '3', ''] },
      ],
      mapping: { partNumber: 0, quantity: 1, unit: 2 },
      delimiter,
    };
    expect(parseCadPartsList(text)).toEqual(expected);
    expect(parseCadPartsList(`\uFEFF${text}${newline}`)).toEqual(expected);
  });

  it('keeps quoted delimiters, escaped quotes, newlines and the starting line of each record', () => {
    const parsed = parseCadPartsList(
      '\r\n"Part Number","Qty","Note"\r\nA,1,"6"" pipe, long"\r\n\r\nB,2,"first\r\nsecond\nthird"\r\nC,3,""\r\n',
    );
    expect(parsed.headers).toEqual(['Part Number', 'Qty', 'Note']);
    expect(parsed.rows).toEqual([
      { rowNumber: 3, cells: ['A', '1', '6" pipe, long'] },
      { rowNumber: 5, cells: ['B', '2', 'first\r\nsecond\nthird'] },
      { rowNumber: 8, cells: ['C', '3', ''] },
    ]);
  });

  it('skips blank and delimiter-only lines without renumbering', () => {
    const { rows } = parseCadPartsList(',,\n \nPart Number,Qty,Unit\n,,\n\nA,1,\n  \n,,,,\nB,2,EA');
    expect(rows.map((row) => row.rowNumber)).toEqual([6, 9]);
  });

  it('keeps raw cell text and never evaluates formulas', () => {
    const { rows } = parseCadPartsList('Part Number,Qty,Note\n 007a ,01.50,=1+1\n');
    expect(rows[0].cells).toEqual([' 007a ', '01.50', '=1+1']);
  });

  it.each([
    ['Part Number', 'Quantity', 'Unit'],
    ['PartNumber', 'Qty', 'UOM'],
    ['part_number', 'QTY.', 'Units'],
    ['Part No.', "Q'ty", 'Unit of Measure'],
    [' 품번 ', '수량', '단위'],
    ['부품 번호', '수 량', '단위'],
    ['품번'.normalize('NFD'), '수량'.normalize('NFD'), '단위'.normalize('NFD')],
  ])('recognizes the headers %s / %s / %s', (part, quantity, unit) => {
    expect(parseCadPartsList(`Index\t${unit}\t${quantity}\t${part}\n1\tEA\t2\tA`).mapping)
      .toEqual({ partNumber: 3, quantity: 2, unit: 1 });
  });

  it('leaves missing and ambiguous headers unmapped', () => {
    expect(parseCadPartsList('Name,File Name,Quantity\nA,a.FCStd,1').mapping)
      .toEqual({ partNumber: -1, quantity: 2, unit: -1 });
    expect(parseCadPartsList('Part Number,품번,Qty,Qty,Unit\nA,B,1,2,EA').mapping)
      .toEqual({ partNumber: -1, quantity: -1, unit: 4 });
  });

  it('picks the delimiter by recognized headers and refuses a tie', () => {
    expect(parseCadPartsList('Part Number;Qty;Mass, kg\nA;1;0,5').headers)
      .toEqual(['Part Number', 'Qty', 'Mass, kg']);
    expect(parseFailure('Name, long;Count\nA;1')).toEqual({ code: 'MALFORMED', rowNumber: 1 });
  });

  it.each(['', '\uFEFF', ' \r\n\t\n', ',,\n;;', 'Part Number,Qty', 'Part Number,Qty\n\n,\n'])(
    'reports EMPTY for %j', (text) => {
      expect(parseFailure(text)).toEqual({ code: 'EMPTY', rowNumber: undefined });
    },
  );

  it.each([
    ['too few columns', 'Part Number,Qty,Unit\nA,1,EA\nB,2', 3],
    ['too many columns', 'Part Number,Qty\nA,1,', 2],
    ['an unclosed quote', 'Part Number,Qty\nA,1\n"B,2\nC,3', 3],
    ['text after a closing quote', 'Part Number,Qty\n"A"x,1', 2],
    ['a quote in an unquoted field', 'Part Number,Qty\n1/2" bolt,1', 2],
    ['a lone carriage return', 'Part Number,Qty\nA,1\rB,2', 2],
    ['no delimiter', '\nPart Number\nA', 2],
    ['blank quoted headers', '"",""\nA,1', 1],
    ['a file without headers', '00123,2\n00124,1', 1],
    ['a replacement character', 'Part Number,Qty\nA,1\n\uFFFD\uFFFD,2', 3],
    ['a NUL character', 'Part Number,Qty\n"A\0",1', 2],
  ])('reports MALFORMED for %s', (_name, text, rowNumber) => {
    expect(parseFailure(text)).toEqual({ code: 'MALFORMED', rowNumber });
  });

  it('accepts exactly 2 MiB and rejects one more byte', () => {
    const head = 'Part Number,Qty,Note\nA,1,';
    const text = head + 'x'.repeat(2 * MIB - head.length);
    expect(parseCadPartsList(text).rows).toHaveLength(1);
    expect(parseFailure(`${text}x`)).toEqual({ code: 'LIMIT', rowNumber: undefined });
  });

  it('measures the size in UTF-8 bytes', () => {
    const head = 'Part Number,Qty,Note\nA,1,';
    const room = 2 * MIB - head.length;
    expect(parseFailure(head + '가'.repeat(Math.floor(room / 3) + 1)).code).toBe('LIMIT');
    expect(parseFailure(head + '😀'.repeat(Math.floor(room / 4) + 1)).code).toBe('LIMIT');
    expect(parseCadPartsList(head + '😀'.repeat(Math.floor(room / 4))).rows).toHaveLength(1);
  });

  it('accepts 2000 part rows and rejects the next one', () => {
    const text = `Part Number,Qty\n${'A,1\n'.repeat(2000)}`;
    expect(parseCadPartsList(text).rows).toHaveLength(2000);
    expect(parseCadPartsList(`${text}\n,\n`).rows).toHaveLength(2000);
    expect(parseFailure(`${text}A,1`)).toEqual({ code: 'LIMIT', rowNumber: 2002 });
  });

  it('accepts 100 columns and rejects the next one', () => {
    const table = (extra: number) =>
      `Part Number,Qty${',Note'.repeat(extra)}\nA,1${','.repeat(extra)}`;
    expect(parseCadPartsList(table(98)).headers).toHaveLength(100);
    expect(parseFailure(table(99))).toEqual({ code: 'LIMIT', rowNumber: 1 });
  });
});

describe('mapCadPartsList', () => {
  it('returns only the request fields and keeps leading zeros, case and quantity text', () => {
    expect(load('Cost,Part Number,Qty,Unit\n999, 00aB ,2.500, ea \n999,=A1,1, ')).toEqual([
      { rowNumber: 2, partNumber: '00aB', quantity: '2.500', unit: 'ea' },
      { rowNumber: 3, partNumber: '=A1', quantity: '1', unit: null },
    ]);
  });

  it('applies a manual mapping, including one without a unit', () => {
    const parsed = parseCadPartsList('Name,Count,Unit\nA,1,EA');
    expect(mapCadPartsList(parsed, { partNumber: 0, quantity: 1, unit: -1 }))
      .toEqual([{ rowNumber: 2, partNumber: 'A', quantity: '1', unit: null }]);
    expect(mapCadPartsList(parsed, { partNumber: 2, quantity: 1, unit: 0 }))
      .toEqual([{ rowNumber: 2, partNumber: 'EA', quantity: '1', unit: 'A' }]);
  });

  it.each<[number, number, number]>([
    [-1, 1, 2], [0, -1, 2], [0, 0, -1], [0, 1, 1], [0, 1, 0], [3, 1, 2], [0, 3, 2], [0, 1, 3],
    [0, 1, -2], [0.5, 1, 2], [Number.NaN, 1, 2],
  ])('rejects the mapping %s / %s / %s', (partNumber, quantity, unit) => {
    const parsed = parseCadPartsList('Part Number,Qty,Unit\nA,1,EA');
    const mapping: CadColumnMapping = { partNumber, quantity, unit };
    expect(failure(() => mapCadPartsList(parsed, mapping))).toEqual({ code: 'MAPPING', rowNumber: undefined });
  });

  it.each(['1', '0001', '1.0', '0.000000001', '123456789012345678.123456789'])(
    'keeps the quantity %s as exact text', (quantity) => {
      expect(load(`Part Number,Qty\nA,${quantity}`)[0].quantity).toBe(quantity);
    },
  );

  it.each([
    '', '0', '0.000', '-1', '+1', '1e3', '1.', '.5', '1,5', '1,000', '1 000', '1.2.3', '１', '=1', 'NaN',
    '1234567890123456789', '1.1234567890',
  ])('rejects the quantity %j with its source row', (quantity) => {
    expect(failure(() => load(`Part Number\tQty\nA\t1\n\nB\t${quantity}`)))
      .toEqual({ code: 'QUANTITY', rowNumber: 4 });
  });

  it('checks part number and unit boundaries', () => {
    const row = (part: string, unit: string) => load(`Part Number,Qty,Unit\n${part},1,${unit}`);
    expect(row('P'.repeat(128), 'u'.repeat(32))).toHaveLength(1);
    for (const part of ['', '  ', 'P'.repeat(129), '"A\nB"']) {
      expect(failure(() => row(part, 'EA'))).toEqual({ code: 'PART_NUMBER', rowNumber: 2 });
    }
    for (const unit of ['u'.repeat(33), '"E\nA"']) {
      expect(failure(() => row('A', unit))).toEqual({ code: 'UNIT', rowNumber: 2 });
    }
  });
});

describe('a period that may separate thousands', () => {
  const list = (quantities: string[], delimiter = ';') =>
    parseCadPartsList(['Part Number', ...quantities.map((_, i) => `P-${i}`)]
      .map((part, i) => `${part}${delimiter}${i === 0 ? 'Qty' : quantities[i - 1]}`).join('\n'));
  const question = (parsed: ReturnType<typeof list>) => findAmbiguousQuantity(parsed, parsed.mapping);
  const read = (parsed: ReturnType<typeof list>, period?: 'DECIMAL' | 'THOUSANDS') =>
    mapCadPartsList(parsed, parsed.mapping, period).map((row) => row.quantity);

  it.each([
    [['1.000'], 2, '1.000'],
    [['2', '12.500', '1.000'], 3, '12.500'],
    [['4', '1.000.000', ' 999.999 '], 4, '999.999'],
  ])('asks about %j and never picks a meaning itself', (quantities, rowNumber, quantity) => {
    const parsed = list(quantities);
    expect(question(parsed)).toEqual({ rowNumber, quantity });
    expect(failure(() => read(parsed))).toEqual({ code: 'PERIOD', rowNumber });
  });

  it('reads the whole file in the chosen way', () => {
    const parsed = list(['1.000', '12.500', '7']);
    expect(read(parsed, 'DECIMAL')).toEqual(['1.000', '12.500', '7']);
    expect(read(parsed, 'THOUSANDS')).toEqual(['1000', '12500', '7']);
    expect(read(list(['1.000', '1.000.000']), 'THOUSANDS')).toEqual(['1000', '1000000']);
  });

  it.each(['2.5', '0.125', '1234.567', '001.000', '1.0000'])('takes %s in the same file as proof of a decimal point', (proof) => {
    const parsed = list(['1.000', proof]);
    expect(question(parsed)).toBeNull();
    expect(read(parsed)).toEqual(['1.000', proof]);
    // A choice made for another column of the file does not override the proof.
    expect(read(parsed, 'THOUSANDS')).toEqual(['1.000', proof]);
  });

  it.each([',', '\t'])('keeps the decimal point in a file separated by %j', (delimiter) => {
    const parsed = list(['1.000', '12.500'], delimiter);
    expect(question(parsed)).toBeNull();
    expect(read(parsed)).toEqual(['1.000', '12.500']);
  });

  it('looks only at the chosen quantity column', () => {
    const parsed = parseCadPartsList('Part Number;Qty;Mass\nA;1.000;2.5');
    expect(findAmbiguousQuantity(parsed, parsed.mapping)).toEqual({ rowNumber: 2, quantity: '1.000' });
    expect(findAmbiguousQuantity(parsed, { ...parsed.mapping, quantity: 2 })).toBeNull();
    expect(findAmbiguousQuantity(parsed, { ...parsed.mapping, quantity: -1 })).toBeNull();
  });

  it.each(['2,5', '-1', '0', '1.000,5', '1234567890123456789'])('still refuses %s, whichever meaning is chosen', (bad) => {
    for (const period of ['DECIMAL', 'THOUSANDS'] as const) {
      expect(failure(() => read(list(['1.000', bad]), period))).toEqual({ code: 'QUANTITY', rowNumber: 3 });
    }
  });
});

describe('documented CAD samples', () => {
  const parts: [number, string, string, string | null][] = [
    [2, '00120045', '2.000', 'EA'],
    [3, 'DEMO-BOLT-M6', '6', 'ea'],
    [4, 'DEMO-SEAL', '1.5', 'M'],
    [5, 'DEMO-COVER', '1', 'EA'],
    [7, 'DEMO-WASHER', '4', 'EA'],
    [9, 'DEMO-WASHER', '4', 'EA'],
    [10, 'DEMO-GASKET', '1', null],
    [11, 'demo-clip', '2', 'EA'],
  ];

  it('reads the Korean CSV with units', () => {
    expect(load(sample('sample-cad-ko.csv'))).toEqual(
      parts.map(([rowNumber, partNumber, quantity, unit]) => ({ rowNumber, partNumber, quantity, unit })),
    );
  });

  it('reads the English TSV without a unit column', () => {
    expect(load(sample('sample-cad-en.tsv'))).toEqual(
      parts.map(([rowNumber, partNumber, quantity]) => ({ rowNumber, partNumber, quantity, unit: null })),
    );
  });
});
