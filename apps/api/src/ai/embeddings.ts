import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { validBaseUrl } from './connections';

/**
 * Text embeddings from the local AI sidecar (`services/ai-sidecar`, a Hugging Face model on our own
 * server). They only widen the list of client candidates the AI may choose from; they never
 * confirm anything. When the sidecar is not configured or not reachable, matching works as before.
 */
export type EmbeddingModel = { model: string; dimensions: number };
export type Named = { id: string; name: string };

export interface Embedder {
  info(): Promise<EmbeddingModel | null>;
  embed(texts: string[]): Promise<number[][] | null>;
}

/** A neighbour must be at least this similar (cosine, unit vectors) to be offered as a candidate. */
/**
 * bge-small-en-v1.5 on real client names: the right client ranks first at ~0.6-0.8, unrelated ones
 * score ~0.5-0.6. Close, so a client found only this way is a suggestion and never auto-confirmed.
 */
export const MIN_SIMILARITY = 0.6;
export const MAX_NEIGHBOURS = 3;
const BATCH = 128;
const BACKFILL_LIMIT = 1000;
const TIMEOUT_MS = 10_000;

@Injectable()
export class SidecarEmbedder implements Embedder {
  private readonly base: string | null;
  private model: EmbeddingModel | null = null;

  constructor(
    url: string | undefined = process.env.EMBEDDING_SERVICE_URL,
    private readonly fetchImpl = fetch,
  ) {
    let base: string | null = null;
    try {
      base = validBaseUrl(url); // http only on this machine; anything remote must be https
    } catch {
      base = null;
    }
    this.base = base;
  }

  async info(): Promise<EmbeddingModel | null> {
    if (!this.base) return null;
    if (this.model) return this.model;
    const body = await this.request<{ model?: unknown; dimensions?: unknown }>('/embed/info');
    if (typeof body?.model !== 'string' || !Number.isInteger(body.dimensions)) return null;
    this.model = { model: body.model, dimensions: body.dimensions as number };
    return this.model;
  }

  async embed(texts: string[]): Promise<number[][] | null> {
    if (!this.base || !texts.length) return texts.length ? null : [];
    const body = await this.request<{ vectors?: unknown }>('/embed', { texts });
    const vectors = body?.vectors;
    if (!Array.isArray(vectors) || vectors.length !== texts.length) return null;
    const dims = this.model?.dimensions;
    const ok = vectors.every(
      (v) => Array.isArray(v) && (!dims || v.length === dims) && v.every((x) => typeof x === 'number'),
    );
    return ok ? (vectors as number[][]) : null;
  }

  /** Never throws and never reports the texts: the caller falls back to spelling-based matching. */
  private async request<T>(path: string, payload?: object): Promise<T | null> {
    try {
      const response = await this.fetchImpl(`${this.base}${path}`, {
        method: payload ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return (await response.json()) as T;
    } catch {
      return null;
    }
  }
}

const literal = (vector: number[]) => `[${vector.join(',')}]`;

/**
 * Embeds client aliases that have no vector for the current model yet (new clients, admin and
 * learned aliases), so the table catches up on each run without a separate job.
 */
export async function ensureAliasEmbeddings(db: Pool | PoolClient, embedder: Embedder, model: EmbeddingModel) {
  await db.query(
    `INSERT INTO embedding_models(model_key,dimensions,active) VALUES ($1,$2,true)
     ON CONFLICT (model_key) DO UPDATE SET active=true,updated_at=now()`,
    [model.model, model.dimensions],
  );
  const missing = await db.query<{ id: string; alias_text: string }>(
    `SELECT a.id,a.alias_text FROM client_aliases a JOIN clients c ON c.id=a.client_id
     WHERE c.active=true AND c.merged_into_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM text_embeddings e WHERE e.client_alias_id=a.id AND e.embedding_model=$1)
     ORDER BY a.created_at LIMIT ${BACKFILL_LIMIT}`,
    [model.model],
  );
  let added = 0;
  for (let start = 0; start < missing.rows.length; start += BATCH) {
    const batch = missing.rows.slice(start, start + BATCH);
    const vectors = await embedder.embed(batch.map((row) => row.alias_text));
    if (!vectors) break;
    for (const [index, row] of batch.entries()) {
      const result = await db.query(
        `INSERT INTO text_embeddings(id,client_alias_id,embedding_model,dimensions,embedding)
         VALUES ($1,$2,$3,$4,$5::vector) ON CONFLICT DO NOTHING`,
        [randomUUID(), row.id, model.model, model.dimensions, literal(vectors[index]!)],
      );
      added += result.rowCount ?? 0;
    }
  }
  return added;
}

/** Active clients whose aliases mean nearly the same as the vector, most similar first. */
export async function nearestClients(
  db: Pool | PoolClient,
  model: EmbeddingModel,
  vector: number[],
  limit = MAX_NEIGHBOURS,
  minSimilarity = MIN_SIMILARITY,
): Promise<Array<Named & { similarity: number }>> {
  const rows = await db.query<{ id: string; name: string; similarity: number }>(
    `SELECT c.id,c.canonical_name AS name,(1-(e.embedding <=> $1::vector))::float8 AS similarity
     FROM text_embeddings e JOIN client_aliases a ON a.id=e.client_alias_id JOIN clients c ON c.id=a.client_id
     WHERE e.embedding_model=$2 AND e.dimensions=$3 AND c.active=true AND c.merged_into_id IS NULL
     ORDER BY e.embedding <=> $1::vector LIMIT 20`,
    [literal(vector), model.model, model.dimensions],
  );
  const best = new Map<string, Named & { similarity: number }>();
  for (const row of rows.rows) {
    if (row.similarity < minSimilarity || best.has(row.id)) continue;
    best.set(row.id, row);
    if (best.size >= limit) break;
  }
  return [...best.values()];
}

/** Neighbours for each written name, keyed by the name; empty when embeddings are unavailable. */
export async function neighboursFor(
  db: Pool | PoolClient,
  embedder: Embedder | undefined,
  names: string[],
): Promise<Map<string, Named[]>> {
  const result = new Map<string, Named[]>();
  if (!embedder || !names.length) return result;
  const model = await embedder.info();
  if (!model) return result;
  await ensureAliasEmbeddings(db, embedder, model);
  const vectors = await embedder.embed(names);
  if (!vectors) return result;
  for (const [index, name] of names.entries()) {
    const near = await nearestClients(db, model, vectors[index]!);
    result.set(
      name,
      near.map(({ id, name: clientName }) => ({ id, name: clientName })),
    );
  }
  return result;
}
