import { csv, mimeMessage, standardSheet, workbook, XLSX_TYPE } from '../../test/fixtures/timesheets';
import { classifyAttachment, parseMime } from './mime';
import { detectLayout, extractSheetLines, readMinutes, readWorkbook, SheetError } from './sheet-parser';
import { parseTextBody } from './text-parser';

function linesFrom(content: Buffer, kind: 'xlsx' | 'xls' | 'csv', part = '2') {
  return readWorkbook(content, kind).flatMap((table) => {
    const layout = detectLayout(table);
    return layout.status === 'detected' ? extractSheetLines(table, layout.mapping, part) : [];
  });
}

describe('spreadsheet extraction', () => {
  test.each(['xlsx', 'xls'] as const)('reads a %s timesheet below a title row and skips totals', (kind) => {
    const lines = linesFrom(workbook({ December: standardSheet }, kind), kind);
    expect(lines).toEqual([
      {
        sourceRef: 'att:2:sheet:0:row:4',
        clientRaw: 'Fixture Client One',
        categoryRaw: 'GST',
        description: 'GSTR-3B filing',
        minutes: 150,
        workDate: '2026-12-01',
        dateInvalid: false,
      },
      expect.objectContaining({ sourceRef: 'att:2:sheet:0:row:5', minutes: 90, workDate: '2026-12-02' }),
      expect.objectContaining({ sourceRef: 'att:2:sheet:0:row:6', clientRaw: 'Unknown Party', minutes: 60 }),
    ]);
  });

  test('reads CSV values as text so day-first dates are not reinterpreted', () => {
    const content = csv([
      ['Client', 'Work Type', 'Time Spent', 'Work Date'],
      ['Fixture Client One', 'GST', '2:15', '07/12/2026'],
      ['Fixture Client One', 'GST', 'abc', '31/02/2026'],
    ]);
    expect(linesFrom(content, 'csv')).toEqual([
      expect.objectContaining({ minutes: 135, workDate: '2026-12-07', dateInvalid: false }),
      expect.objectContaining({ minutes: null, workDate: null, dateInvalid: true }),
    ]);
  });

  test('reads every sheet and keeps sheet indexes in source references', () => {
    const header = ['Client', 'Hours'];
    const content = workbook({ Week1: [header, ['A', 1]], Notes: [['just notes']], Week2: [header, ['B', 2]] }, 'xlsx');
    expect(linesFrom(content, 'xlsx').map((line) => line.sourceRef)).toEqual([
      'att:2:sheet:0:row:2',
      'att:2:sheet:2:row:2',
    ]);
  });

  test('date serials and time-formatted hours convert exactly', () => {
    const content = workbook(
      {
        S: [
          ['Date', 'Client', 'Duration'],
          [46363, 'A', 0.0625],
        ],
      },
      'xlsx',
      { A2: 'dd-mmm-yyyy', C2: 'h:mm' },
    );
    expect(linesFrom(content, 'xlsx')[0]).toMatchObject({ workDate: '2026-12-07', minutes: 90 });
  });

  test('rejects invalid durations instead of guessing', () => {
    expect(readMinutes({ text: '20', number: 20 })).toBeNull();
    expect(readMinutes({ text: '0', number: 0 })).toBeNull();
    expect(readMinutes({ text: 'two hours' })).toBeNull();
    expect(readMinutes({ text: '1.75', number: 1.75 })).toBe(105);
  });

  test('ambiguous and unrecognized headers produce no lines', () => {
    const ambiguous = readWorkbook(
      workbook(
        {
          S: [
            ['Client', 'Customer', 'Hours'],
            ['A', 'B', 1],
          ],
        },
        'xlsx',
      ),
      'xlsx',
    );
    expect(detectLayout(ambiguous[0]!).status).toBe('ambiguous');
    const unknown = readWorkbook(
      workbook(
        {
          S: [
            ['Name', 'Amount'],
            ['A', 1],
          ],
        },
        'xlsx',
      ),
      'xlsx',
    );
    const detection = detectLayout(unknown[0]!);
    expect(detection).toMatchObject({ status: 'unrecognized', fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  test('the same header always yields the same fingerprint', () => {
    const one = detectLayout(readWorkbook(workbook({ S: standardSheet }, 'xlsx'), 'xlsx')[0]!);
    const two = detectLayout(
      readWorkbook(workbook({ Other: [['Title'], [], ...standardSheet.slice(2, 4)] }, 'xls'), 'xls')[0]!,
    );
    expect(one.status).toBe('detected');
    expect(one).toMatchObject({ fingerprint: (two as { fingerprint: string }).fingerprint });
  });

  test('a corrupt workbook fails with a code, not content', () => {
    const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(200, 7)]);
    expect(() => readWorkbook(corrupt, 'xlsx')).toThrow(SheetError);
  });
});

describe('text body extraction', () => {
  test('reads delimited lines, skips prose and stops at the signature or quoted reply', () => {
    const lines = parseTextBody(
      [
        'Hi sir, please find my hours below.',
        'Client | Description | Hours | Date',
        'Fixture Client One | GSTR-1 filing | 2h',
        'Fixture Client One\tITR draft\t1.5\t07-Dec-2026',
        'Fixture Client One | GSTR-1 filing | 2h',
        'Another | Audit | 3 | 32/12/2026',
        'Regards,',
        'Asha | ignored | 9h',
      ].join('\n'),
    );
    expect(lines.map((line) => [line.clientRaw, line.minutes, line.workDate, line.dateInvalid])).toEqual([
      ['Fixture Client One', 120, null, false],
      ['Fixture Client One', 90, '2026-12-07', false],
      ['Fixture Client One', 120, null, false],
      ['Another', 180, null, true],
    ]);
    expect(lines[0]!.sourceRef).toMatch(/^body:[0-9a-f]{12}:1$/);
    expect(lines[2]!.sourceRef).toBe(lines[0]!.sourceRef.replace(/:1$/, ':2'));
  });

  test('source references do not change when unrelated lines move', () => {
    const a = parseTextBody('Hello\nX | GST | 1h');
    const b = parseTextBody('X | GST | 1h\n\nThanks');
    expect(a[0]!.sourceRef).toBe(b[0]!.sourceRef);
  });
});

describe('MIME parsing', () => {
  test('classifies by extension and confirms by content', () => {
    const xlsx = workbook({ S: standardSheet }, 'xlsx');
    const xls = workbook({ S: standardSheet }, 'xls');
    expect(classifyAttachment('t.xlsx', xlsx)).toBe('xlsx');
    expect(classifyAttachment('t.XLS', xls)).toBe('xls');
    expect(classifyAttachment('t.xls', xlsx)).toBe('xlsx');
    expect(classifyAttachment('t.xlsx', Buffer.from('plain text'))).toBe('mismatch');
    expect(classifyAttachment('t.csv', xlsx)).toBe('mismatch');
    expect(classifyAttachment('t.csv', Buffer.from('a,b\n1,2'))).toBe('csv');
    expect(classifyAttachment('photo.jpg', Buffer.from('x'))).toBeNull();
  });

  test('returns body text and attachments with part references', async () => {
    const content = workbook({ S: standardSheet }, 'xlsx');
    const parsed = await parseMime(
      mimeMessage({
        from: 'a@example.test',
        body: 'See attached.',
        attachments: [{ filename: 'hours.xlsx', contentType: XLSX_TYPE, content }],
      }),
    );
    expect(parsed.text).toBe('See attached.');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({ filename: 'hours.xlsx', kind: 'xlsx', partRef: expect.any(String) });
    expect(parsed.attachments[0]!.content.equals(content)).toBe(true);
  });
});
