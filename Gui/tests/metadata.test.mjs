import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  editsFromQuotaInfo, applyQuotaEdits, formatExifDateTime, formatUtcExifDateTime,
  formatOffset, formatIso6709, buildWriteTags, isValidGps, writeMediaMetadata,
} from '../lib/mediaMetadata.mjs';

test('fDcn4b payloads expose capture time, offset, and coordinates', () => {
  const qi = [];
  qi[3] = 1556966096000;
  qi[4] = 7200000;
  qi[9] = [[488584000, 22945000], false, null, 1];
  assert.deepEqual(editsFromQuotaInfo(qi), {
    captureTime: 1556966096000,
    captureOffsetMs: 7200000,
    latitude: 48.8584,
    longitude: 2.2945,
  });
  const dateOnly = [];
  dateOnly[3] = 1556966096000;
  assert.deepEqual(editsFromQuotaInfo(dateOnly), { captureTime: 1556966096000, captureOffsetMs: 0 });
  const noLocation = [];
  noLocation[3] = 1556966096000;
  noLocation[9] = [[0, 0], false, null, 1];
  assert.equal(editsFromQuotaInfo(noLocation).latitude, undefined);
  assert.equal(editsFromQuotaInfo([]), null);
  assert.equal(editsFromQuotaInfo([null, null, 'photo.jpg']), null);
});

test('quota edits replace stale values and clear removed locations', () => {
  const item = { captureTime: 1, captureOffsetMs: 2, latitude: 3, longitude: 4 };
  const qi = [];
  qi[3] = 1556966096000;
  qi[4] = 0;
  qi[9] = [[488584000, 22945000], false, null, 1];
  assert.equal(applyQuotaEdits(item, qi), true);
  assert.deepEqual(item, {
    captureTime: 1556966096000,
    captureOffsetMs: 0,
    latitude: 48.8584,
    longitude: 2.2945,
  });
  const withoutEdits = [];
  withoutEdits[0] = 'key';
  assert.equal(applyQuotaEdits(item, withoutEdits), false);
  assert.equal(item.captureTime, undefined);
  assert.equal(item.latitude, undefined);
  assert.equal(item.longitude, undefined);
});

test('EXIF local time, offset, and subseconds follow the capture offset', () => {
  const captureTime = Date.parse('2019-05-04T10:34:56.789Z');
  assert.deepEqual(formatExifDateTime(captureTime, 7200000), {
    value: '2019:05:04 12:34:56',
    offset: '+02:00',
    subSeconds: '789',
  });
  assert.equal(formatExifDateTime(captureTime, -18000000).value, '2019:05:04 05:34:56');
  assert.equal(formatExifDateTime(captureTime, -18000000).offset, '-05:00');
  assert.equal(formatExifDateTime(captureTime, 0).subSeconds, '789');
  assert.equal(formatOffset(-19800000), '-05:30');
  assert.equal(formatUtcExifDateTime(captureTime), '2019:05:04 10:34:56');
});

test('ISO 6709 coordinates keep sign and fixed precision', () => {
  assert.equal(formatIso6709(48.8584, 2.2945), '+48.8584000+002.2945000/');
  assert.equal(formatIso6709(-33.8688, -151.2093), '-33.8688000-151.2093000/');
  assert.equal(isValidGps(0, 0), false);
  assert.equal(isValidGps(91, 0), false);
  assert.equal(isValidGps(0, 181), false);
  assert.equal(isValidGps(-33.8688, 151.2093), true);
});

test('write tags use EXIF for images and QuickTime for videos', () => {
  const media = {
    captureTime: Date.parse('2019-05-04T10:34:56Z'),
    captureOffsetMs: 7200000,
    latitude: 48.8584,
    longitude: 2.2945,
  };
  const image = buildWriteTags('.jpg', media);
  assert.equal(image.isVideo, false);
  assert.equal(image.tags['EXIF:DateTimeOriginal'], '2019:05:04 12:34:56');
  assert.equal(image.tags['EXIF:OffsetTimeOriginal'], '+02:00');
  assert.equal(image.tags['EXIF:GPSLatitude'], 48.8584);
  assert.equal(image.tags['EXIF:GPSLatitudeRef'], 'N');
  assert.equal(image.tags['EXIF:GPSLongitudeRef'], 'E');
  const video = buildWriteTags('.mp4', media);
  assert.equal(video.isVideo, true);
  assert.equal(video.tags['QuickTime:CreateDate'], '2019:05:04 10:34:56');
  assert.equal(video.tags['QuickTime:GPSCoordinates'], '+48.8584000+002.2945000/');
  assert.equal(video.tags['EXIF:DateTimeOriginal'], undefined);
});

test('writer receives tags and only the target file is modified', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gphotos-metadata-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'photo.jpg');
  fs.writeFileSync(file, 'original');
  const calls = [];
  const writer = async (target, tags, writeArgs) => { calls.push({ target, tags, writeArgs }); };
  const media = {
    captureTime: Date.parse('2019-05-04T10:34:56Z'),
    captureOffsetMs: 0,
    latitude: 48.8584,
    longitude: 2.2945,
  };
  const result = await writeMediaMetadata(file, media, { writer });
  assert.equal(result.applied, true);
  assert.equal(calls[0].target, file);
  assert.deepEqual(calls[0].writeArgs, ['-overwrite_original']);
  assert.equal(calls[0].tags['EXIF:GPSLatitude'], 48.8584);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - media.captureTime) < 10);

  const video = path.join(dir, 'clip.mp4');
  fs.writeFileSync(video, 'original');
  await writeMediaMetadata(video, media, { writer });
  assert.deepEqual(calls[1].writeArgs, ['-overwrite_original', '-api', 'QuickTimeUTC']);
  assert.match(calls[1].tags['QuickTime:GPSCoordinates'], /^\+48/);
});

test('empty metadata never invokes the writer', async () => {
  let called = false;
  const result = await writeMediaMetadata('photo.jpg', {}, { writer: async () => { called = true; } });
  assert.deepEqual(result, { applied: false, tags: {}, isVideo: false });
  assert.equal(called, false);
});
