import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { downloadOriginal as downloadWithManifest, DownloadBudgetError } from '../lib/download.mjs';
import { checkedDownloadBytes } from '../lib/downloadFiles.mjs';
import { motionVideoOffset } from '../lib/motionPhoto.mjs';
import { writeMediaMetadata } from '../lib/mediaMetadata.mjs';
import * as batch from '../lib/batch.mjs';
import * as scanFilters from '../lib/scanFilters.mjs';
import { resetMigration } from '../lib/reset.mjs';

const url = 'https://photos.google.com/download?token=test';
const mediaUrl = 'https://lh3.googleusercontent.com/original';
const downloadOriginal = async (...args) => (await downloadWithManifest(...args)).downloadedAs;
const mockResult = (mediaKey, size = 2) => ({
  downloadedAs: `/downloads/${mediaKey}.jpg`, downloadFiles: [{ size }],
});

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

test('downloaded extension follows the bytes while HEIC and TIFF-based RAW originals stay intact', async t => {
  const dir = await tempDir(t);
  const jpeg = Buffer.from('ffd8ffe000024dffd9', 'hex');
  const tiff = Buffer.from('49492a00080000000000', 'hex');
  const heic = Buffer.from('000000146674797068656963000000006d696631', 'hex');
  const mp4 = Buffer.from('000000146674797069736f6d000000006d703432', 'hex');
  const cases = [['edit.HEIC', jpeg, '.jpg'], ['photo.DNG', jpeg, '.jpg'], ['raw.NEF', tiff, '.NEF'],
    ['image.HEIC', heic, '.HEIC'], ['image.mp~2', mp4, '.mp4']];
  for (const [filename, body, ext] of cases) {
    const result = await downloadWithManifest(mockCdp(), { path: '/' }, { mediaKey: filename, filename }, dir,
      async () => new Response(body, { headers: { 'content-type': 'application/octet-stream' } }));
    assert.equal(path.extname(result.downloadedAs), ext);
    assert.equal(result.motionKind, ext === '.mp4' ? 'unsupported-motion' : undefined);
    assert.deepEqual(await fs.readFile(result.downloadedAs), body);
  }
});

function crc32(data) {
  let c = -1;
  for (const byte of data) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  }
  return (c ^ -1) >>> 0;
}

function zip(entries) {
  const records = [], directory = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const local = Buffer.alloc(30), central = Buffer.alloc(46), filename = Buffer.from(name);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    records.push(local, filename, data);
    directory.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, ...directory, end]);
}

const zipResponse = bytes => async () => new Response(bytes, { headers: { 'content-type': 'application/zip' } });

test('Live Photo ZIP rejects unrelated entries and traversal names without publishing files', async t => {
  const dir = await tempDir(t);
  for (const name of ['different.MOV', '../IMG.MOV']) {
    await assert.rejects(downloadWithManifest(mockCdp(), { path: '/' }, { mediaKey: 'item', filename: 'IMG.JPG' }, dir,
      zipResponse(zip([['IMG.JPG', Buffer.of(1)], [name, Buffer.of(2)]]))), /same-name|invalid relative path/i);
  }
  assert.deepEqual(await fs.readdir(path.join(dir, 'automatic')), []);
});

test('a HEIC Live Photo ZIP requires explicit opt-in', async t => {
  const dir = await tempDir(t);
  const previous = process.env.GPHOTOS_CONVERT_HEIC_LIVE;
  delete process.env.GPHOTOS_CONVERT_HEIC_LIVE;
  t.after(() => {
    if (previous !== undefined) process.env.GPHOTOS_CONVERT_HEIC_LIVE = previous;
  });
  const still = Buffer.from('000000146674797068656963000000006d696631', 'hex');
  const clip = Buffer.from('0000001466747970717420200000000071742020', 'hex');
  await assert.rejects(downloadWithManifest(mockCdp(), { path: '/' }, { mediaKey: 'item', filename: 'IMG.HEIC' }, dir,
    zipResponse(zip([['IMG.HEIC', still], ['IMG.MOV', clip]]))), /HEIC Live Photo conversion is opt-in/);
  assert.deepEqual(await fs.readdir(path.join(dir, 'automatic')), []);
});

test('JPEG+MOV download retains exact sources, enforces the full budget, and prepares one Motion JPEG', async t => {
  const run = promisify(execFile);
  try { await run('ffmpeg', ['-version']); }
  catch (err) { if (err.code === 'ENOENT') return t.skip('ffmpeg not on PATH'); throw err; }
  const dir = await tempDir(t);
  const jpg = path.join(dir, 'test.jpg');
  const mov = path.join(dir, 'test.mov');
  const source = ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=5'];
  await run('ffmpeg', [...source, '-frames:v', '1', '-threads', '1', jpg]);
  await run('ffmpeg', [...source, '-t', '1', '-c:v', 'mpeg4', mov]);
  const [still, clip] = await Promise.all([fs.readFile(jpg), fs.readFile(mov)]);
  const body = zip([['IMG.JPG', still], ['IMG.MOV', clip]]);
  const item = { mediaKey: 'item', filename: 'IMG.JPG' };
  await assert.rejects(downloadWithManifest(mockCdp(), { path: '/' }, item, dir, zipResponse(body), body.length), DownloadBudgetError);
  assert.deepEqual(await fs.readdir(path.join(dir, 'automatic')), []);
  const result = await downloadWithManifest(mockCdp(), { path: '/' }, item, dir, zipResponse(body));
  const [retainedStill, retainedClip, motion] = result.downloadFiles;
  assert.equal(result.motionKind, 'jpeg-live-photo');
  assert.match(result.downloadedAs, /\.MP\.jpg$/);
  assert.deepEqual(await fs.readFile(retainedStill.path), still);
  assert.deepEqual(await fs.readFile(retainedClip.path), clip);
  const offset = await motionVideoOffset(motion.path);
  assert.ok(offset > still.length && offset < motion.size);
  assert.equal(await checkedDownloadBytes(result), still.length + clip.length + motion.size);

  const native = await downloadWithManifest(mockCdp(), { path: '/' }, { mediaKey: 'native', filename: 'IMG.MP.jpg' }, dir,
    async () => new Response(await fs.readFile(motion.path), { headers: { 'content-type': 'image/jpeg' } }));
  assert.equal(native.motionKind, 'native-motion-jpeg');
  assert.equal(native.downloadFiles[0].sha256, motion.sha256);

  const uploadCopy = path.join(dir, 'upload.jpg');
  const motionBytes = await fs.readFile(motion.path);
  const { exiftool } = await import('exiftool-vendored');
  try {
    await fs.writeFile(uploadCopy, motionBytes.subarray(0, offset));
    await writeMediaMetadata(uploadCopy, {
      captureTime: Date.parse('2021-07-08T22:00:00Z'), captureOffsetMs: 19_800_000,
      latitude: -33.8688, longitude: 151.2093,
    });
    const metadata = await exiftool.read(uploadCopy);
    assert.match(metadata.DateTimeOriginal.rawValue, /^2021:07:09 03:30:00/);
    assert.equal(metadata.OffsetTimeOriginal, '+05:30');
    assert.ok(Math.abs(metadata.GPSLatitude - (-33.8688)) < 0.0001);
    assert.ok(Math.abs(metadata.GPSLongitude - 151.2093) < 0.0001);
    await fs.appendFile(uploadCopy, motionBytes.subarray(offset));
    const uploadOffset = await motionVideoOffset(uploadCopy);
    assert.ok(uploadOffset);
    assert.deepEqual((await fs.readFile(uploadCopy)).subarray(uploadOffset), motionBytes.subarray(offset));
    assert.deepEqual(await fs.readFile(motion.path), motionBytes);
  } finally { await exiftool.end(); }

  await fs.unlink(retainedClip.path);
  assert.equal(await checkedDownloadBytes(result), 0);
  const manifest = path.join(dir, 'manifest.json');
  await fs.writeFile(manifest, JSON.stringify([{ ...item, ...result }]));
  assert.equal(resetMigration(manifest, dir, { removeDownloads: true }), 2);
  await assert.rejects(fs.stat(motion.path), { code: 'ENOENT' });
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
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 2, removeAutomaticFiles() {} },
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
      return mockResult(item.mediaKey);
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
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: item => item.mediaKey === 'photo' ? 3 : 2, removeAutomaticFiles() {} },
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
      return mockResult(item.mediaKey, item.mediaKey === 'photo' ? 3 : 2);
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
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 2, removeAutomaticFiles() {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': { getTokens: async () => ({ path: '/' }), enumerateAll: async () => [['photo'], ['video']] },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/batch.mjs': batch,
    '../lib/scanFilters.mjs': scanFilters,
    '../lib/download.mjs': { DownloadBudgetError, downloadOriginal: async (_, __, item) => {
      attempts.push(item.mediaKey);
      return mockResult('video');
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
