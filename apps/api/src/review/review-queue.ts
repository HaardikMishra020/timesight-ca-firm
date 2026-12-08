import type { Pool } from 'pg';
import { normalizeClientName } from '../domain/client-name';

export const REVIEW_REASONS = [
  'unknown_client',
  'ambiguous_client',
  'uncertain_category',
  'invalid_hours',
  'missing_date',
  'invalid_date',
  'future_date',
  'unusual_day_total',
  'low_confidence',
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export type QueueQuery = { reason?: ReviewReason; limit: number; cursor?: string };

/** Keyset position in integer microseconds, so no row is skipped or repeated at sub-millisecond ties. */
type Cursor = { createdUs: string; id: string };
const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');
export function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof parsed.createdUs !== 'string' || typeof parsed.id !== 'string') return null;
    if (!/^\d{1,19}$/.test(parsed.createdUs) || !/^[0-9a-f-]{36}$/i.test(parsed.id)) return null;
    return { createdUs: parsed.createdUs, id: parsed.id };
  } catch {
    return null;
  }
}

type Row = {
  id: string;
  version: number;
  created_us: string;
  description: string;
  client_name_raw: string | null;
  client_id: string | null;
  client_name: string | null;
  category_id: string | null;
  category_name: string | null;
  minutes: number | null;
  work_date: string | null;
  work_date_inferred: boolean;
  confidence_overall: string | null;
  confidence_client: string | null;
  confidence_category: string | null;
  confidence_hours: string | null;
  source_ref: string;
  email_id: string;
  gmail_message_id: string;
  sent_at: Date;
  employee_id: string;
  employee_name: string;
  run_provider: string | null;
  run_model: string | null;
  run_prompt_version: string | null;
  attachment_filename: string | null;
  reasons: Array<{ code: string; details: Record<string, unknown> | null }>;
};

const num = (value: string | null) => (value === null ? null : Number(value));

/**
 * The review queue (PRD 6.5): pending entries with open reasons, oldest first, keyset paginated.
 * Counts per reason support grouping and the navigation badge. Each item carries the current
 * suggestion with confidences, named candidate clients/categories, a source trace (email, run,
 * attachment, source ref) and how many other pending entries share its raw client name.
 */
export async function listReviewQueue(pool: Pool, query: QueueQuery) {
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const [counts, rows] = await Promise.all([
    pool.query<{ code: string; count: number }>(
      `SELECT r.code,count(DISTINCT r.entry_id)::int AS count FROM review_reasons r
       JOIN time_entries t ON t.id=r.entry_id
       WHERE t.status='needs_review' AND r.resolved_at IS NULL GROUP BY r.code`,
    ),
    pool.query<Row>(
      `SELECT t.id,t.version,(extract(epoch FROM t.created_at)*1000000)::bigint::text AS created_us,t.description,t.client_name_raw,t.client_id,c.canonical_name AS client_name,
         t.category_id,k.name AS category_name,t.minutes,t.work_date::text AS work_date,t.work_date_inferred,
         t.confidence_overall::text,t.confidence_client::text,t.confidence_category::text,t.confidence_hours::text,
         t.source_ref,t.email_id,e.gmail_message_id,e.sent_at,emp.id AS employee_id,emp.name AS employee_name,
         run.provider AS run_provider,run.model AS run_model,run.prompt_version AS run_prompt_version,
         att.filename AS attachment_filename,
         COALESCE((SELECT json_agg(json_build_object('code',r.code,'details',r.details) ORDER BY r.code)
                   FROM review_reasons r WHERE r.entry_id=t.id AND r.resolved_at IS NULL),'[]') AS reasons
       FROM time_entries t
       JOIN emails e ON e.id=t.email_id
       JOIN employees emp ON emp.id=t.employee_id
       JOIN extraction_runs run ON run.id=t.extraction_run_id
       LEFT JOIN clients c ON c.id=t.client_id
       LEFT JOIN categories k ON k.id=t.category_id
       LEFT JOIN email_attachments att ON att.email_id=t.email_id
         AND t.source_ref LIKE 'att:%' AND att.part_id=split_part(t.source_ref,':',2)
       WHERE t.status='needs_review'
         AND ($1::text IS NULL OR EXISTS (SELECT 1 FROM review_reasons r
               WHERE r.entry_id=t.id AND r.resolved_at IS NULL AND r.code=$1))
         AND ($2::bigint IS NULL OR (t.created_at,t.id) > (timestamptz 'epoch' + $2::bigint * interval '1 microsecond',$3::uuid))
       ORDER BY t.created_at,t.id LIMIT $4`,
      [query.reason ?? null, cursor?.createdUs ?? null, cursor?.id ?? null, query.limit + 1],
    ),
  ]);
  const page = rows.rows.slice(0, query.limit);
  const names = await candidateNames(pool, page);
  const sameName = await sameNameCounts(pool, page);
  const reasonCounts = Object.fromEntries(REVIEW_REASONS.map((code) => [code, 0])) as Record<string, number>;
  for (const row of counts.rows) reasonCounts[row.code] = row.count;
  const total = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM time_entries WHERE status='needs_review'",
  );
  const last = page.at(-1);
  return {
    total: total.rows[0]!.count,
    counts: reasonCounts,
    nextCursor:
      rows.rows.length > query.limit && last ? encodeCursor({ createdUs: last.created_us, id: last.id }) : null,
    items: page.map((row) => ({
      id: row.id,
      version: row.version,
      description: row.description,
      clientNameRaw: row.client_name_raw,
      suggestion: {
        clientId: row.client_id,
        clientName: row.client_name,
        categoryId: row.category_id,
        categoryName: row.category_name,
        minutes: row.minutes,
        workDate: row.work_date,
        workDateInferred: row.work_date_inferred,
      },
      confidence: {
        overall: num(row.confidence_overall),
        client: num(row.confidence_client),
        category: num(row.confidence_category),
        hours: num(row.confidence_hours),
      },
      reasons: row.reasons.map((reason) => ({
        code: reason.code,
        clientCandidates: liveCandidates(
          ((reason.details?.clientCandidates as Array<{ clientId: string; score: number }>) ?? []).map((candidate) => {
            const live = names.clients.get(candidate.clientId);
            return { clientId: live?.id ?? candidate.clientId, score: candidate.score, name: live?.name ?? null };
          }),
          (candidate) => candidate.clientId,
        ),
        categoryCandidates: liveCandidates(
          ((reason.details?.categoryCandidates as string[]) ?? []).map((id) => {
            const live = names.categories.get(id);
            return { categoryId: live?.id ?? id, name: live?.name ?? null };
          }),
          (candidate) => candidate.categoryId,
        ),
      })),
      sameNamePending: row.client_name_raw ? (sameName.get(normalizeClientName(row.client_name_raw)) ?? 1) - 1 : 0,
      source: {
        emailId: row.email_id,
        gmailMessageId: row.gmail_message_id,
        sentAt: row.sent_at,
        employeeId: row.employee_id,
        employeeName: row.employee_name,
        sourceRef: row.source_ref,
        attachmentFilename: row.attachment_filename,
        provider: row.run_provider,
        model: row.run_model,
        promptVersion: row.run_prompt_version,
      },
    })),
  };
}

type LiveRow = { stored_id: string; id: string; name: string };

/** Drops inactive candidates and the duplicates left when two candidates were merged. */
function liveCandidates<T extends { name: string | null }>(candidates: T[], key: (candidate: T) => string) {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (candidate.name === null || seen.has(key(candidate))) return false;
    seen.add(key(candidate));
    return true;
  });
}

async function candidateNames(pool: Pool, rows: Row[]) {
  const clientIds = new Set<string>();
  const categoryIds = new Set<string>();
  for (const row of rows) {
    for (const reason of row.reasons) {
      for (const candidate of (reason.details?.clientCandidates as Array<{ clientId: string }>) ?? []) {
        clientIds.add(candidate.clientId);
      }
      for (const id of (reason.details?.categoryCandidates as string[]) ?? []) categoryIds.add(id);
    }
  }
  // A candidate stored before a merge resolves to the surviving record (merges never chain).
  const [clients, categories] = await Promise.all([
    clientIds.size
      ? pool.query<LiveRow>(
          `SELECT c.id AS stored_id,live.id,live.canonical_name AS name FROM clients c
           JOIN clients live ON live.id=COALESCE(c.merged_into_id,c.id)
           WHERE c.id = ANY($1::uuid[]) AND live.active AND live.merged_into_id IS NULL`,
          [[...clientIds]],
        )
      : { rows: [] as LiveRow[] },
    categoryIds.size
      ? pool.query<LiveRow>(
          `SELECT c.id AS stored_id,live.id,live.name FROM categories c
           JOIN categories live ON live.id=COALESCE(c.merged_into_id,c.id)
           WHERE c.id = ANY($1::uuid[]) AND live.active AND live.merged_into_id IS NULL`,
          [[...categoryIds]],
        )
      : { rows: [] as LiveRow[] },
  ]);
  return {
    clients: new Map(clients.rows.map((row) => [row.stored_id, { id: row.id, name: row.name }])),
    categories: new Map(categories.rows.map((row) => [row.stored_id, { id: row.id, name: row.name }])),
  };
}

/** Pending entries per normalized raw client name, for the "apply to all N" bulk offer. */
async function sameNameCounts(pool: Pool, rows: Row[]) {
  const counts = new Map<string, number>();
  if (!rows.some((row) => row.client_name_raw)) return counts;
  const pending = await pool.query<{ client_name_raw: string }>(
    "SELECT client_name_raw FROM time_entries WHERE status='needs_review' AND client_name_raw IS NOT NULL",
  );
  for (const row of pending.rows) {
    const key = normalizeClientName(row.client_name_raw);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
