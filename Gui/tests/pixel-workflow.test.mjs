import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';
import * as batch from '../lib/batch.mjs';
import * as scanFilters from '../lib/scanFilters.mjs';
import * as mediaMetadata from '../lib/mediaMetadata.mjs';
import { manifestStats } from '../lib/manifest.mjs';
import { checkedDownloadBytes, describeDownload } from '../lib/downloadFiles.mjs';
import * as motionPhoto from '../lib/motionPhoto.mjs';
import * as mediaFormat from '../lib/mediaFormat.mjs';

// Run actual operation modules with in-memory manifests and mocked external I/O.
async function load(file, overrides = {}) {
  const mocks = {
    fs: { default: fs },
    path: { default: path },
    'node:timers/promises': { setTimeout: async () => {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': {
      getTokens: async () => ({ path: '/', at: '', fsid: '', bl: '' }),
      enumerateAll: async () => [], listAllAlbums: async () => [],
      listTrashItems: async () => [],
      batchQuotaInfo: async () => [], quotaInfo: async () => null, archivePhoto: async () => {},
      favoritePhotos: async () => {},
    },
    '../lib/manifest.mjs': { readManifest: () => [], writeManifest() {} },
    '../lib/favorites.mjs': { snapshotFavorites: async () => {} },
    '../lib/sse.mjs': { log() {}, opStart() {}, opEnd() {}, isStopRequested: () => false },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/adb.mjs': {
      adb() {}, adbAsync: async () => {}, checkAdb: () => true,
      safeName: name => name, pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`,
      scanPixelMedia: async () => {}, shellQuote: value => `'${value}'`,
    },
    './trashReuploadStep.mjs': { stripExifThumbnail: value => value },
    '../lib/batch.mjs': batch,
    '../lib/scanFilters.mjs': scanFilters,
    '../lib/mediaMetadata.mjs': mediaMetadata,
    '../lib/motionPhoto.mjs': motionPhoto,
    '../lib/mediaFormat.mjs': mediaFormat,
    '../lib/downloadFiles.mjs': { checkedDownloadBytes },
    '../lib/download.mjs': { verifyCloudMotion: async () => false },
    './batch.mjs': batch,
    ...overrides,
  };
  const module = new SourceTextModule(fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
  await module.link(specifier => {
    const exports = mocks[specifier];
    assert.ok(exports, `Unexpected dependency: ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    });
  });
  await module.evaluate();
  return module.namespace;
}

test('whole-library scan filters capture days and media before preparing a batch', async () => {
  const filters = { mediaType: 'videos', dateFrom: '2026-04-04', dateTo: '2026-04-04' };
  const row = (key, time, offset, extra) => [key, null, Date.parse(time), `dedup-${key}`, offset, extra];
  const raw = [
    row('photo', '2026-04-04T12:00Z', 0),
    row('before', '2026-04-04T00:30Z', -3600000),
    row('after', '2026-04-04T23:30Z', 3600000),
  ];
  const archived = row('archive', '2026-04-03T23:30Z', 3600000, { 76647426: [1200] });
  const manifest = [{ mediaKey: 'before', filename: 'old.mp4', consumesQuota: true, downloaded: true, dedupKey: 'dedup-before' }];
  let downloadIds;
  const { scanFullStep } = await load('../steps/scanStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/rpc.mjs': {
      clearAlbumsCache() {}, getTokens: async () => ({ path: '/' }), listAllAlbums: async () => [],
      enumerateAll: async (_, __, { archive }) => archive ? [archived] : raw,
      enumerateAlbumCached: async () => [], callRpc: async () => [],
      batchQuotaInfo: async (_, __, keys) => {
        assert.deepEqual(Array.from(keys), ['photo', 'archive']);
        return keys.map(key => {
          const qi = [key, null, key === 'archive' ? 'archive.unknown' : 'photo.jpg'];
          qi[30] = [1];
          return qi;
        });
      },
    },
    './downloadStep.mjs': { validAlbumIds: () => true, downloadMissingItems: async (_, __, ___, items) => {
      downloadIds = Array.from(items, item => item[0]);
      return { ok: true };
    } },
  });
  assert.equal((await scanFullStep({ filters })).ok, true);
  assert.deepEqual(batch.migrationItems(manifest).map(i => i.mediaKey), ['archive']);
  assert.equal(batch.migrationItems(manifest)[0].isArchived, true);
  assert.equal((await scanFullStep({ filters, downloadOriginals: true, limits: { maxItems: 1 } })).ok, true);
  assert.deepEqual(downloadIds, ['archive']);
});

test('scan stores manual date and GPS edits and persists the metadata plan', async () => {
  const raw = [
    ['existing', null, Date.parse('2019-05-04T10:34:56Z'), 'dedup-existing'],
    ['new', null, Date.parse('2020-06-05T11:22:33Z'), 'dedup-new'],
  ];
  const edits = {
    existing: { time: Date.parse('2019-05-04T10:34:56Z'), offset: 0, lat: 48.8584, lon: 2.2945 },
    new: { time: Date.parse('2020-06-05T11:22:33Z'), offset: 3600000, lat: 41.9028, lon: 12.4964 },
  };
  const manifest = [{
    mediaKey: 'existing', dedupKey: 'dedup-existing', filename: 'existing.jpg', consumesQuota: true,
  }];
  const { scanFullStep } = await load('../steps/scanStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/favorites.mjs': { snapshotFavorites: async (_, __, items) => {
      for (const item of items) item.isFavorite = item.mediaKey === 'new';
    } },
    '../lib/rpc.mjs': {
      clearAlbumsCache() {}, getTokens: async () => ({ path: '/' }), listAllAlbums: async () => [],
      enumerateAll: async (_, __, options) => options?.archive ? [] : raw,
      enumerateAlbumCached: async () => [], callRpc: async () => [],
      batchQuotaInfo: async () => raw.map(row => {
        const qi = [row[0], null, `${row[0]}.jpg`];
        const edit = edits[row[0]];
        qi[3] = edit.time;
        qi[4] = edit.offset;
        qi[9] = [[Math.round(edit.lat * 1e7), Math.round(edit.lon * 1e7)], false, null, 1];
        qi[30] = [1];
        return qi;
      }),
    },
    './downloadStep.mjs': { validAlbumIds: () => true, downloadMissingItems: async () => ({ ok: true }) },
  });
  const result = await scanFullStep({ downloadOriginals: true, fetchEdits: true, limits: { maxItems: 5 } });
  assert.equal(result.ok, true);
  const existing = manifest.find(item => item.mediaKey === 'existing');
  const added = manifest.find(item => item.mediaKey === 'new');
  assert.equal(existing.captureTime, edits.existing.time);
  assert.equal(existing.captureOffsetMs, 0);
  assert.equal(existing.latitude, edits.existing.lat);
  assert.equal(existing.longitude, edits.existing.lon);
  assert.equal(added.captureTime, edits.new.time);
  assert.equal(added.captureOffsetMs, 3600000);
  assert.equal(added.latitude, edits.new.lat);
  assert.equal(added.longitude, edits.new.lon);
  assert.equal(added.isFavorite, true);
  assert.equal(existing.isFavorite, false);
  assert.deepEqual(batch.metadataPlan(manifest), { write: true });
  assert.equal(manifestStats(manifest).metadataEdits, true);
});

test('scan refuses to change the metadata option during an unfinished migration', async () => {
  const manifest = [{
    mediaKey: 'existing', dedupKey: 'dedup-existing', filename: 'existing.jpg',
    consumesQuota: true, trashedAt: '2026-01-01', downloaded: true,
    downloadedAs: '/downloads/existing.jpg', metadataPlan: { write: true },
  }];
  const { scanFullStep } = await load('../steps/scanStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/rpc.mjs': {
      clearAlbumsCache() {}, getTokens: async () => ({ path: '/' }), listAllAlbums: async () => [],
      enumerateAll: async () => [], enumerateAlbumCached: async () => [], callRpc: async () => [],
      batchQuotaInfo: async () => [],
    },
    './downloadStep.mjs': { validAlbumIds: () => true, downloadMissingItems: async () => ({ ok: true }) },
  });
  const result = await scanFullStep({ downloadOriginals: true, fetchEdits: false, limits: { maxItems: 1 } });
  assert.equal(result.ok, false);
  assert.match(result.error, /date\/GPS metadata option/);
});

test('scan filter validation rejects impossible dates and reversed ranges', () => {
  assert.throws(() => scanFilters.readScanFilters({ dateFrom: '2026-02-29' }), /Invalid calendar date/);
  assert.throws(() => scanFilters.readScanFilters({ dateFrom: '2026-02-02', dateTo: '2026-02-01' }), /on or before/);
  assert.throws(() => scanFilters.readScanFilters({ mediaType: 'audio' }), /Invalid media type/);
  const open = scanFilters.readScanFilters({ dateTo: '2026-02-02' });
  assert.equal(scanFilters.matchesCaptureDate([null, null, Date.parse('2026-02-02T23:59Z')], open), true);
  assert.equal(scanFilters.matchesCaptureDate([], open), false);
});

test('verification accepts quota-free Storage Saver and Original, but rejects charged/unknown quota', async () => {
  const flags = [[2], [0], [2], [1], undefined, [], [null], [99]];
  const manifest = flags.map((_, n) => ({
    mediaKey: `old-${n}`, filename: `${n}.jpg`, reuploadComplete: true, verifyNote: 'Not original quality',
  }));
  const qis = flags.map((flag, n) => {
    const qi = [];
    qi[0] = `new-${n}`;
    qi[2] = `${n}.jpg`;
    qi[14] = n === 2 ? 2 : 1;
    if (flag !== undefined) qi[30] = flag;
    return qi;
  });
  const { verifyStep } = await load('../steps/verifyStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/rpc.mjs': {
      getTokens: async () => ({}),
      enumerateAll: async () => qis.map(qi => [qi[0], null, null, `dedup-${qi[0]}`]),
      batchQuotaInfo: async () => qis,
    },
  });
  assert.equal((await verifyStep()).verified, 3);
  assert.deepEqual(manifest.map(i => i.verified), [true, true, true, false, false, false, false, false]);
  assert.equal(manifest[0].newMediaKey, 'new-0');
  assert.equal(manifest[0].newDedupKey, 'dedup-new-0');
  assert.equal(manifest[0].verifyNote, undefined);
  assert.match(manifest[3].verifyNote, /Still takes space/);
  assert.match(manifest[4].verifyNote, /unavailable/);
});

test('album retry retains the first membership and retries only the failed album', async () => {
  const item = { verified: true, newMediaKey: 'replacement', albums: [
    { albumId: 'first', albumTitle: 'First' }, { albumId: 'second', albumTitle: 'Second' },
  ] };
  const requests = [];
  let fail = true;
  const { restoreAlbumsStep } = await load('../steps/albumsStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => [item], writeManifest() {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({
      close() {},
      evaluate: async script => {
        const second = script.includes('"second"');
        requests.push(second ? 'second' : 'first');
        return { status: 200, ok: !(second && fail) };
      },
    }) },
  });
  assert.equal((await restoreAlbumsStep()).ok, false);
  assert.equal(item.albums[0].restored, true);
  assert.equal(item.albumsRestored, false);
  fail = false;
  assert.equal((await restoreAlbumsStep()).ok, true);
  assert.deepEqual(requests, ['first', 'second', 'second']);
  assert.equal(item.albumsRestored, true);
});

test('favorite lookup failure stops Trash & Push before any deletion or transfer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gphotos-favorites-'));
  const file = path.join(dir, 'photo.jpg');
  fs.writeFileSync(file, 'original');
  try {
    const item = { mediaKey: 'old', dedupKey: 'old-dedup', consumesQuota: true, downloaded: true, downloadedAs: file };
    const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
      '../lib/manifest.mjs': { readManifest: () => [item], writeManifest() {} },
      '../lib/favorites.mjs': { snapshotFavorites: async () => { throw new Error('Favorites lookup failed'); } },
      '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async () => assert.fail('Deletion must not run') }) },
      '../lib/adb.mjs': { checkAdb: () => true, adb() {}, adbAsync: async () => assert.fail('Transfer must not run'),
        safeName: name => name, pixelMediaPath: name => name, scanPixelMedia: async () => {} },
    });
    const result = await trashReuploadStep({ saveAlbumsFirst: false });
    assert.equal(result.ok, false);
    assert.match(result.error, /Favorites lookup failed/);
    assert.equal(item.trashedAt, undefined);
    assert.equal(item.isFavorite, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('favorites restore without albums, use verified replacement keys, and retry only unfinished batches', async () => {
  const manifest = Array.from({ length: 51 }, (_, n) => ({
    mediaKey: `old-${n}`, dedupKey: `old-dedup-${n}`, newMediaKey: `new-${n}`,
    newDedupKey: `new-dedup-${n}`, verified: true, isFavorite: true, downloadBatch: true,
  }));
  manifest[0].batchPlan = { maxItems: 60 };
  manifest.push({ verified: true, newMediaKey: 'plain', isFavorite: false, downloadBatch: true });
  manifest.push({ newMediaKey: 'unverified', isFavorite: true, downloadBatch: true });
  manifest.push({ verified: true, newMediaKey: 'outside-batch', isFavorite: true });
  let fail = true;
  const writes = [];
  const { restoreAlbumsStep } = await load('../steps/albumsStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/rpc.mjs': {
      getTokens: async () => ({}), enumerateAll: async () => [], archivePhoto: async () => {},
      favoritePhotos: async (_, __, keys) => {
        writes.push(Array.from(keys));
        if (keys.includes('new-dedup-50') && fail) throw new Error('Try again');
      },
    },
  });
  assert.equal((await restoreAlbumsStep()).ok, false);
  assert.equal(manifest.filter(i => i.favoriteRestored).length, 50);
  fail = false;
  assert.equal((await restoreAlbumsStep()).favorited, 1);
  assert.equal((await restoreAlbumsStep()).favorited, 0);
  assert.deepEqual(writes.map(keys => keys.length), [50, 1, 1]);
  assert.ok(writes.flat().every(key => key.startsWith('new-dedup-')));
  assert.equal(manifest[51].favoriteRestored, undefined);
  assert.equal(manifest[52].favoriteRestored, undefined);
  assert.equal(manifest[53].favoriteRestored, undefined);
});

test('favorite restore resolves missing replacement dedup keys from archive, never using originals', async () => {
  const item = { mediaKey: 'old', dedupKey: 'old-dedup', newMediaKey: 'new', verified: true, isFavorite: true };
  const writes = [];
  let available = false;
  const { restoreAlbumsStep } = await load('../steps/albumsStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => [item], writeManifest() {} },
    '../lib/rpc.mjs': {
      getTokens: async () => ({}), archivePhoto: async () => {},
      enumerateAll: async (_, __, options = {}) => options.archive && available ? [['new', null, null, 'replacement-dedup']] : [],
      favoritePhotos: async (_, __, keys) => writes.push(Array.from(keys)),
    },
  });
  assert.equal((await restoreAlbumsStep()).ok, false);
  assert.equal(writes.length, 0);
  available = true;
  assert.equal((await restoreAlbumsStep()).favorited, 1);
  assert.equal(item.newDedupKey, 'replacement-dedup');
  assert.deepEqual(writes, [['replacement-dedup']]);
});

async function mockAdb(handler) {
  const calls = [];
  const syncCalls = [];
  const adb = await load('../lib/adb.mjs', {
    fs: { default: { existsSync: () => true } },
    child_process: {
      execSync: (command, options) => {
        syncCalls.push({ command, options });
        return 'serial\tdevice';
      },
      exec() { throw new Error('Shell execution was not expected'); },
      execFile: (binary, args, options, callback) => {
        calls.push({ binary, args, options });
        if (handler) handler(args, callback);
        else callback(null, 'Broadcast completed');
      },
    },
    './config.mjs': { ADB_PATH: '/adb', ADB_EXE: 'adb', ADB_DOWNLOAD_URL: 'https://example.com' },
  });
  return { adb, calls, syncCalls };
}

test('Android scanner handles video and special characters without JPEG registration', async () => {
  const { adb, calls } = await mockAdb();
  await adb.scanPixelMedia(adb.safeName("clip 'one' & two.mp4"));
  assert.deepEqual(Array.from(calls[0].args.slice(0, 3)), ['-P', String(adb.ADB_SERVER_PORT), 'shell']);
  assert.match(calls[0].args[3], /MEDIA_SCANNER_SCAN_FILE/);
  assert.match(calls[0].args[3], /%26/);
  assert.match(calls[0].args[3], /\.mp4/);
  assert.doesNotMatch(calls[0].args[3], /image\/jpeg|content insert/);
  assert.equal(calls[0].options.timeout, 600000);
  assert.equal(calls[0].options.windowsHide, true);
  assert.throws(() => adb.pixelMediaPath('../other.jpg'));
  assert.throws(() => adb.pixelMediaPath('*'));
});

test('cleanup deletes only verified tracked files, protects shared names, and is resumable', async () => {
  const { adb, calls } = await mockAdb();
  const manifest = [
    { pushedAs: 'done.mp4', reuploadComplete: true, verified: true },
    { pushedAs: 'pending.jpg', reuploadComplete: true, verified: false },
    { pushedAs: 'shared.jpg', reuploadComplete: true, verified: true },
    { pushedAs: 'shared.jpg', reuploadComplete: true, verified: false },
  ];
  const { cleanupPixelStep } = await load('../steps/miscSteps.mjs', {
    '../lib/adb.mjs': { ...adb },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
  });
  assert.equal((await cleanupPixelStep()).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[3], "rm -f -- '/sdcard/DCIM/Camera/done.mp4'");
  assert.ok(manifest[0].pixelCleanedAt);
  assert.equal(manifest[1].pixelCleanedAt, undefined);
  await cleanupPixelStep();
  assert.equal(calls.length, 1);
  manifest.push({ pushedAs: '*', reuploadComplete: true, verified: true });
  assert.equal((await cleanupPixelStep()).ok, false);
  assert.equal(calls.length, 1);
});

test('repush requests media scanning and leaves failed scans incomplete', async () => {
  const manifest = [
    { trashedAt: '2026-01-01', downloadedAs: '/downloads/clip.mp4', filename: 'clip.mp4' },
    { trashedAt: '2026-01-01', downloadedAs: '/downloads/already-done.jpg', reuploadComplete: true },
  ];
  const pushed = [];
  let failScan = true;
  const { repushStep } = await load('../steps/trashReuploadStep.mjs', {
    fs: { default: { existsSync: () => true, readFileSync: () => Buffer.alloc(4) } },
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 4 },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/adb.mjs': {
      adb() {}, checkAdb: () => true, safeName: name => name,
      pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`,
      adbAsync: async args => pushed.push(args),
      scanPixelMedia: async name => {
        assert.equal(name, 'clip.mp4');
        if (failScan) throw new Error('Scanner unavailable');
      },
    },
  });
  assert.equal((await repushStep()).errors, 1);
  assert.notEqual(manifest[0].reuploadComplete, true);
  failScan = false;
  assert.equal((await repushStep()).done, 1);
  assert.equal(manifest[0].reuploadComplete, true);
  assert.equal(manifest[0].trashError, undefined);
  assert.deepEqual(Array.from(pushed[0]), ['push', '/downloads/clip.mp4', '/sdcard/DCIM/Camera/clip.mp4']);
  assert.equal((await repushStep()).done, 0);
});

test('ADB commands are serialized, use the same isolated port, and polling stays cached during transfers', async () => {
  const callbacks = [];
  const { adb, calls, syncCalls } = await mockAdb((args, callback) => callbacks.push(callback));
  assert.equal(adb.checkAdb(), true);
  assert.match(syncCalls[0].command, new RegExp(`-P ${adb.ADB_SERVER_PORT} devices`));
  const first = adb.adbAsync(['push', '/first', '/remote-first']);
  const second = adb.adbAsync(['push', '/second', '/remote-second']);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(adb.checkAdb(), true);
  assert.equal(syncCalls.length, 1);
  callbacks.shift()(null, 'first pushed');
  assert.equal(await first, 'first pushed');
  // The queued command may start on the next promise turn.
  await Promise.resolve();
  assert.equal(calls.length, 2);
  callbacks.shift()(null, 'second pushed');
  assert.equal(await second, 'second pushed');
  assert.equal(calls[0].options.env.ADB_SERVER_SOCKET, undefined);
  assert.equal(calls[0].options.env.ANDROID_ADB_SERVER_PORT, undefined);
});

test('ADB falls back to an existing server that already owns the device', async () => {
  const syncCalls = [];
  const fileCalls = [];
  const adb = await load('../lib/adb.mjs', {
    fs: { default: { existsSync: () => true } },
    child_process: {
      execSync: command => {
        syncCalls.push(command);
        return /-P 5037 devices/.test(command) ? 'serial\tdevice' : 'List of devices attached';
      },
      exec() { throw new Error('Shell execution was not expected'); },
      execFile: (binary, args, options, callback) => {
        fileCalls.push({ binary, args });
        callback(null, 'pushed');
      },
    },
    './config.mjs': { ADB_PATH: '/adb', ADB_EXE: 'adb', ADB_DOWNLOAD_URL: 'https://example.com' },
  });
  assert.equal(adb.checkAdb(), true);
  assert.match(syncCalls[0], /-P 5038 devices/);
  assert.match(syncCalls[1], /-P 5037 devices/);
  assert.equal(await adb.adbAsync(['push', '/file', '/remote']), 'pushed');
  assert.deepEqual(fileCalls[0].args.slice(0, 2), ['-P', '5037']);
});

test('ADB ignores offline and unauthorized devices', async () => {
  const adb = await load('../lib/adb.mjs', {
    fs: { default: { existsSync: () => true } },
    child_process: {
      execSync: () => 'serial\toffline\nserial2\tunauthorized',
      exec() { throw new Error('Shell execution was not expected'); },
      execFile() { throw new Error('Shell execution was not expected'); },
    },
    './config.mjs': { ADB_PATH: '/adb', ADB_EXE: 'adb', ADB_DOWNLOAD_URL: 'https://example.com' },
  });
  assert.equal(adb.checkAdb(), false);
});

test('ADB retries transient push resets, bounds attempts, and does not retry permanent failures', async () => {
  let failures = 1;
  const { adb, calls } = await mockAdb((args, callback) => {
    if (failures-- > 0) callback(new Error('protocol fault: connection reset'), '', 'connection reset');
    else callback(null, 'pushed');
  });
  assert.equal(await adb.adbAsync(['push', '/file', '/remote']), 'pushed');
  assert.equal(calls.length, 2);
  failures = 10;
  await assert.rejects(adb.adbAsync(['push', '/file', '/remote']), /connection reset/);
  assert.equal(calls.length, 5);
  const permanent = await mockAdb((args, callback) => callback(new Error('remote: No space left on device'), '', 'No space left on device'));
  await assert.rejects(permanent.adb.adbAsync(['push', '/file', '/remote']), /No space/);
  assert.equal(permanent.calls.length, 1);
  const shell = await mockAdb((args, callback) => callback(new Error('connection reset'), '', 'connection reset'));
  await assert.rejects(shell.adb.adbAsync(['shell', 'some-non-idempotent-command']), /connection reset/);
  assert.equal(shell.calls.length, 1);
  // A failed command must not poison the queue for the next operation.
  failures = 0;
  assert.equal(await adb.adbAsync(['push', '/file', '/remote']), 'pushed');
});

test('transfer failure stops new trashing, persists recovery state, and resume skips cloud deletion', async () => {
  const manifest = Array.from({ length: 3 }, (_, n) => ({
    mediaKey: `old-${n}`, dedupKey: `dedup-${n}`, filename: `${n}.mp4`,
    downloaded: true, downloadedAs: `/downloads/${n}.mp4`, consumesQuota: true,
  }));
  let cloudCalls = 0, fail = true;
  const snapshots = [];
  const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
    fs: { default: { existsSync: () => true, readFileSync: () => Buffer.alloc(4) } },
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 4 },
    '../lib/manifest.mjs': {
      readManifest: () => manifest,
      writeManifest: data => snapshots.push(JSON.parse(JSON.stringify(data))),
    },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async () => {
      cloudCalls++;
      return { status: 200, hasError: false };
    } }) },
    '../lib/adb.mjs': {
      adb() {}, checkAdb: () => true, safeName: name => name,
      pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`, scanPixelMedia: async () => {},
      adbAsync: async () => {
        assert.ok(snapshots.some(snapshot => snapshot[0].trashedAt));
        if (fail) throw new Error('connection reset');
      },
    },
  });
  const failed = await trashReuploadStep({ concurrency: 1, saveAlbumsFirst: false });
  assert.equal(failed.ok, false);
  assert.equal(cloudCalls, 1);
  assert.ok(manifest[0].trashedAt);
  assert.equal(manifest[1].trashedAt, undefined);
  fail = false;
  const resumed = await trashReuploadStep({ concurrency: 1, saveAlbumsFirst: false, mediaKeys: ['old-0'], emptyTrash: true });
  assert.equal(resumed.ok, true);
  assert.equal(cloudCalls, 1);
  assert.equal(manifest[0].trashError, undefined);
});

test('Trash & Push ignores already-matched files outside the active batch', async () => {
  const manifest = ['outside', 'inside'].map(mediaKey => ({
    mediaKey, filename: `${mediaKey}.mp4`, dedupKey: mediaKey,
    downloaded: true, downloadedAs: `/downloads/${mediaKey}.mp4`, consumesQuota: true,
  }));
  manifest[0].batchPlan = { maxItems: 1 };
  manifest[1].downloadBatch = true;
  const pushed = [];
  const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
    fs: { default: { existsSync: () => true, readFileSync: () => Buffer.alloc(4) } },
    '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 4 },
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async () => ({ status: 200 }) }) },
    '../lib/adb.mjs': {
      adb() {}, checkAdb: () => true, safeName: name => name,
      pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`, scanPixelMedia: async () => {},
      adbAsync: async args => pushed.push(args[1]),
    },
  });
  assert.equal((await trashReuploadStep({ saveAlbumsFirst: false })).done, 1);
  assert.deepEqual(pushed, ['/downloads/inside.mp4']);
  assert.equal(manifest[0].trashedAt, undefined);
});

test('Trash & Push refreshes and writes date/GPS metadata into a temporary push copy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gphotos-metadata-'));
  const file = path.join(dir, 'photo.jpg');
  const original = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  fs.writeFileSync(file, original);
  const refreshed = { time: Date.parse('2021-07-08T09:10:11Z'), offset: 7200000, lat: -33.8688, lon: 151.2093 };
  const manifest = [{
    mediaKey: 'photo', dedupKey: 'dedup-photo', filename: 'photo.jpg', downloaded: true,
    downloadedAs: file, consumesQuota: true, captureTime: Date.parse('2000-01-01T00:00:00Z'),
    captureOffsetMs: 0, latitude: 1, longitude: 2, metadataPlan: { write: true },
  }];
  const applied = [];
  const pushes = [];
  const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async () => ({ status: 200, hasError: false }) }) },
    '../lib/rpc.mjs': {
      getTokens: async () => ({ at: 'a', fsid: 'f', bl: 'b', path: '/' }),
      enumerateAll: async () => [], listAllAlbums: async () => [],
      listTrashItems: async () => [],
      quotaInfo: async () => {
        const qi = ['photo', null, 'photo.jpg'];
        qi[3] = refreshed.time;
        qi[4] = refreshed.offset;
        qi[9] = [[Math.round(refreshed.lat * 1e7), Math.round(refreshed.lon * 1e7)]];
        qi[30] = [1];
        return qi;
      },
    },
    '../lib/mediaMetadata.mjs': {
      applyQuotaEdits: mediaMetadata.applyQuotaEdits,
      hasEdits: mediaMetadata.hasEdits,
      writeMediaMetadata: async (temp, media, options) => {
        applied.push({ temp, media: { ...media }, extension: options.extension });
        fs.writeFileSync(temp, 'metadata-written');
        return { applied: true };
      },
    },
    '../lib/adb.mjs': {
      adb() {}, checkAdb: () => true, safeName: name => name,
      pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`, scanPixelMedia: async () => {},
      adbAsync: async args => {
        pushes.push(args[1]);
        assert.equal(args[1], `${file}.tmp`);
        assert.equal(fs.readFileSync(args[1], 'utf8'), 'metadata-written');
      },
    },
  });
  const result = await trashReuploadStep({ concurrency: 1, saveAlbumsFirst: false });
  assert.equal(result.ok, true);
  assert.deepEqual(pushes, [`${file}.tmp`]);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].media.captureTime, refreshed.time);
  assert.equal(applied[0].media.latitude, refreshed.lat);
  assert.equal(applied[0].extension, '.jpg');
  assert.ok(manifest[0].metadataAppliedAt);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Repush applies stored date/GPS metadata to already-trashed items', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gphotos-repush-metadata-'));
  const file = path.join(dir, 'photo.jpg');
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const manifest = [{
    mediaKey: 'photo', dedupKey: 'dedup-photo', filename: 'photo.jpg', trashedAt: '2026-01-01',
    downloadedAs: file, captureTime: Date.parse('2019-05-04T10:34:56Z'), captureOffsetMs: 0,
    latitude: 48.8584, longitude: 2.2945, metadataPlan: { write: true },
  }];
  const applied = [];
  const { repushStep } = await load('../steps/trashReuploadStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/mediaMetadata.mjs': {
      applyQuotaEdits: mediaMetadata.applyQuotaEdits,
      hasEdits: mediaMetadata.hasEdits,
      writeMediaMetadata: async (temp, media, options) => {
        applied.push({ media: { ...media }, extension: options.extension });
        return { applied: true };
      },
    },
    '../lib/adb.mjs': {
      adb() {}, checkAdb: () => true, safeName: name => name,
      pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`, scanPixelMedia: async () => {},
      adbAsync: async () => {},
    },
  });
  assert.equal((await repushStep()).ok, true);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].media.latitude, 48.8584);
  assert.equal(applied[0].extension, '.jpg');
  assert.ok(manifest[0].metadataAppliedAt);
  assert.equal(manifest[0].reuploadComplete, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pending-push statistics expose recovery even when no uploads succeeded', async () => {
  const { manifestStats } = await load('../lib/manifest.mjs', {
    './config.mjs': { MANIFEST_FILE: '/manifest.json' },
  });
  const stats = manifestStats([{ trashedAt: 'now', downloadedAs: '/file.jpg' }]);
  assert.equal(stats.trashed, 0);
  assert.equal(stats.pendingPush, 1);
});

for (const outcome of ['trash', 'archive', 'unknown']) {
  test(`Trash & Push reconciles a lost response when the original is in ${outcome}`, async () => {
    const item = { mediaKey: 'item', dedupKey: 'dedup', filename: 'photo.jpg', consumesQuota: true,
      downloaded: true, downloadedAs: '/downloads/photo.jpg' };
    let writes = 0, pushes = 0, waitForRetry = true, location = outcome, saved;
    const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
      fs: { default: { readFileSync: () => Buffer.alloc(4) } },
      '../lib/downloadFiles.mjs': { checkedDownloadBytes: () => 4 },
      '../lib/manifest.mjs': { readManifest: () => [item], writeManifest: () => { saved = { ...item }; } },
      '../lib/rpc.mjs': {
        getTokens: async () => ({}),
        listAllAlbums: async () => [], quotaInfo: async () => null,
        listTrashItems: async () => location === 'trash' ? [['item', null, null, 'dedup']] : [],
        enumerateAll: async (_, __, opts) => location === 'archive' && opts?.archive ? [['item']] : [],
      },
      '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async expression => {
        assert.ok(!expression.includes("'source-path': '/trash'"), 'must not permanently delete on recovery');
        assert.ok(saved.trashAttemptedAt, 'persist attempt before requesting trash');
        writes++;
        if (waitForRetry) throw new Error('Failed to fetch');
        return { status: 200 };
      } }) },
      '../lib/adb.mjs': { checkAdb: () => true, safeName: name => name, pixelMediaPath: name => name,
        scanPixelMedia: async () => {}, adb() {}, adbAsync: async () => {
          assert.ok(saved.trashedAt, 'persist confirmed trash before pushing');
          assert.equal(saved.trashAttemptedAt, undefined);
          pushes++;
        } },
    });
    const opts = { saveAlbumsFirst: false, concurrency: 1 };
    const first = await trashReuploadStep(opts);
    assert.equal(writes, 1);
    if (outcome === 'trash') {
      assert.equal(first.done, 1);
      assert.equal(pushes, 1);
      assert.equal(item.trashError, undefined);
      return;
    }
    assert.equal(first.ok, false);
    assert.ok(item.trashAttemptedAt);
    assert.ok(batch.needsRecovery(item));
    assert.equal(pushes, 0);
    assert.equal(item.trashedAt, undefined);
    waitForRetry = false;
    if (outcome === 'unknown') {
      assert.match((await trashReuploadStep(opts)).error, /Could not locate/);
      assert.equal(writes, 1);
      assert.equal(pushes, 0);
      // The next run discovers the earlier request did commit after all.
      location = 'trash';
    }
    assert.equal((await trashReuploadStep({ ...opts, emptyTrash: true })).done, 1);
    assert.equal(writes, outcome === 'archive' ? 2 : 1);
    assert.equal(pushes, 1);
    assert.equal(item.trashError, undefined);
  });
}

test('Trash & Push blocks a same-size modification to an automatic download before deletion', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gphotos-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'photo.jpg');
  fs.writeFileSync(file, 'original');
  const manifest = [{ mediaKey: 'photo', dedupKey: 'photo-dedup', consumesQuota: true,
    downloaded: true, downloadedAs: file, automaticDownload: true, downloadFiles: [await describeDownload(file)] }];
  fs.writeFileSync(file, 'modified');
  const { trashReuploadStep } = await load('../steps/trashReuploadStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => manifest, writeManifest() {} },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {}, evaluate: async () => assert.fail('cloud deletion') }) },
  });
  assert.match((await trashReuploadStep()).error, /missing or modified/);
  assert.equal(manifest[0].trashedAt, undefined);
});

test('Verify keeps a quota-free still-only replacement pending until cloud motion is confirmed', async () => {
  const item = { mediaKey: 'original', filename: 'IMG.jpg', pushedAs: 'gp-unique.MP.jpg',
    motionKind: 'jpeg-live-photo', reuploadComplete: true, trashedAt: 'now' };
  const qi = ['replacement', null, item.pushedAs];
  qi[30] = [2];
  let hasMotion = false;
  const { verifyStep } = await load('../steps/verifyStep.mjs', {
    '../lib/manifest.mjs': { readManifest: () => [item], writeManifest() {} },
    '../lib/download.mjs': { verifyCloudMotion: async (_, __, replacement) => {
      assert.equal(replacement.mediaKey, 'replacement');
      return hasMotion;
    } },
    '../lib/rpc.mjs': { getTokens: async () => ({}), enumerateAll: async () => [['replacement']], batchQuotaInfo: async () => [qi] },
  });
  assert.equal((await verifyStep()).verified, 0);
  assert.match(item.verifyNote, /no supported motion payload/);
  hasMotion = true;
  assert.equal((await verifyStep()).verified, 1);
  assert.equal(item.newMediaKey, 'replacement');
  assert.equal(item.verifyNote, undefined);
});
