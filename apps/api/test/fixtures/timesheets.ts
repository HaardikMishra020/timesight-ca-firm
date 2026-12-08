import * as XLSX from 'xlsx';

/**
 * Synthetic timesheet fixtures, generated deterministically at test time so no binary files or
 * real firm data are committed. Shapes follow common CA-firm layouts: a title row, a header row,
 * data rows and a total row.
 */
export type SheetRows = Array<Array<string | number | Date | null>>;

export function workbook(
  sheets: Record<string, SheetRows>,
  bookType: 'xlsx' | 'xls',
  formats?: Record<string, string>,
) {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    for (const [address, format] of Object.entries(formats ?? {})) {
      const cell = sheet[address] as XLSX.CellObject | undefined;
      if (cell) cell.z = format;
    }
    XLSX.utils.book_append_sheet(book, sheet, name);
  }
  return XLSX.write(book, { type: 'buffer', bookType }) as Buffer;
}

export function csv(rows: string[][]) {
  return Buffer.from(rows.map((row) => row.map((value) => `"${value.replace(/"/g, '""')}"`).join(',')).join('\r\n'));
}

export const standardSheet: SheetRows = [
  ['Timesheet for December 2026'],
  [],
  ['Date', 'Client Name', 'Task', 'Description', 'Hours'],
  ['01/12/2026', 'Fixture Client One', 'GST', 'GSTR-3B filing', 2.5],
  ['02/12/2026', 'Fixture Client One', 'Audit', 'Stock verification', '1h 30m'],
  ['02/12/2026', 'Unknown Party', 'Misc', 'Calls', 1],
  ['', '', '', '', ''],
  ['Total', '', '', '', 5],
];

export type MimePart = { filename: string; contentType: string; content: Buffer };

/** A minimal RFC 822 message: one text/plain body plus base64 attachments. */
export function mimeMessage(input: { from: string; subject?: string; body: string; attachments?: MimePart[] }) {
  const boundary = 'fixture-boundary-7d1f';
  const lines = [
    `From: ${input.from}`,
    'To: owner@example.test',
    `Subject: ${input.subject ?? 'Timesheet'}`,
    'Date: Mon, 07 Dec 2026 12:00:00 +0530',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    input.body,
  ];
  for (const part of input.attachments ?? []) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${part.contentType}; name="${part.filename}"`,
      `Content-Disposition: attachment; filename="${part.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      ...(part.content.toString('base64').match(/.{1,76}/g) ?? []),
    );
  }
  lines.push(`--${boundary}--`, '');
  return Buffer.from(lines.join('\r\n'));
}

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
