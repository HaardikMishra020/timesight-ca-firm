import type { PoolClient } from 'pg';
import { normalizeClientName } from '../domain/client-name';

/** Trigram similarity floor for suggestions (pg_trgm's default `%` threshold). */
export const SUGGESTION_FLOOR = 0.3;
/** Minimum similarity for a fuzzy match to be proposed as the client. */
export const FUZZY_ACCEPT = 0.6;
/** A runner-up this close to the best candidate makes the match ambiguous. */
export const AMBIGUITY_MARGIN = 0.1;

export type Candidate = { clientId: string; score: number };
export type ClientMatch = {
  clientId: string | null;
  confidence: number;
  /** `ai`: the model picked this client from the deterministic candidates (capped confidence). */
  outcome: 'exact' | 'compact' | 'fuzzy' | 'ambiguous' | 'unknown' | 'ai';
  /** Up to three closest active clients, best first; IDs and scores only. */
  candidates: Candidate[];
};

/** Decision over fuzzy candidates sorted best first. Pure, so boundaries are unit tested. */
export function decideFuzzy(candidates: Candidate[]): ClientMatch {
  const [best, second] = candidates;
  if (!best || best.score < FUZZY_ACCEPT) return { clientId: null, confidence: 0, outcome: 'unknown', candidates };
  if (second && best.score - second.score < AMBIGUITY_MARGIN) {
    return { clientId: null, confidence: 0, outcome: 'ambiguous', candidates };
  }
  return { clientId: best.clientId, confidence: round(best.score), outcome: 'fuzzy', candidates };
}

/**
 * Client resolution order: exact normalized alias, the same name without spaces, then trigram
 * similarity over aliases of active, unmerged clients. Only an exact alias is fully confident; a
 * fuzzy match carries its similarity, so most go to review until an Admin confirms the alias.
 */
export async function matchClient(client: PoolClient, rawName: string): Promise<ClientMatch> {
  const normalized = normalizeClientName(rawName);
  if (!normalized) return { clientId: null, confidence: 0, outcome: 'unknown', candidates: [] };
  const exact = await client.query<{ client_id: string }>(
    `SELECT a.client_id FROM client_aliases a JOIN clients c ON c.id=a.client_id
     WHERE a.normalized_text=$1 AND c.active=true AND c.merged_into_id IS NULL`,
    [normalized],
  );
  if (exact.rows[0]) {
    return { clientId: exact.rows[0].client_id, confidence: 1, outcome: 'exact', candidates: [] };
  }
  const compact = await client.query<{ client_id: string }>(
    `SELECT DISTINCT a.client_id FROM client_aliases a JOIN clients c ON c.id=a.client_id
     WHERE replace(a.normalized_text,' ','')=$1 AND c.active=true AND c.merged_into_id IS NULL LIMIT 2`,
    [normalized.replace(/ /g, '')],
  );
  if (compact.rows.length === 1) {
    return { clientId: compact.rows[0]!.client_id, confidence: 0.95, outcome: 'compact', candidates: [] };
  }
  const fuzzy = await client.query<{ client_id: string; score: number }>(
    `SELECT a.client_id,max(similarity(a.normalized_text,$1))::float8 AS score
     FROM client_aliases a JOIN clients c ON c.id=a.client_id
     WHERE a.normalized_text % $1 AND c.active=true AND c.merged_into_id IS NULL
     GROUP BY a.client_id ORDER BY score DESC,a.client_id LIMIT 3`,
    [normalized],
  );
  const candidates = fuzzy.rows
    .filter((row) => row.score >= SUGGESTION_FLOOR)
    .map((row) => ({ clientId: row.client_id, score: round(row.score) }));
  if (compact.rows.length > 1) return { clientId: null, confidence: 0, outcome: 'ambiguous', candidates };
  return decideFuzzy(candidates);
}

export type CategoryRow = { id: string; name: string; examplePhrases: string[] };
export type CategoryMatch = {
  categoryId: string | null;
  confidence: number;
  outcome: 'stated' | 'phrase' | 'learned' | 'keyword' | 'ambiguous' | 'none';
  candidates: string[];
};

export const OTHER_CATEGORY = 'Other / Uncategorized';
const NONE: CategoryMatch = { categoryId: null, confidence: 0, outcome: 'none', candidates: [] };

/** Fallback for firms that have not seeded descriptions and phrases yet. */
const CATEGORY_KEYWORDS: Array<[RegExp, string]> = [
  [/gstr|\bgst\b|\bitc\b/i, 'GST'],
  [/\bitr\b|income tax/i, 'Income Tax Filing'],
  [/audit/i, 'Audit'],
];

const canon = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

function containsPhrase(text: string, phrase: string) {
  const needle = canon(phrase);
  return needle.length > 0 && ` ${text} `.includes(` ${needle} `);
}

/**
 * Rule-based classification: an explicitly stated category (whole name or one part of a name such
 * as "TDS" in "TDS / TCS"), then example phrases. Phrases from two categories are ambiguous.
 */
export function classifyByRules(
  line: { categoryRaw: string | null; description: string },
  categories: CategoryRow[],
): CategoryMatch {
  const stated = line.categoryRaw ? canon(line.categoryRaw) : '';
  if (stated) {
    const named = categories.find(
      (category) => canon(category.name) === stated || category.name.split('/').some((part) => canon(part) === stated),
    );
    if (named) {
      // "Other" is a catch-all: stating it is not confidence that the work belongs nowhere else.
      const confidence = named.name === OTHER_CATEGORY ? 0.5 : 0.98;
      return { categoryId: named.id, confidence, outcome: 'stated', candidates: [] };
    }
  }
  const text = canon(`${line.categoryRaw ?? ''} ${line.description}`);
  const matched = categories.filter((category) =>
    category.examplePhrases.some((phrase) => containsPhrase(text, phrase)),
  );
  if (matched.length === 1) return { categoryId: matched[0]!.id, confidence: 0.9, outcome: 'phrase', candidates: [] };
  if (matched.length > 1) {
    return {
      categoryId: null,
      confidence: 0,
      outcome: 'ambiguous',
      candidates: matched.map((category) => category.id),
    };
  }
  return NONE;
}

export async function loadCategories(client: PoolClient): Promise<CategoryRow[]> {
  const result = await client.query<{ id: string; name: string; example_phrases: unknown }>(
    `SELECT id,name,example_phrases FROM categories WHERE active=true AND merged_into_id IS NULL ORDER BY sort_order,name`,
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    examplePhrases: Array.isArray(row.example_phrases)
      ? row.example_phrases.filter((phrase): phrase is string => typeof phrase === 'string')
      : [],
  }));
}

/** Rules, then the nearest Admin-confirmed examples, then keyword fallback. */
export async function matchCategory(
  client: PoolClient,
  line: { categoryRaw: string | null; description: string },
  categories: CategoryRow[],
): Promise<CategoryMatch> {
  const ruled = classifyByRules(line, categories);
  if (ruled.categoryId) return ruled;
  const description = line.description.trim();
  if (description) {
    const learned = await client.query<{ category_id: string; score: number }>(
      `SELECT le.category_id,max(similarity(le.description_text,$1))::float8 AS score
       FROM learning_examples le JOIN categories c ON c.id=le.category_id
       WHERE le.active=true AND c.active=true AND c.merged_into_id IS NULL AND le.description_text % $1
       GROUP BY le.category_id ORDER BY score DESC,le.category_id LIMIT 2`,
      [description],
    );
    const [best, second] = learned.rows;
    if (best && best.score >= 0.5 && (!second || best.score - second.score >= AMBIGUITY_MARGIN)) {
      return {
        categoryId: best.category_id,
        confidence: round(Math.min(0.95, best.score)),
        outcome: 'learned',
        candidates: [],
      };
    }
  }
  if (ruled.outcome === 'ambiguous') return ruled;
  const text = `${line.categoryRaw ?? ''} ${line.description}`;
  const name = CATEGORY_KEYWORDS.find(([pattern]) => pattern.test(text))?.[1];
  const keyword = name ? categories.find((category) => category.name === name) : undefined;
  return keyword ? { categoryId: keyword.id, confidence: 0.9, outcome: 'keyword', candidates: [] } : NONE;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
