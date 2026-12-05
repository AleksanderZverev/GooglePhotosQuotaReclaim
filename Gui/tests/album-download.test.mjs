import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';
import { downloadOriginal, DownloadBudgetError } from '../lib/download.mjs';
import * as batch from '../lib/batch.mjs';
import * as scanFilters from '../lib/scanFilters.mjs';
import { resetMigration } from '../lib/reset.mjs';

const url = 'https://photos.google.com/download?token=test';
const mediaUrl = 'https://lh3.googleusercontent.com/original';

function mockCdp() {
  return {
    cookiesFor: [],
    async evaluate(expression) {
      assert.match(expression, /pLFTfd/);
      return JSON.stringify([['wrb.fr', 'pLFTfd', JSON.stringify([[url]])]]);
    },
    async send(method, { urls }) {
      assert.equal(method, 'Network.getCookies');
      this.cookiesFor.push(...urls);
      return { cookies: urls[0] === url ? [{ name: 'test', value: 'session' }] : [] };
    },
  };
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gphotos-download-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('downloads preserve bytes, separate equal original filenames and scope cookies per redirect', async t => {
  const dir = await tempDir(t);
  const cdp = mockCdp();
  const bytes = Buffer.from([255, 216, 0, 0, 255, 217]);
  const fetchFile = async (target, options) => {
    assert.equal(options.redirect, 'manual');
    if (target.href === url) {
      assert.equal(options.headers.cookie, 'test=session');
      return Response.redirect(mediaUrl);
    }
    assert.equal(target.href, mediaUrl);
    assert.equal(options.headers.cookie, undefined);
    return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.length) } });
  };
  const first = await downloadOriginal(cdp, { path: '/u/1/' }, { mediaKey: 'item1', filename: 'IMG.jpg' }, dir, fetchFile);
  const second = await downloadOriginal(cdp, { path: '/u/1/' }, { mediaKey: 'item2', filename: 'IMG.jpg' }, dir, fetchFile);
  assert.notEqual(path.basename(first), path.basename(second));
  assert.deepEqual(await fs.readFile(first), bytes);
  assert.deepEqual(await fs.readFile(second), bytes);
  assert.deepEqual(cdp.cookiesFor, [url, mediaUrl, url, mediaUrl]);
});

test('incomplete media and non-Google redirects leave nothing to match', async t => {
  const dir = await tempDir(t);
  const cdp = mockCdp();
  const item = { mediaKey: 'item', filename: 'clip.mp4' };
  await assert.rejects(downloadOriginal(cdp, { path: '/' }, item, dir, async () =>
    new Response('partial', { headers: { 'content-type': 'video/mp4', 'content-length': '100' } })), /incomplete/);
  await assert.rejects(downloadOriginal(cdp, { path: '/' }, item, dir, async () =>
    Response.redirect('https://example.net/original')), /outside the supported download hosts/);
  assert.deepEqual(await fs.readdir(path.join(dir, 'automatic')), []);
  assert.deepEqual(cdp.cookiesFor, [url, url]);
});

test('byte cap is enforced even when Google does not send Content-Length', async t => {
  const dir = await tempDir(t);
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(Uint8Array.of(1, 2));
    controller.enqueue(Uint8Array.of(3, 4));
    controller.close();
  } });
  await assert.rejects(downloadOriginal(mockCdp(), { path: '/' }, { mediaKey: 'item', filename: 'clip.mp4' }, dir,
    async () => new Response(body, { headers: { 'content-type': 'video/mp4' } }), 3), DownloadBudgetError);
  assert.deepEqual(await fs.readdir(path.join(dir, 'automatic')), []);
});

test('reset preserves recovery files until verification and restoration, then removes only automatic downloads', async t => {
  const dir = await tempDir(t);
  const source = { mediaKey: 'batch-item', filename: 'clip.mp4', trashedAt: 'now', albums: [{ albumId: 'trip' }] };
  source.downloadedAs = await downloadOriginal(mockCdp(), { path: '/' }, source, dir,
    async () => new Response('media', { headers: { 'content-type': 'video/mp4' } }));
  const manual = path.join(dir, 'manual.jpg');
  await fs.writeFile(manual, 'keep');
  const manifest = path.join(dir, 'manifest.json');
  const save = () => fs.writeFile(manifest, JSON.stringify([source, { mediaKey: 'manual', downloadedAs: manual }]));
  await save();
  assert.throws(() => resetMigration(manifest, dir, { removeDownloads: true }), /Reset blocked/);
  source.verified = true;
  await save();
  assert.throws(() => resetMigration(manifest, dir), /Reset blocked/);
  assert.equal(await fs.readFile(source.downloadedAs, 'utf8'), 'media');
  source.albumsRestored = true;
  await save();
  assert.equal(resetMigration(manifest, dir, { removeDownloads: true }), 1);
  assert.equal(await fs.readFile(manual, 'utf8'), 'keep');
  await assert.rejects(fs.stat(manifest), { code: 'ENOENT' });
  await assert.rejects(fs.stat(source.downloadedAs), { code: 'ENOENT' });
});

test('force reset of unfinished migration deletes automatic files only when cleanup is selected', async t => {
  const dir = await tempDir(t);
  const source = { mediaKey: 'unfinished', filename: 'clip.mp4', trashedAt: 'now' };
  source.downloadedAs = await downloadOriginal(mockCdp(), { path: '/' }, source, dir,
    async () => new Response('media', { headers: { 'content-type': 'video/mp4' } }));
  const manual = path.join(path.dirname(source.downloadedAs), 'manual.jpg');
  await fs.writeFile(manual, 'keep');
  const manifest = path.join(dir, 'manifest.json');
  const save = () => fs.writeFile(manifest, JSON.stringify([source, { mediaKey: 'manual', downloadedAs: manual }]));
  await save();
  assert.equal(resetMigration(manifest, dir, { force: true }), 0);
  await assert.rejects(fs.stat(manifest), { code: 'ENOENT' });
  assert.equal(await fs.readFile(source.downloadedAs, 'utf8'), 'media');

  await save();
  assert.equal(resetMigration(manifest, dir, { force: true, removeDownloads: true }), 1);
  await assert.rejects(fs.stat(source.downloadedAs), { code: 'ENOENT' });
  assert.equal(await fs.readFile(manual, 'utf8'), 'keep');
});

test('album download skips quota-free, out-of-scope and completed entries and retries failures', async () => {
  const manifest = ['first', 'retry', 'existing', 'free', 'outside', 'trashed'].map(mediaKey => ({
    mediaKey, filename: 'same.jpg', consumesQuota: mediaKey !== 'free',
  }));
  Object.assign(manifest[2], { downloaded: true, downloadedAs: '/existing' });
  manifest[5].trashedAt = 'now';
  const attempts = [];
  let stopped = false;
  let fail = true;
  const mocks = {
    'node:fs': { default: { statSync: () => ({ size: 2, isFile: () => true }) } },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': {
      getTokens: async () => ({}),
      enumerateAll: async (_, __, { albumId }) => (albumId === 'album-1'
        ? [['first'], ['retry'], ['existing']] : [['first'], ['free'], ['trashed']]),
    },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/batch.mjs': batch,
    '../lib/scanFilters.mjs': scanFilters,
    '../lib/download.mjs': { DownloadBudgetError, downloadOriginal: async (_, __, item) => {
      attempts.push(item.mediaKey);
      if (item.mediaKey === 'retry' && fail) throw new Error('transfer interrupted');
      return `/downloads/${item.mediaKey}.jpg`;
    } },
    '../lib/sse.mjs': { isStopRequested: () => stopped, log() {}, opStart() {}, opEnd() {} },
  };
  const mod = new SourceTextModule(await fs.readFile(new URL('../steps/downloadStep.mjs', import.meta.url), 'utf8'));
  await mod.link(name => new SyntheticModule(Object.keys(mocks[name]), function () {
    for (const [key, val] of Object.entries(mocks[name])) this.setExport(key, val);
  }));
  await mod.evaluate();
  const options = { albumIds: ['album-1', 'album-2'] };
  assert.equal((await mod.namespace.downloadAlbumsStep(options)).errors, 1);
  assert.deepEqual(attempts, ['first', 'retry']);
  assert.equal(manifest[0].downloadedAs, '/downloads/first.jpg');
  assert.equal(manifest[1].downloaded, undefined);
  stopped = true;
  assert.equal((await mod.namespace.downloadAlbumsStep(options)).stopped, true);
  fail = false;
  stopped = false;
  assert.equal((await mod.namespace.downloadAlbumsStep(options)).downloaded, 1);
  assert.deepEqual(attempts, ['first', 'retry', 'retry']);
});

test('whole-library batches include the archive and keep both caps across retries', async () => {
  const manifest = ['big', 'photo', 'archive', 'pending', 'free'].map(mediaKey => ({
    mediaKey, filename: `${mediaKey}.jpg`, sizeBytes: mediaKey === 'big' ? 100 : 0, consumesQuota: mediaKey !== 'free',
  }));
  const attempts = [];
  const mocks = {
    'node:fs': { default: { statSync: file => ({ size: file.includes('photo') ? 3 : 2, isFile: () => true }) } },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': { getTokens: async () => ({ path: '/' }), enumerateAll: async (_, __, scope) =>
      scope.archive ? [['archive'], ['pending']] : [['big'], ['photo'], ['free']] },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/batch.mjs': batch,
    '../lib/scanFilters.mjs': scanFilters,
    '../lib/download.mjs': { DownloadBudgetError, downloadOriginal: async (_, __, item, ___, ____, remaining) => {
      attempts.push([item.mediaKey, remaining]);
      if (remaining < 2) throw new DownloadBudgetError();
      return `/downloads/${item.mediaKey}.jpg`;
    } },
    '../lib/sse.mjs': { isStopRequested: () => false, log() {}, opStart() {}, opEnd() {} },
  };
  const mod = new SourceTextModule(await fs.readFile(new URL('../steps/downloadStep.mjs', import.meta.url), 'utf8'));
  await mod.link(name => new SyntheticModule(Object.keys(mocks[name]), function () {
    for (const [k, v] of Object.entries(mocks[name])) this.setExport(k, v);
  }));
  await mod.evaluate();
  const first = await mod.namespace.downloadAlbumsStep({ scanAll: true, limits: { maxItems: 2, maxGB: 6e-9 } });
  assert.equal(first.downloaded, 2);
  assert.equal(first.deferred, 1);
  assert.equal(first.limited, true);
  assert.deepEqual(attempts, [['photo', 6], ['archive', 3]]);
  const retry = await mod.namespace.downloadAlbumsStep({ scanAll: true });
  assert.equal(retry.downloaded, 0);
  assert.equal(attempts.length, 2);
  assert.equal((await mod.namespace.downloadAlbumsStep({ scanAll: true, limits: { maxItems: 3 } })).ok, false);
  assert.deepEqual(batch.migrationItems(manifest).map(i => i.mediaKey), ['photo', 'archive']);
});

test('download retry honors saved scan membership and rejects different filters', async () => {
  const filters = scanFilters.readScanFilters({ mediaType: 'videos' });
  const manifest = [
    { mediaKey: 'photo', consumesQuota: true, scanFilterPlan: { path: '/', filters } },
    { mediaKey: 'video', consumesQuota: true, inScanFilter: true },
  ];
  const attempts = [];
  const mocks = {
    'node:fs': { default: { statSync: () => ({ size: 2, isFile: () => true }) } },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': { getTokens: async () => ({ path: '/' }), enumerateAll: async () => [['photo'], ['video']] },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/batch.mjs': batch,
    '../lib/scanFilters.mjs': scanFilters,
    '../lib/download.mjs': { DownloadBudgetError, downloadOriginal: async (_, __, item) => {
      attempts.push(item.mediaKey);
      return '/downloads/video.mp4';
    } },
    '../lib/sse.mjs': { isStopRequested: () => false, log() {}, opStart() {}, opEnd() {} },
  };
  const mod = new SourceTextModule(await fs.readFile(new URL('../steps/downloadStep.mjs', import.meta.url), 'utf8'));
  await mod.link(name => new SyntheticModule(Object.keys(mocks[name]), function () {
    for (const [k, v] of Object.entries(mocks[name])) this.setExport(k, v);
  }));
  await mod.evaluate();
  const options = { scanAll: true, limits: { maxItems: 1 } };
  assert.equal((await mod.namespace.downloadAlbumsStep(options)).downloaded, 1);
  assert.equal((await mod.namespace.downloadAlbumsStep({ ...options, filters: { mediaType: 'images' } })).ok, false);
  assert.equal((await mod.namespace.downloadAlbumsStep(options)).downloaded, 0);
  assert.deepEqual(attempts, ['video']);
});
