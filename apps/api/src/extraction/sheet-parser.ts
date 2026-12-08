import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { parseContentDate, spreadsheetSerialToIso } from '../domain/dates';
import { parseMinutes } from '../domain/hours';
import type { SheetKind } from './mime';
import type { ExtractedLine } from './types';

export const MAX_SHEET_ROWS = 5000;
export const MAX_SHEETS = 20;
const HEADER_SCAN_ROWS = 15;
const MAX_COLUMNS = 50;

export type Cell = { text: string; number?: number; format?: string };
export type SheetTable = { index: number; name: string; rows: Cell[][]; date1904: boolean; truncated: boolean };

export class SheetError extends Error {
  constructor(readonly code: 'SHEET_UNREADABLE' | 'SHEET_ENCRYPTED') {
    super(code);
  }
}

/** Reads cell values only: no formulas, HTML, macros or external links are evaluated. */
export function readWorkbook(content: Buffer, kind: SheetKind): SheetTable[] {
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(content, {
      type: 'buffer',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellText: true,
      // Number formats tell time-of-day durations (h:mm) and dates apart from decimal hours.
      cellNF: true,
      cellDates: false,
      cellStyles: false,
      bookVBA: false,
      sheetRows: MAX_SHEET_ROWS + HEADER_SCAN_ROWS + 1,
      // CSV values stay text so `07/12/2026` is not reinterpreted month-first.
      raw: kind === 'csv',
      ...(kind === 'csv' ? { codepage: 65001 } : {}),
    });
  } catch (error) {
    throw new SheetError(/password/i.test(String((error as Error)?.message)) ? 'SHEET_ENCRYPTED' : 'SHEET_UNREADABLE');
  }
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);
  return workbook.SheetNames.slice(0, MAX_SHEETS).map((name, index) => {
    const sheet = workbook.Sheets[name] as XLSX.WorkSheet & { '!data'?: XLSX.CellObject[][] };
    const range = sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : null;
    const rows: Cell[][] = [];
    if (range) {
      const lastRow = Math.min(range.e.r, MAX_SHEET_ROWS + HEADER_SCAN_ROWS);
      const lastColumn = Math.min(range.e.c, MAX_COLUMNS - 1);
      for (let r = 0; r <= lastRow; r++) {
        const row: Cell[] = [];
        for (let c = 0; c <= lastColumn; c++) {
          const cell = sheet['!data'] ? sheet['!data'][r]?.[c] : sheet[XLSX.utils.encode_cell({ r, c })];
          row.push(toCell(cell as XLSX.CellObject | undefined));
        }
        rows.push(row);
      }
    }
    return { index, name, rows, date1904, truncated: Boolean(range && range.e.r > MAX_SHEET_ROWS + HEADER_SCAN_ROWS) };
  });
}

function toCell(cell: XLSX.CellObject | undefined): Cell {
  if (!cell || cell.t === 'z' || cell.t === 'e') return { text: '' };
  if (cell.t === 'n' && typeof cell.v === 'number') {
    return {
      text: (cell.w ?? String(cell.v)).trim(),
      number: cell.v,
      format: typeof cell.z === 'string' ? cell.z : undefined,
    };
  }
  return { text: String(cell.w ?? cell.v ?? '').trim() };
}

export type Role = 'client' | 'hours' | 'category' | 'description' | 'date';

const ROLE_SYNONYMS: Record<Role, string[]> = {
  client: ['client', 'client name', 'clients', 'customer', 'customer name', 'party', 'party name', 'company'],
  hours: ['hours', 'hrs', 'hour', 'hours spent', 'time spent', 'duration', 'time', 'total hours', 'no of hours'],
  category: ['category', 'task', 'task type', 'work type', 'type of work', 'activity', 'nature of work', 'service'],
  description: ['description', 'details', 'particulars', 'remarks', 'work done', 'narration', 'work description'],
  date: ['date', 'work date', 'day', 'date of work'],
};

export const layoutMappingSchema = z
  .object({
    headerRow: z.number().int().min(0),
    columns: z
      .object({
        client: z.number().int().min(0),
        hours: z.number().int().min(0),
        category: z.number().int().min(0).optional(),
        description: z.number().int().min(0).optional(),
        date: z.number().int().min(0).optional(),
      })
      .strict(),
  })
  .strict();
export type LayoutMapping = z.infer<typeof layoutMappingSchema>;

export type LayoutDetection =
  | { status: 'empty' }
  | { status: 'detected'; fingerprint: string; mapping: LayoutMapping }
  | { status: 'ambiguous' | 'unrecognized'; fingerprint: string };

function normalizeHeader(text: string) {
  return text
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function roleOf(header: string): Role | null {
  const normalized = normalizeHeader(header);
  if (!normalized) return null;
  for (const role of Object.keys(ROLE_SYNONYMS) as Role[]) {
    if (ROLE_SYNONYMS[role].includes(normalized)) return role;
  }
  return null;
}

/** A layout's identity: its header texts, independent of data rows. Same header ⇒ same mapping. */
export function layoutFingerprint(headers: string[]) {
  const normalized = headers.map(normalizeHeader);
  while (normalized.length && !normalized[normalized.length - 1]) normalized.pop();
  return createHash('sha256').update(normalized.join('|')).digest('hex');
}

/**
 * Finds the header row by known column names. A layout is `detected` only when exactly one
 * column matches each of client and hours (and at most one each of the optional roles).
 */
export function detectLayout(table: SheetTable): LayoutDetection {
  const scan = table.rows.slice(0, HEADER_SCAN_ROWS);
  const firstText = scan.findIndex((row) => row.filter((cell) => cell.text).length >= 2);
  if (firstText < 0) return { status: 'empty' };
  let ambiguous: string | null = null;
  for (let r = firstText; r < scan.length; r++) {
    const row = scan[r]!;
    const columns: Partial<Record<Role, number[]>> = {};
    row.forEach((cell, c) => {
      const role = roleOf(cell.text);
      if (role) (columns[role] ??= []).push(c);
    });
    if (!columns.client?.length || !columns.hours?.length) continue;
    const fingerprint = layoutFingerprint(row.map((cell) => cell.text));
    if (Object.values(columns).some((indexes) => indexes.length > 1)) {
      ambiguous ??= fingerprint;
      continue;
    }
    const mapping: LayoutMapping = {
      headerRow: r,
      columns: {
        client: columns.client[0]!,
        hours: columns.hours[0]!,
        ...(columns.category ? { category: columns.category[0]! } : {}),
        ...(columns.description ? { description: columns.description[0]! } : {}),
        ...(columns.date ? { date: columns.date[0]! } : {}),
      },
    };
    return { status: 'detected', fingerprint, mapping };
  }
  if (ambiguous) return { status: 'ambiguous', fingerprint: ambiguous };
  return { status: 'unrecognized', fingerprint: layoutFingerprint(scan[firstText]!.map((cell) => cell.text)) };
}

/** Header-row fingerprint for a stored mapping, used to look up an Admin-approved layout. */
export function fingerprintAt(table: SheetTable, row: number) {
  return layoutFingerprint((table.rows[row] ?? []).map((cell) => cell.text));
}

const TOTAL_ROW = /^(grand\s+)?(sub\s*)?total\b/i;

/** Converts data rows below the header into lines. Blank and total rows are skipped. */
export function extractSheetLines(table: SheetTable, mapping: LayoutMapping, partRef: string): ExtractedLine[] {
  const { columns } = mapping;
  const lines: ExtractedLine[] = [];
  const end = Math.min(table.rows.length, mapping.headerRow + 1 + MAX_SHEET_ROWS);
  for (let r = mapping.headerRow + 1; r < end; r++) {
    const row = table.rows[r]!;
    const at = (column: number | undefined) => (column === undefined ? undefined : row[column]);
    const client = at(columns.client)?.text ?? '';
    const hours = at(columns.hours);
    const category = at(columns.category)?.text || null;
    const description = at(columns.description)?.text ?? '';
    if (row.every((cell) => !cell.text)) continue;
    if (row.some((cell) => TOTAL_ROW.test(cell.text))) continue;
    if (!client && !hours?.text && !description && !category) continue;
    const date = readDate(at(columns.date), table.date1904);
    lines.push({
      sourceRef: `att:${partRef}:sheet:${table.index}:row:${r + 1}`,
      clientRaw: client,
      categoryRaw: category,
      description: description || category || '',
      minutes: readMinutes(hours),
      workDate: date.value,
      dateInvalid: date.invalid,
    });
  }
  return lines;
}

function isTimeFormat(format: string | undefined) {
  if (!format) return false;
  const stripped = format.replace(/"[^"]*"|\[[^\]h]*\]|\\./g, '').toLowerCase();
  return /h/.test(stripped) && !/[dy]/.test(stripped);
}

function isDateFormat(format: string | undefined) {
  if (!format) return false;
  return Boolean(XLSX.SSF?.is_date?.(format));
}

/** Numbers are hours, except cells formatted as a time of day/duration (fractions of a day). */
export function readMinutes(cell: Cell | undefined): number | null {
  if (!cell || (!cell.text && cell.number === undefined)) return null;
  if (cell.number !== undefined) {
    const minutes = isTimeFormat(cell.format) ? Math.round(cell.number * 1440) : Math.round(cell.number * 60);
    return Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 960 ? minutes : null;
  }
  return parseMinutes(cell.text);
}

function readDate(cell: Cell | undefined, date1904: boolean): { value: string | null; invalid: boolean } {
  if (!cell || (!cell.text && cell.number === undefined)) return { value: null, invalid: false };
  if (cell.number !== undefined && (isDateFormat(cell.format) || cell.number > 30_000)) {
    const value = spreadsheetSerialToIso(cell.number, date1904);
    return { value, invalid: value === null };
  }
  const value = parseContentDate(cell.text);
  return { value, invalid: value === null };
}
