import type { PoolClient } from 'pg';
import { matchClient } from '../ingestion/matching';

export type Named = { id: string; name: string };
export type EntityField = 'client' | 'employee' | 'category';
export type Resolution = { status: 'resolved'; entity: Named } | { status: 'clarify'; options: Named[] };

const canon = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
/** "audits" -> "audit", so a plural in a question still finds the category. */
const singular = (text: string) => text.replace(/\b([a-z]{3,})s\b/g, '$1');

/**
 * Clients use the ingestion matcher (aliases, compact form, trigram similarity), so a name means
 * the same thing in a question as in a timesheet. Anything short of one clear match asks.
 */
async function resolveClient(db: PoolClient, term: string): Promise<Resolution> {
  const match = await matchClient(db, term);
  // Ingestion may take a fuzzy match because review follows; an answer may not, so a fuzzy
  // match stands only when no other client is close.
  const certain = match.clientId && (match.outcome !== 'fuzzy' || match.candidates.length <= 1);
  const ids = certain ? [match.clientId!] : match.candidates.map((candidate) => candidate.clientId);
  const named = await namesFor(db, 'clients', ids);
  if (certain && named[0]) return { status: 'resolved', entity: named[0] };
  return { status: 'clarify', options: named };
}

/** Employees: exact name, then one whole word of a name ("Riya"), then trigram similarity. */
async function resolveEmployee(db: PoolClient, term: string): Promise<Resolution> {
  const wanted = canon(term);
  if (!wanted) return { status: 'clarify', options: [] };
  const rows = (await db.query<Named>('SELECT id,name FROM employees ORDER BY active DESC,name')).rows;
  const exact = rows.filter((row) => canon(row.name) === wanted);
  if (exact.length === 1) return { status: 'resolved', entity: exact[0]! };
  if (exact.length > 1) return { status: 'clarify', options: exact };
  const byWord = rows.filter((row) => ` ${canon(row.name)} `.includes(` ${wanted} `));
  if (byWord.length === 1) return { status: 'resolved', entity: byWord[0]! };
  if (byWord.length > 1) return { status: 'clarify', options: byWord.slice(0, 5) };
  const similar = await db.query<Named>(
    `SELECT id,name FROM employees WHERE similarity(lower(name),$1) >= 0.3
     ORDER BY similarity(lower(name),$1) DESC,name LIMIT 3`,
    [wanted],
  );
  return { status: 'clarify', options: similar.rows };
}

/** Categories: name, a word-aligned part of a name ("tax filing"), an example phrase, then trigram. */
async function resolveCategory(db: PoolClient, term: string): Promise<Resolution> {
  const wanted = singular(canon(term));
  if (!wanted) return { status: 'clarify', options: [] };
  const rows = (
    await db.query<Named & { example_phrases: unknown }>(
      `SELECT id,name,example_phrases FROM categories WHERE active=true AND merged_into_id IS NULL ORDER BY sort_order,name`,
    )
  ).rows;
  const pick = (matches: typeof rows): Resolution | null => {
    const unique = matches.map(({ id, name }) => ({ id, name }));
    if (unique.length === 1) return { status: 'resolved', entity: unique[0]! };
    if (unique.length > 1) return { status: 'clarify', options: unique.slice(0, 5) };
    return null;
  };
  const names = rows.map((row) => ({ row, text: singular(canon(row.name)) }));
  const found =
    pick(names.filter(({ text }) => text === wanted).map(({ row }) => row)) ??
    pick(names.filter(({ text }) => ` ${text} `.includes(` ${wanted} `)).map(({ row }) => row)) ??
    pick(
      rows.filter(
        (row) =>
          Array.isArray(row.example_phrases) &&
          row.example_phrases.some((phrase) => typeof phrase === 'string' && singular(canon(phrase)) === wanted),
      ),
    );
  if (found) return found;
  const similar = await db.query<Named>(
    `SELECT id,name FROM categories WHERE active=true AND merged_into_id IS NULL AND similarity(lower(name),$1) >= 0.3
     ORDER BY similarity(lower(name),$1) DESC,name LIMIT 3`,
    [wanted],
  );
  return { status: 'clarify', options: similar.rows };
}

export function resolveEntity(db: PoolClient, field: EntityField, term: string) {
  if (field === 'client') return resolveClient(db, term);
  if (field === 'employee') return resolveEmployee(db, term);
  return resolveCategory(db, term);
}

const TABLES = { client: 'clients', employee: 'employees', category: 'categories' } as const;

/** A choice the person made from a clarification; merged records resolve to the survivor. */
export async function chosenEntity(db: PoolClient, field: EntityField, id: string): Promise<Named | null> {
  const column = field === 'client' ? 'canonical_name' : 'name';
  if (field === 'employee') {
    const row = await db.query<Named>('SELECT id,name FROM employees WHERE id=$1', [id]);
    return row.rows[0] ?? null;
  }
  const row = await db.query<Named>(
    `SELECT t.id,t.${column} AS name FROM ${TABLES[field]} s JOIN ${TABLES[field]} t ON t.id=COALESCE(s.merged_into_id,s.id)
     WHERE s.id=$1`,
    [id],
  );
  return row.rows[0] ?? null;
}

async function namesFor(db: PoolClient, table: 'clients', ids: string[]): Promise<Named[]> {
  if (!ids.length) return [];
  const rows = await db.query<Named>(`SELECT id,canonical_name AS name FROM ${table} WHERE id = ANY($1::uuid[])`, [
    ids,
  ]);
  return ids.map((id) => rows.rows.find((row) => row.id === id)).filter((row): row is Named => Boolean(row));
}
