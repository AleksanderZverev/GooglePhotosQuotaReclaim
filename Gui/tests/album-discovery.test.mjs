import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { clearAlbumsCache, listAllAlbums } from '../lib/rpc.mjs';

const tokens = { path: '/u/2/', at: 'test-at', fsid: 'test-session', bl: 'test-build' };
const row = (id, title, shared = false) => [id, { 72930366: [shared ? 4 : 1, title, null, 3] }];

// Exercise the real callRpc serialization and response parsing without Chrome or credentials.
function browser(pages) {
  const requests = [];
  return {
    requests,
    async evaluate(expression) {
      return runInNewContext(expression, {
        URLSearchParams,
        fetch: async (url, options) => {
          const query = new URL(url).searchParams;
          const envelope = JSON.parse(new URLSearchParams(options.body).get('f.req'));
          const data = JSON.parse(envelope[0][0][1]);
          requests.push({ rpc: query.get('rpcids'), sourcePath: query.get('source-path'), data });
          assert.ok(pages.length, 'Unexpected additional page request');
          const response = pages.shift();
          if (response instanceof Error) throw response;
          return { text: async () => JSON.stringify([['wrb.fr', 'Z5xsfc', JSON.stringify(response)]]) };
        },
      });
    },
  };
}

test('album discovery follows short and empty pages, deduplicates, and caches the complete list', async () => {
  clearAlbumsCache();
  const cdp = browser([
    [[row('album-a', 'First album')], 'page-two'],
    [[row('album-a', 'First album'), row('album-b', 'Later personal album'), row('album-c', 'Later shared album', true)], 'page-three'],
    [[], 'page-four'],
    [],
  ]);
  const albums = await listAllAlbums(cdp, tokens);
  assert.deepEqual(albums, [
    { albumId: 'album-a', title: 'First album', count: 3 },
    { albumId: 'album-b', title: 'Later personal album', count: 3 },
    { albumId: 'album-c', title: 'Later shared album', count: 3, isShared: true },
  ]);
  assert.deepEqual(cdp.requests.map(r => r.data[0]), [null, 'page-two', 'page-three', 'page-four']);
  for (const request of cdp.requests) {
    assert.equal(request.rpc, 'Z5xsfc');
    assert.equal(request.sourcePath, '/u/2/albums');
    assert.deepEqual(request.data.slice(1), [null, null, null, 1, null, null, 100, [2], 5]);
  }
  assert.strictEqual(await listAllAlbums(cdp, tokens), albums);
  assert.equal(cdp.requests.length, 4);
});

test('failed or malformed later pages and repeated tokens never cache a partial album list', async () => {
  for (const failure of [new Error('Network failed'), null, [null, null], [[], 42], [[], 'again']]) {
    clearAlbumsCache();
    const cdp = browser([[[row('album-a', 'First album')], 'again'], failure]);
    await assert.rejects(listAllAlbums(cdp, tokens));
    const retry = browser([[[row('album-b', 'Recovered album')], null]]);
    const albums = await listAllAlbums(retry, { ...tokens, path: '/_/PhotosUi/' });
    assert.deepEqual(albums.map(a => a.albumId), ['album-b']);
    assert.equal(retry.requests[0].sourcePath, '/albums');
    assert.equal(retry.requests[0].data[0], null);
  }
  clearAlbumsCache();
});
