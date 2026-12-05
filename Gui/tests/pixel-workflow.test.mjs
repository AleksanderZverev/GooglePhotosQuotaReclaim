import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';

// Run actual operation modules with in-memory manifests and mocked external I/O.
async function load(file, overrides = {}) {
  const mocks = {
    fs: { default: fs },
    path: { default: path },
    '../lib/cdp.mjs': { connectCdp: async () => ({ close() {} }) },
    '../lib/rpc.mjs': {
      getTokens: async () => ({ path: '/', at: '', fsid: '', bl: '' }),
      enumerateAll: async () => [], listAllAlbums: async () => [],
      batchQuotaInfo: async () => [], archivePhoto: async () => {},
    },
    '../lib/manifest.mjs': { readManifest: () => [], writeManifest() {} },
    '../lib/sse.mjs': { log() {}, opStart() {}, opEnd() {}, isStopRequested: () => false },
    '../lib/config.mjs': { DOWNLOADS_DIR: '/downloads' },
    '../lib/adb.mjs': {
      adb() {}, adbAsync: async () => {}, checkAdb: () => true,
      safeName: name => name, pixelMediaPath: name => `/sdcard/DCIM/Camera/${name}`,
      scanPixelMedia: async () => {}, shellQuote: value => `'${value}'`,
    },
    './trashReuploadStep.mjs': { stripExifThumbnail: value => value },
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
      enumerateAll: async () => qis.map(qi => [qi[0]]),
      batchQuotaInfo: async () => qis,
    },
  });
  assert.equal((await verifyStep()).verified, 3);
  assert.deepEqual(manifest.map(i => i.verified), [true, true, true, false, false, false, false, false]);
  assert.equal(manifest[0].newMediaKey, 'new-0');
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

async function mockAdb() {
  const calls = [];
  const adb = await load('../lib/adb.mjs', {
    fs: { default: { existsSync: () => true } },
    child_process: {
      execSync: () => 'serial\tdevice', exec() { throw new Error('Shell execution was not expected'); },
      execFile: (binary, args, options, callback) => {
        calls.push({ binary, args, options });
        callback(null, 'Broadcast completed');
      },
    },
    './config.mjs': { ADB_PATH: '/adb', ADB_EXE: 'adb', ADB_DOWNLOAD_URL: 'https://example.com' },
  });
  return { adb, calls };
}

test('Android scanner handles video and special characters without JPEG registration', async () => {
  const { adb, calls } = await mockAdb();
  await adb.scanPixelMedia(adb.safeName("clip 'one' & two.mp4"));
  assert.equal(calls[0].args[0], 'shell');
  assert.match(calls[0].args[1], /MEDIA_SCANNER_SCAN_FILE/);
  assert.match(calls[0].args[1], /%26/);
  assert.match(calls[0].args[1], /\.mp4/);
  assert.doesNotMatch(calls[0].args[1], /image\/jpeg|content insert/);
  assert.equal(calls[0].options.timeout, 600000);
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
  assert.equal(calls[0].args[1], "rm -f -- '/sdcard/DCIM/Camera/done.mp4'");
  assert.ok(manifest[0].pixelCleanedAt);
  assert.equal(manifest[1].pixelCleanedAt, undefined);
  await cleanupPixelStep();
  assert.equal(calls.length, 1);
  manifest.push({ pushedAs: '*', reuploadComplete: true, verified: true });
  assert.equal((await cleanupPixelStep()).ok, false);
  assert.equal(calls.length, 1);
});

test('repush requests media scanning and leaves failed scans incomplete', async () => {
  const manifest = [{ trashedAt: '2026-01-01', downloadedAs: '/downloads/clip.mp4', filename: 'clip.mp4' }];
  const pushed = [];
  let failScan = true;
  const { repushStep } = await load('../steps/trashReuploadStep.mjs', {
    fs: { default: { existsSync: () => true, readFileSync: () => Buffer.alloc(4) } },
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
  assert.deepEqual(Array.from(pushed[0]), ['push', '/downloads/clip.mp4', '/sdcard/DCIM/Camera/clip.mp4']);
});
