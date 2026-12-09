import { SidecarEmbedder } from './embeddings';

type Call = { url: string; init: RequestInit };

function fakeFetch(...responses: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift()!;
    if (next instanceof Error) throw next;
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const info = { status: 200, body: { model: 'BAAI/bge-small-en-v1.5', dimensions: 2 } };

describe('Sidecar embedding client', () => {
  test('without a URL, or with plain http to another machine, it is off and calls nothing', async () => {
    for (const url of [undefined, '', 'http://10.0.0.5:8100', 'not a url']) {
      const { impl, calls } = fakeFetch();
      const embedder = new SidecarEmbedder(url, impl);
      await expect(embedder.info()).resolves.toBeNull();
      await expect(embedder.embed(['Sharma'])).resolves.toBeNull();
      expect(calls).toHaveLength(0);
    }
  });

  test('reads the model once, then embeds texts on this machine', async () => {
    const { impl, calls } = fakeFetch(info, {
      status: 200,
      body: { vectors: [[0.6, 0.8]] },
    });
    const embedder = new SidecarEmbedder('http://127.0.0.1:8100/', impl);
    await expect(embedder.info()).resolves.toEqual({ model: 'BAAI/bge-small-en-v1.5', dimensions: 2 });
    await expect(embedder.info()).resolves.toEqual({ model: 'BAAI/bge-small-en-v1.5', dimensions: 2 });
    await expect(embedder.embed(['Sharma & Sons'])).resolves.toEqual([[0.6, 0.8]]);
    expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:8100/embed/info', 'http://127.0.0.1:8100/embed']);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ texts: ['Sharma & Sons'] });
  });

  test('a wrong count, wrong dimensions, an error status or a network failure give null, never a throw', async () => {
    const cases = [
      { status: 200, body: { vectors: [] } },
      { status: 200, body: { vectors: [[1, 2, 3]] } },
      { status: 200, body: { vectors: [['x', 1]] } },
      { status: 500, body: { detail: 'boom' } },
      new Error('connection refused'),
    ];
    for (const failure of cases) {
      const { impl } = fakeFetch(info, failure);
      const embedder = new SidecarEmbedder('http://localhost:8100', impl);
      await embedder.info();
      await expect(embedder.embed(['Mehta'])).resolves.toBeNull();
    }
    const down = new SidecarEmbedder('http://localhost:8100', fakeFetch(new Error('refused')).impl);
    await expect(down.info()).resolves.toBeNull();
  });
});
