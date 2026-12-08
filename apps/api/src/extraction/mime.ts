import { simpleParser } from 'mailparser';

export type SheetKind = 'xlsx' | 'xls' | 'csv';

export const SHEET_MIME_TYPES: Record<SheetKind, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
};

export type ParsedAttachment = {
  /** MIME part ID, or `n<index>` when the parser has none. Used in source references. */
  partRef: string;
  filename: string;
  /** Spreadsheet kind, `mismatch` when the extension and content disagree, or null when ignored. */
  kind: SheetKind | 'mismatch' | null;
  content: Buffer;
};

export type ParsedMessage = { text: string; attachments: ParsedAttachment[] };

export class MimeError extends Error {
  constructor(readonly code: 'MIME_UNREADABLE') {
    super(code);
  }
}

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** Decide by extension (senders' MIME types are unreliable), then confirm by magic bytes. */
export function classifyAttachment(filename: string, content: Buffer): SheetKind | 'mismatch' | null {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (extension === 'xlsx' || extension === 'xlsm') return content.subarray(0, 4).equals(ZIP) ? 'xlsx' : 'mismatch';
  if (extension === 'xls') {
    if (content.subarray(0, 8).equals(OLE)) return 'xls';
    return content.subarray(0, 4).equals(ZIP) ? 'xlsx' : 'mismatch';
  }
  if (extension === 'csv') {
    const head = content.subarray(0, 4096);
    return head.includes(0) || head.subarray(0, 4).equals(ZIP) || head.subarray(0, 8).equals(OLE) ? 'mismatch' : 'csv';
  }
  return null;
}

/** Parses raw RFC 822 bytes into body text and attachments; content never appears in errors. */
export async function parseMime(raw: Buffer): Promise<ParsedMessage> {
  let parsed: Awaited<ReturnType<typeof simpleParser>>;
  try {
    parsed = await simpleParser(raw, {
      skipImageLinks: true,
      skipTextToHtml: true,
      skipTextLinks: true,
      maxHtmlLengthToParse: 2 * 1024 * 1024,
    });
  } catch {
    throw new MimeError('MIME_UNREADABLE');
  }
  const text = (parsed.text ?? (typeof parsed.html === 'string' ? stripHtml(parsed.html) : '')).trim();
  const attachments = (parsed.attachments ?? [])
    .filter((attachment) => !attachment.related)
    .map((attachment, index) => {
      const filename = (attachment.filename ?? '').replace(/[\r\n]/g, ' ').slice(0, 255) || `attachment-${index + 1}`;
      return {
        partRef: attachment.partId ?? `n${index + 1}`,
        filename,
        kind: classifyAttachment(filename, attachment.content),
        content: attachment.content,
      };
    });
  return { text, attachments };
}

function stripHtml(html: string) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ');
}
