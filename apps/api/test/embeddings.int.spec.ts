import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  ensureAliasEmbeddings,
  nearestClients,
  neighboursFor,
  type Embedder,
  type EmbeddingModel,
} from '../src/ai/embeddings';
import type { AiGateway } from '../src/ai/ai-gateway';
import type { ExtractedLine } from '../src/extraction/types';
import { assistMatching, clientCandidates } from '../src/ingestion/ai-assist';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/**
 * Local embeddings widen the client candidates by meaning ("the cloth mill people" -> Gupta
 * Textiles). A fake embedder stands in for the Hugging Face sidecar: it places this run's clients
 * on separate axes and everything else on a third, so other tests' rows never interfere.
 */
integration('Local embeddings for client candidates on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const model: EmbeddingModel = { model: `fake-embed-${tag}`, dimensions: 3 };
  const ids = { textiles: randomUUID(), traders: randomUUID(), merged: randomUUID() };
  const names = {
    textiles: `Gupta Textiles ${tag}`,
    traders: `Mehta Traders ${tag}`,
    merged: `Old Textiles ${tag}`,
  };
  let pool: Pool;
  const embedded: string[] = [];

  const fake: Embedder = {
    info: () => Promise.resolve(model),
    embed: (texts) => {
      embedded.push(...texts);
      return Promise.resolve(
        texts.map((text) => {
          const lower = text.toLowerCase();
          if (lower === 'the cloth mill people') return [0.96, 0.28, 0];
          if (lower.includes(tag) && lower.includes('textile')) return [1, 0, 0];
          if (lower.includes(tag) && lower.includes('trader')) return [0, 1, 0];
          return [0, 0, 1];
        }),
      );
    },
  };

  const addClient = async (id: string, name: string) => {
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [id, name]);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), id, name, name.toLowerCase()],
    );
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await addClient(ids.textiles, names.textiles);
    await addClient(ids.traders, names.traders);
    await addClient(ids.merged, names.merged);
    await pool.query('UPDATE clients SET active=false,merged_into_id=$1 WHERE id=$2', [ids.textiles, ids.merged]);
  });

  afterAll(async () => {
    if (!pool) return;
    const all = Object.values(ids);
    await pool.query('DELETE FROM text_embeddings WHERE embedding_model=$1', [model.model]);
    await pool.query('DELETE FROM embedding_models WHERE model_key=$1', [model.model]);
    await pool.query('UPDATE clients SET merged_into_id=NULL WHERE id = ANY($1::uuid[])', [all]);
    await pool.query('DELETE FROM client_aliases WHERE client_id = ANY($1::uuid[])', [all]);
    await pool.query('DELETE FROM clients WHERE id = ANY($1::uuid[])', [all]);
    await pool.end();
  });

  test('aliases of active clients are embedded once; merged clients are skipped', async () => {
    const added = await ensureAliasEmbeddings(pool, fake, model);
    expect(added).toBeGreaterThanOrEqual(2);
    expect(embedded).toEqual(expect.arrayContaining([names.textiles, names.traders]));
    expect(embedded).not.toContain(names.merged);
    const stored = await pool.query<{ client_id: string; dims: number }>(
      `SELECT a.client_id,e.dimensions AS dims FROM text_embeddings e JOIN client_aliases a ON a.id=e.client_alias_id
       WHERE e.embedding_model=$1 AND a.client_id = ANY($2::uuid[])`,
      [model.model, Object.values(ids)],
    );
    expect(stored.rows.map((row) => row.client_id).sort()).toEqual([ids.textiles, ids.traders].sort());
    const active = await pool.query('SELECT active FROM embedding_models WHERE model_key=$1', [model.model]);
    expect(active.rows).toEqual([{ active: true }]);

    embedded.length = 0;
    await expect(ensureAliasEmbeddings(pool, fake, model)).resolves.toBe(0);
    expect(embedded).not.toContain(names.textiles);
  });

  test('the nearest client by meaning is found above the similarity floor, unrelated ones are not', async () => {
    const near = await nearestClients(pool, model, [0.96, 0.28, 0]);
    expect(near[0]).toMatchObject({ id: ids.textiles, name: names.textiles });
    expect(near[0]!.similarity).toBeCloseTo(0.96, 2);
    expect(near.map((row) => row.id)).not.toContain(ids.traders); // similarity 0.28, below the floor
  });

  test('a meaning-only neighbour joins the candidates that spelling alone would not find', async () => {
    const spellingOnly = await clientCandidates(pool, 'the cloth mill people');
    expect(spellingOnly.map((c) => c.id)).not.toContain(ids.textiles);

    const neighbours = await neighboursFor(pool, fake, ['the cloth mill people']);
    const withMeaning = await clientCandidates(pool, 'the cloth mill people', neighbours.get('the cloth mill people'));
    expect(withMeaning.map((c) => c.id)).toContain(ids.textiles);
    expect(withMeaning.length).toBeLessThanOrEqual(8);
  });

  test('an AI pick found only by meaning stays below the threshold; a spelling match keeps the normal cap', async () => {
    const line = (clientRaw: string): ExtractedLine => ({
      sourceRef: 'body',
      clientRaw,
      categoryRaw: 'GST',
      description: 'GST work',
      minutes: 60,
      workDate: null,
      dateInvalid: false,
    });
    // The model picks the candidate whose name matches, with high confidence, for every item.
    const gateway = {
      call: (spec: { task: string; input: string }) => {
        if (spec.task !== 'client_matching') return Promise.resolve({ status: 'unavailable' });
        const matches = [...spec.input.matchAll(/^(R\d+): written "([^"]+)"/gm)].map(([, ref]) => {
          const block = spec.input.split(`${ref}: `)[1]!.split(/\nR\d+: /)[0]!;
          const wanted = block.includes('cloth') ? names.textiles : names.traders;
          const code = [...block.matchAll(/C(\d+): (.+)/g)].find(([, , name]) => name === wanted)?.[1];
          return { ref, choice: code ? `C${code}` : null, confidence: 0.98 };
        });
        return Promise.resolve({
          status: 'ok',
          data: { matches },
          providerType: 'fake',
          model: 'fake',
          promptVersion: 'test',
        });
      },
    } as unknown as AiGateway;
    const threshold = 0.85;
    const [byMeaning, bySpelling] = await assistMatching(
      pool,
      gateway,
      [line('the cloth mill people'), line(`Mehta ${tag}`)],
      threshold,
      [],
      () => undefined,
      fake,
    );
    expect(byMeaning!.clientHint).toEqual({ clientId: ids.textiles, confidence: threshold - 0.05 });
    expect(bySpelling!.clientHint).toEqual({ clientId: ids.traders, confidence: 0.9 });
  });

  test('without an embedder, or when it is down, there are simply no neighbours', async () => {
    await expect(neighboursFor(pool, undefined, ['the cloth mill people'])).resolves.toEqual(new Map());
    const down: Embedder = { info: () => Promise.resolve(null), embed: () => Promise.resolve(null) };
    await expect(neighboursFor(pool, down, ['the cloth mill people'])).resolves.toEqual(new Map());
  });
});
