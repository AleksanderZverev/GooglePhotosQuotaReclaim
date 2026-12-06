import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { callRpc } from './rpc.mjs';
import { compatibleExtension, detectExtension, readPrefix, specialMotionExtension } from './mediaFormat.mjs';
import { MAX_MOTION_BYTES, motionVideoOffset, prepareLivePhoto } from './motionPhoto.mjs';
import { describeDownload } from './downloadFiles.mjs';

function googleDownloadUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'photos.google.com' || url.hostname.endsWith('.googleusercontent.com') ||
         url.hostname.endsWith('.usercontent.google.com'))) return url;
  } catch {}
  return null;
}

function signedDownloadUrl(payload) {
  const urls = new Set();
  function collect(value) {
    if (Array.isArray(value)) value.forEach(collect);
    else {
      const url = googleDownloadUrl(value);
      if (url) urls.add(url.href);
    }
  }
  collect(payload);
  if (urls.size !== 1) throw new Error('Google Photos did not return a single original download URL');
  return new URL([...urls][0]);
}

async function fetchMedia(cdp, url, fetchFile, signal) {
  for (let redirects = 0; redirects < 5; redirects++) {
    const { cookies } = await cdp.send('Network.getCookies', { urls: [url.href] });
    const cookie = (cookies || []).map(({ name, value }) => `${name}=${value}`).join('; ');
    let response;
    try { response = await fetchFile(url, { redirect: 'manual', signal, headers: cookie ? { cookie } : {} }); }
    catch { throw new Error('Could not fetch the original from Google Photos'); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      try { url = location && googleDownloadUrl(new URL(location, url).href); }
      catch { url = null; }
      if (!url) throw new Error('Google Photos redirected outside the supported download hosts');
      continue;
    }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !response.body || !type ||
        !/^(?:image\/|video\/|audio\/|application\/(?:octet-stream|force-download|zip|x-zip-compressed)$)/.test(type)) {
      await response.body?.cancel();
      throw new Error(`Google Photos did not return a media file (HTTP ${response.status}, ${type || 'no content type'})`);
    }
    return response;
  }
  throw new Error('Too many redirects while downloading media');
}

export class DownloadBudgetError extends Error {}

export async function downloadOriginal(cdp, tokens, item, downloadsDir, fetchFile = fetch, maxBytes = Infinity) {
  const prefix = tokens.path.match(/^\/u\/\d+/)?.[0] || '';
  const payload = await callRpc(cdp, 'pLFTfd', [[item.mediaKey], [1]], tokens,
    { sourcePath: `${prefix}/photo/${encodeURIComponent(item.mediaKey)}` });
  const url = signedDownloadUrl(payload);
  const original = path.win32.basename(item.filename || '');
  const ext = path.extname(original);
  const special = specialMotionExtension.test(ext);
  const stem = (ext && !special ? original.slice(0, -ext.length) : original)
    .replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(0, 60) || 'media';
  const id = createHash('sha256').update(item.mediaKey).digest('hex').slice(0, 20);
  const root = path.resolve(downloadsDir, 'automatic');
  await fs.mkdir(root, { recursive: true });
  const destDir = await fs.mkdtemp(path.join(root, 'item-'));
  const stemPath = path.join(destDir, `gp-${id}-${stem}`);
  const partial = `${stemPath}.part`;
  try {
    const signal = AbortSignal.timeout(30 * 60 * 1000);
    const response = await fetchMedia(cdp, url, fetchFile, signal);
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    const zipType = /^application\/(?:zip|x-zip-compressed)\b/i.test(response.headers.get('content-type'));
    const cap = zipType ? Math.min(maxBytes, MAX_MOTION_BYTES) : maxBytes;
    const expected = length !== null && (!encoding || encoding === 'identity') ? Number(length) : null;
    if (expected !== null && expected > cap) {
      await response.body.cancel();
      if (expected > maxBytes) throw new DownloadBudgetError('Original exceeds the remaining download budget');
      throw new Error('Live Photo ZIP exceeds the download limit');
    }
    let size = 0;
    const limit = new Transform({ transform(chunk, _, callback) {
      size += chunk.length;
      if (size > maxBytes) callback(new DownloadBudgetError('Original exceeds the remaining download budget'));
      else if (size > cap) callback(new Error('Live Photo ZIP exceeds the download limit'));
      else callback(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(partial, { flags: 'wx' }), { signal });
    if (size === 0 || (expected !== null && size !== expected)) {
      throw new Error('Downloaded file is empty or incomplete');
    }
    const header = await readPrefix(partial);
    const isZip = header.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'));
    let dest, files, motionKind;
    if (zipType || isZip) {
      if (!isZip || size > MAX_MOTION_BYTES) throw new Error('Invalid or oversized Live Photo ZIP');
      ({ dest, files, motionKind } = await prepareLivePhoto(partial, stemPath, maxBytes,
        () => new DownloadBudgetError('Live Photo originals and prepared copy exceed the remaining download budget')));
      await fs.unlink(partial);
    } else {
      const detected = detectExtension(header);
      const localExt = compatibleExtension(original, detected);
      if (!localExt) throw new Error('Original filename and contents have no usable media extension');
      const videoOffset = detected === '.jpg' ? await motionVideoOffset(partial) : null;
      motionKind = videoOffset > 0 ? 'native-motion-jpeg' : special || videoOffset === 0 || /\.mp\.jpe?g$/i.test(original)
        ? 'unsupported-motion' : undefined;
      dest = `${stemPath}${localExt}`;
      await fs.rename(partial, dest);
      files = [dest];
    }
    const downloadFiles = await Promise.all(files.map(describeDownload));
    return { downloadedAs: dest, downloadFiles, motionKind };
  } catch (err) {
    await fs.rm(destDir, { recursive: true, force: true });
    throw err;
  }
}

export async function verifyCloudMotion(cdp, tokens, item) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gphotos-verify-'));
  try {
    const { motionKind } = await downloadOriginal(cdp, tokens, item, dir, fetch, MAX_MOTION_BYTES * 2);
    return Boolean(motionKind && motionKind !== 'unsupported-motion');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
