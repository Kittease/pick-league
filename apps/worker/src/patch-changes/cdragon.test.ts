import { expect, test } from 'bun:test';
import { createCdragonClient, parseContentVersion } from './cdragon.ts';

test('parseContentVersion: the build is the version without its branch', () => {
  expect(parseContentVersion('16.23.8418428+branch.releases-16-23.content.release')).toEqual({
    version: '16.23.8418428+branch.releases-16-23.content.release',
    patch: '16.23',
    build: '16.23.8418428',
    buildNumber: 8418428,
  });
  expect(parseContentVersion('main')).toBeNull();
});

function fakeFetch(responses: (Response | Error)[]) {
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  };
  return { urls, fetch };
}

test('a missing folder is null; a server error or a network error is retried', async () => {
  const f = fakeFetch([
    new Response('', { status: 404 }),
    new Response('', { status: 503 }),
    new Error('reset'),
    Response.json({ version: '16.23.8418428+branch' }),
  ]);
  const client = createCdragonClient({
    fetch: f.fetch,
    retryDelayMs: 0,
    baseUrl: 'http://cd',
    cacheKey: () => 'k',
  });
  expect(await client.contentVersion('16.24')).toBeNull();
  expect((await client.contentVersion('latest'))?.build).toBe('16.23.8418428');
  expect(f.urls).toEqual([
    'http://cd/16.24/content-metadata.json?v=k',
    'http://cd/latest/content-metadata.json',
    'http://cd/latest/content-metadata.json',
    'http://cd/latest/content-metadata.json',
  ]);
});

test('gives up after its tries; a client error is not retried', async () => {
  const f = fakeFetch([new Error('a'), new Error('b'), new Error('c')]);
  const client = createCdragonClient({ fetch: f.fetch, retryDelayMs: 0, baseUrl: 'http://cd' });
  await expect(client.championFile('16.23', 'ezreal')).rejects.toThrow('c');
  expect(f.urls[0]).toStartWith('http://cd/16.23/game/data/characters/ezreal/ezreal.bin.json?v=');
  expect(new Set(f.urls).size).toBe(1);

  const g = fakeFetch([new Response('', { status: 403 })]);
  const other = createCdragonClient({ fetch: g.fetch, retryDelayMs: 0, baseUrl: 'http://cd' });
  await expect(other.itemsFile('16.23')).rejects.toThrow('403');
  expect(g.urls).toHaveLength(1);
});

test('a patch folder is read past the CDN cache: no two requests share a URL', async () => {
  const f = fakeFetch([
    Response.json({ version: '16.24.8451217+branch' }),
    Response.json({ version: '16.24.8469498+branch' }),
    Response.json({}),
    Response.json({}),
    Response.json({ version: '16.24.8469498+branch' }),
  ]);
  const client = createCdragonClient({ fetch: f.fetch, baseUrl: 'http://cd' });
  // The CDN would give the first answer again for a year to the same URL.
  expect((await client.contentVersion('16.24'))?.build).toBe('16.24.8451217');
  expect((await client.contentVersion('16.24'))?.build).toBe('16.24.8469498');
  await client.championFile('16.24', 'ezreal');
  await client.itemsFile('16.24');
  await client.contentVersion('latest');

  expect(f.urls.map((u) => u.split('?')[0])).toEqual([
    'http://cd/16.24/content-metadata.json',
    'http://cd/16.24/content-metadata.json',
    'http://cd/16.24/game/data/characters/ezreal/ezreal.bin.json',
    'http://cd/16.24/game/items.cdtb.bin.json',
    'http://cd/latest/content-metadata.json',
  ]);
  const queries = f.urls.slice(0, 4).map((u) => u.split('?')[1]);
  expect(queries.every((q) => q?.startsWith('v='))).toBe(true);
  expect(new Set(queries).size).toBe(4);
  expect(f.urls[4]).toBe('http://cd/latest/content-metadata.json');
});

test('a stopped read rejects at once, without the remaining tries', async () => {
  const f = fakeFetch([
    Response.json({ version: '16.23.8418428+branch' }),
    Response.json({ version: '16.23.8418428+branch' }),
    Response.json({ version: '16.23.8418428+branch' }),
  ]);
  const client = createCdragonClient({ fetch: f.fetch, retryDelayMs: 0, baseUrl: 'http://cd' });
  const stopped = new AbortController();
  stopped.abort();
  await expect(client.contentVersion('latest', stopped.signal)).rejects.toThrow();
  expect(f.urls.length).toBeLessThanOrEqual(1);

  // Stopped while the first request is out: its failure is not retried.
  const stopping = new AbortController();
  let calls = 0;
  const other = createCdragonClient({
    fetch: async (_url, init) => {
      calls++;
      stopping.abort();
      throw init.signal.reason;
    },
    retryDelayMs: 0,
    baseUrl: 'http://cd',
  });
  await expect(other.itemsFile('16.23', stopping.signal)).rejects.toThrow();
  expect(calls).toBe(1);
});
