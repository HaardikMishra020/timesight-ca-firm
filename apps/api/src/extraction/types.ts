/**
 * One timesheet line as read from an email, before client/category matching. Every adapter
 * (spreadsheet, text body, and later AI) produces this shape. `sourceRef` is stable for the same
 * content: `att:<part>:sheet:<index>:row:<n>` or `body:<hash>:<occurrence>`.
 */
export type ExtractedLine = {
  sourceRef: string;
  clientRaw: string;
  categoryRaw: string | null;
  description: string;
  /** Null when the duration is missing or invalid; validation turns this into a review reason. */
  minutes: number | null;
  /** ISO date from content, or null when content has none (sent-date fallback applies). */
  workDate: string | null;
  /** Content had a date that could not be read. */
  dateInvalid: boolean;
  /** A relative date as written ("yesterday", "last Friday"), resolved later against the sent date. */
  relativeDate?: string;
  /** A client chosen by the AI among deterministic candidates; used only when matching is unsure. */
  clientHint?: { clientId: string; confidence: number };
  /** Two or more clients fit the name equally (for example "Patel" with two Patel clients). */
  clientTied?: boolean;
  /** Model-reported field confidence (AI paths only); combined with matching confidence by minimum. */
  aiConfidence?: { client: number; category: number; hours: number };
};

export const PARSER_VERSIONS = { mime: 'mime-v1', sheet: 'sheet-v1', text: 'text-v1' } as const;
