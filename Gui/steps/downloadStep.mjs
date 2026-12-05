import fs from 'node:fs';
import { connectCdp } from '../lib/cdp.mjs';
import { getTokens, enumerateAll } from '../lib/rpc.mjs';
import { readManifest, writeManifest } from '../lib/manifest.mjs';
import { DOWNLOADS_DIR } from '../lib/config.mjs';
import { downloadOriginal } from '../lib/download.mjs';
import { isStopRequested, log, opStart, opEnd } from '../lib/sse.mjs';

export async function downloadMissingItems(cdp, tokens, manifest, albumItems) {
  const mediaKeys = new Set(albumItems.map(i => i?.[0]).filter(Boolean));
  const dedupKeys = new Set(albumItems.map(i => i?.[3]).filter(Boolean));
  const isLocalFile = item => item.downloaded === true && item.downloadedAs &&
    fs.statSync(item.downloadedAs, { throwIfNoEntry: false })?.isFile();
  const candidates = manifest.filter(i => i.consumesQuota && !i.trashedAt && !i.reuploadComplete &&
    (mediaKeys.has(i.mediaKey) || (i.dedupKey && dedupKeys.has(i.dedupKey))));
  const seen = new Set(candidates.filter(isLocalFile).map(i => i.dedupKey || i.mediaKey));
  let downloaded = 0, errors = 0;
  log(`Checking downloads for ${candidates.length} quota-consuming items from selected albums.`);
  for (const [index, item] of candidates.entries()) {
    if (isStopRequested()) break;
    const key = item.dedupKey || item.mediaKey;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = item.filename || item.mediaKey;
    log(`[${index + 1}/${candidates.length}] Downloading ${label}...`);
    let dest;
    try { dest = await downloadOriginal(cdp, tokens, item, DOWNLOADS_DIR); }
    catch (err) {
      errors++;
      log(`Could not download ${label}: ${err.message}`, 'error');
      continue;
    }
    item.downloadedAs = dest;
    item.downloaded = true;
    writeManifest(manifest);
    downloaded++;
  }
  const stopped = isStopRequested();
  const summary = `Downloaded ${downloaded} original(s); ${errors} failed${stopped ? '; stopped' : ''}.`;
  return { ok: !errors && !stopped, downloaded, errors, stopped, summary };
}

export function validAlbumIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && /^[\w-]+$/.test(id));
}

export async function downloadAlbumsStep({ albumIds } = {}) {
  opStart('download-albums');
  let cdp;
  try {
    if (!validAlbumIds(albumIds)) throw new Error('Select at least one valid album');
    cdp = await connectCdp();
    const tokens = await getTokens(cdp);
    const albumItems = [];
    for (const albumId of new Set(albumIds)) {
      if (isStopRequested()) break;
      const items = await enumerateAll(cdp, tokens, { albumId });
      for (const item of items) albumItems.push(item);
    }
    const result = await downloadMissingItems(cdp, tokens, readManifest(), albumItems);
    opEnd('download-albums', result.ok, result.summary);
    return result;
  } catch (err) {
    opEnd('download-albums', false, err.message);
    return { ok: false, error: err.message };
  } finally { cdp?.close(); }
}
