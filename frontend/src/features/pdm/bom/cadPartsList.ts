/**
 * Reads a single-level parts list exported from CAD as comma-, semicolon- or tab-separated text.
 * Everything stays in the browser: only the rows returned by mapCadPartsList are meant to be sent.
 * Cells are treated as plain text. Formulas are never evaluated.
 */

export type CadPartsListErrorCode =
  | 'EMPTY'
  | 'MALFORMED'
  | 'LIMIT'
  | 'MAPPING'
  | 'PART_NUMBER'
  | 'QUANTITY'
  | 'PERIOD'
  | 'UNIT';

/** Zero-based column indexes. -1 means the column is not mapped. */
export type CadColumnMapping = { partNumber: number; quantity: number; unit: number };

/** What a period means in the quantities of one file. */
export type CadPeriodMeaning = 'DECIMAL' | 'THOUSANDS';

export interface ParsedCadPartsList {
  headers: string[];
  /** rowNumber is the 1-based source line on which the record starts. Cells are kept untrimmed. */
  rows: { rowNumber: number; cells: string[] }[];
  /** Suggested mapping. A missing or ambiguous header is left at -1 for the user to choose. */
  mapping: CadColumnMapping;
  delimiter: string;
}

export interface CadPartsListRow {
  rowNumber: number;
  partNumber: string;
  quantity: string;
  unit: string | null;
}

export class CadPartsListError extends Error {
  readonly code: CadPartsListErrorCode;
  readonly rowNumber?: number;

  constructor(code: CadPartsListErrorCode, message: string, rowNumber?: number) {
    super(message);
    this.name = 'CadPartsListError';
    this.code = code;
    this.rowNumber = rowNumber;
  }
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 2000;
const MAX_COLUMNS = 100;
const MAX_PART_NUMBER_LENGTH = 128;
const MAX_UNIT_LENGTH = 32;
const DELIMITERS = [',', ';', '\t'];
const PLAIN_DECIMAL = /^[0-9]{1,18}(\.[0-9]{1,9})?$/;
/** 1.000 or 12.500: one or one thousand. A leading zero, as in 0.125, rules out thousands. */
const AMBIGUOUS_PERIOD = /^[1-9][0-9]{0,2}\.[0-9]{3}$/;
const THOUSANDS = /^[1-9][0-9]{0,2}(\.[0-9]{3})+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Names after normalizeHeader. Item and position numbers are deliberately not part numbers. */
const HEADER_ALIASES: Record<keyof CadColumnMapping, ReadonlySet<string>> = {
  partNumber: new Set(['partnumber', 'partno', 'partnum', 'part#', '품번', '부품번호', '품목번호']),
  quantity: new Set(['quantity', 'qty', '수량']),
  unit: new Set(['unit', 'units', 'uom', 'unitofmeasure', '단위']),
};

interface Cursor {
  pos: number;
  line: number;
}

interface SourceRecord {
  rowNumber: number;
  cells: string[];
  next: Cursor;
}

function isBlank(cell: string): boolean {
  return cell.trim() === '';
}

function exceedsByteLimit(text: string): boolean {
  // Every UTF-16 unit takes at least one UTF-8 byte, so most oversized input is rejected unread.
  if (text.length > MAX_BYTES) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    // Each half of a surrogate pair accounts for two of its four bytes.
    else if (unit < 0x800 || (unit >= 0xd800 && unit <= 0xdfff)) bytes += 2;
    else bytes += 3;
  }
  return bytes > MAX_BYTES;
}

/** U+FFFD and NUL mean the file was not UTF-8 text, so identifiers may already be damaged. */
function isUnreadable(char: string): boolean {
  return char === '\uFFFD' || char === '\0';
}

function readRecord(text: string, start: Cursor, delimiter: string): SourceRecord {
  const rowNumber = start.line;
  const malformed = (reason: string) =>
    new CadPartsListError('MALFORMED', `Row ${rowNumber}: ${reason}`, rowNumber);
  const cells: string[] = [];
  let { pos, line } = start;

  for (;;) {
    let cell: string;
    if (text[pos] === '"') {
      const from = ++pos;
      for (; ; pos++) {
        if (pos >= text.length) throw malformed('a quoted field is not closed.');
        const char = text[pos];
        if (char === '"') {
          if (text[pos + 1] !== '"') break;
          pos++;
        } else if (char === '\n') {
          line++;
        } else if (isUnreadable(char)) {
          throw malformed('the text is not valid UTF-8.');
        }
      }
      cell = text.slice(from, pos).replaceAll('""', '"');
      pos++;
    } else {
      const from = pos;
      for (; pos < text.length; pos++) {
        const char = text[pos];
        if (char === delimiter || char === '\n' || char === '\r') break;
        if (char === '"') throw malformed('a quote appears inside an unquoted field.');
        if (isUnreadable(char)) throw malformed('the text is not valid UTF-8.');
      }
      cell = text.slice(from, pos);
    }

    if (cells.length === MAX_COLUMNS) {
      throw new CadPartsListError('LIMIT', `Row ${rowNumber}: more than ${MAX_COLUMNS} columns.`, rowNumber);
    }
    cells.push(cell);

    if (text[pos] === delimiter) {
      pos++;
      continue;
    }
    if (text[pos] === '\n') pos++;
    else if (text.startsWith('\r\n', pos)) pos += 2;
    else if (pos < text.length) throw malformed('unexpected text after a field.');
    return { rowNumber, cells, next: { pos, line: line + 1 } };
  }
}

/** Skips leading lines that hold only whitespace or delimiters. Returns null when nothing is left. */
function findHeaderStart(text: string): Cursor | null {
  const start: Cursor = { pos: 0, line: 1 };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\n') {
      start.pos = i + 1;
      start.line++;
    } else if (!isBlank(char) && !DELIMITERS.includes(char)) {
      return start;
    }
  }
  return null;
}

function normalizeHeader(header: string): string {
  return header.normalize('NFKC').toLowerCase().replace(/[\s_.'’-]/g, '');
}

function matchHeaders(headers: string[]): { mapping: CadColumnMapping; recognized: number } {
  const names = headers.map(normalizeHeader);
  const mapping: CadColumnMapping = { partNumber: -1, quantity: -1, unit: -1 };
  let recognized = 0;
  for (const role of ['partNumber', 'quantity', 'unit'] as const) {
    const matches = names.flatMap((name, index) => (HEADER_ALIASES[role].has(name) ? [index] : []));
    if (matches.length > 0) recognized++;
    if (matches.length === 1) mapping[role] = matches[0];
  }
  return { mapping, recognized };
}

/** Chooses the delimiter from the header record alone and refuses a tie instead of guessing. */
function readHeader(text: string, start: Cursor) {
  const candidates: { delimiter: string; record: SourceRecord; mapping: CadColumnMapping; recognized: number }[] = [];
  let failure: CadPartsListError | undefined;
  for (const delimiter of DELIMITERS) {
    try {
      const record = readRecord(text, start, delimiter);
      if (record.cells.length > 1) candidates.push({ delimiter, record, ...matchHeaders(record.cells) });
    } catch (error) {
      if (!(error instanceof CadPartsListError) || error.code === 'LIMIT') throw error;
      // The wrong delimiter normally fails after a closing quote. Report it only if none fits.
      failure ??= error;
    }
  }

  const malformed = (reason: string) =>
    new CadPartsListError('MALFORMED', `Row ${start.line}: ${reason}`, start.line);
  if (candidates.length === 0) {
    throw failure ?? malformed('no comma, semicolon or tab separates the header columns.');
  }
  candidates.sort((a, b) => b.recognized - a.recognized);
  const [best, other] = candidates;
  if (other && other.recognized === best.recognized) throw malformed('the column separator is ambiguous.');
  if (best.record.cells.every(isBlank)) throw malformed('the column headers are blank.');
  // Without this check the first part of a file with no header row would silently disappear.
  if (best.recognized === 0 && best.record.cells.some((cell) => PLAIN_DECIMAL.test(cell.trim()))) {
    throw malformed('the first row looks like data, not column headers.');
  }
  return best;
}

export function parseCadPartsList(text: string): ParsedCadPartsList {
  if (exceedsByteLimit(text)) throw new CadPartsListError('LIMIT', 'The file is larger than 2 MiB.');
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const start = findHeaderStart(source);
  if (!start) throw new CadPartsListError('EMPTY', 'The file has no content.');

  const { delimiter, record: header, mapping } = readHeader(source, start);
  const rows: ParsedCadPartsList['rows'] = [];
  let cursor = header.next;
  while (cursor.pos < source.length) {
    const { rowNumber, cells, next } = readRecord(source, cursor, delimiter);
    cursor = next;
    if (cells.every(isBlank)) continue;
    if (cells.length !== header.cells.length) {
      throw new CadPartsListError(
        'MALFORMED',
        `Row ${rowNumber}: expected ${header.cells.length} columns but found ${cells.length}.`,
        rowNumber,
      );
    }
    if (rows.length === MAX_ROWS) {
      throw new CadPartsListError('LIMIT', `Row ${rowNumber}: more than ${MAX_ROWS} part rows.`, rowNumber);
    }
    rows.push({ rowNumber, cells });
  }
  if (rows.length === 0) throw new CadPartsListError('EMPTY', 'The file has headers but no part rows.');
  return { headers: header.cells, rows, mapping, delimiter };
}

function requireMapping(mapping: CadColumnMapping, columnCount: number): void {
  const isColumn = (index: number) => Number.isInteger(index) && index >= 0 && index < columnCount;
  const { partNumber, quantity, unit } = mapping;
  if (!isColumn(partNumber) || !isColumn(quantity) || (unit !== -1 && !isColumn(unit))) {
    throw new CadPartsListError('MAPPING', 'Choose existing part number and quantity columns.');
  }
  if (partNumber === quantity || partNumber === unit || quantity === unit) {
    throw new CadPartsListError('MAPPING', 'Choose a different column for each field.');
  }
}

/**
 * The first quantity whose period may separate thousands, or null if the period is certainly a decimal point.
 * Only semicolon-separated files are in doubt: there, CAD systems may write one thousand as 1.000. One other quantity
 * with a period that cannot separate thousands settles it for the file.
 */
export function findAmbiguousQuantity(
  parsed: ParsedCadPartsList,
  mapping: CadColumnMapping,
): { rowNumber: number; quantity: string } | null {
  if (parsed.delimiter !== ';') return null;
  const quantities = parsed.rows.map(({ rowNumber, cells }) => ({
    rowNumber,
    quantity: cells[mapping.quantity]?.trim() ?? '',
  }));
  if (quantities.some(({ quantity }) => PLAIN_DECIMAL.test(quantity) && quantity.includes('.') && !THOUSANDS.test(quantity))) {
    return null;
  }
  return quantities.find(({ quantity }) => AMBIGUOUS_PERIOD.test(quantity)) ?? null;
}

/**
 * Builds the request rows. Values are edge-trimmed text, and unselected columns are left out.
 * [period] is the user's answer for a file in which findAmbiguousQuantity finds a row. It is ignored in any other file.
 */
export function mapCadPartsList(
  parsed: ParsedCadPartsList,
  mapping: CadColumnMapping,
  period?: CadPeriodMeaning,
): CadPartsListRow[] {
  requireMapping(mapping, parsed.headers.length);
  const ambiguous = findAmbiguousQuantity(parsed, mapping);
  if (ambiguous && !period) {
    throw new CadPartsListError(
      'PERIOD',
      `Row ${ambiguous.rowNumber}: the period in the quantity may be a decimal point or a thousands separator.`,
      ambiguous.rowNumber,
    );
  }
  const grouped = ambiguous !== null && period === 'THOUSANDS';
  return parsed.rows.map(({ rowNumber, cells }) => {
    const partNumber = cells[mapping.partNumber].trim();
    const source = cells[mapping.quantity].trim();
    const quantity = grouped && THOUSANDS.test(source) ? source.replaceAll('.', '') : source;
    const unit = mapping.unit === -1 ? '' : cells[mapping.unit].trim();
    if (!partNumber || partNumber.length > MAX_PART_NUMBER_LENGTH || CONTROL_CHARACTER.test(partNumber)) {
      throw new CadPartsListError(
        'PART_NUMBER',
        `Row ${rowNumber}: the part number must be 1 to ${MAX_PART_NUMBER_LENGTH} characters on one line.`,
        rowNumber,
      );
    }
    // Quantities stay text so that no digit is lost to floating point.
    if (!PLAIN_DECIMAL.test(quantity) || !/[1-9]/.test(quantity)) {
      throw new CadPartsListError(
        'QUANTITY',
        `Row ${rowNumber}: the quantity must be a positive plain decimal with at most 18 integer and 9 fractional digits.`,
        rowNumber,
      );
    }
    if (unit.length > MAX_UNIT_LENGTH || CONTROL_CHARACTER.test(unit)) {
      throw new CadPartsListError(
        'UNIT',
        `Row ${rowNumber}: the unit must be at most ${MAX_UNIT_LENGTH} characters on one line.`,
        rowNumber,
      );
    }
    return { rowNumber, partNumber, quantity, unit: unit || null };
  });
}
