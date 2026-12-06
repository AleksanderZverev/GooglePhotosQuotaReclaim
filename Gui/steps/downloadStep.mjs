import { connectCdp } from '../lib/cdp.mjs';
import { getTokens, enumerateAll } from '../lib/rpc.mjs';
import { readManifest, writeManifest } from '../lib/manifest.mjs';
import { DOWNLOADS_DIR } from '../lib/config.mjs';
import { downloadOriginal, DownloadBudgetError } from '../lib/download.mjs';
import { checkedDownloadBytes, removeAutomaticFiles } from '../lib/downloadFiles.mjs';
import { activeBatchItems, activeBatchPlan, needsRecovery, readBatchLimits, scanFilterPlan } from '../lib/batch.mjs';
import { hasScanFilters, readScanFilters } from '../lib/scanFilters.mjs';
import { isStopRequested, log, opStart, opEnd } from '../lib/sse.mjs';

export async function downloadMissingItems(cdp, tokens, manifest, albumItems, { albumIds, limits = {}, filters } = {}) {
  const requested = readBatchLimits(limits);
  const active = activeBatchItems(manifest);
  const filterPlan = scanFilterPlan(manifest);
  const scanFilters = readScanFilters(filters ?? (albumIds?.length ? undefined : filterPlan?.filters));
  const filtered = hasScanFilters(scanFilters);
  if (manifest.length && (filterPlan || filtered) && (albumIds?.length || !filterPlan || filterPlan.path !== tokens.path ||
      JSON.stringify(filterPlan.filters) !== JSON.stringify(scanFilters))) {
    throw new Error('Run Scan & Prepare with these filters before downloading');
  }
  const scope = JSON.stringify([tokens.path, albumIds?.length ? [...new Set(albumIds)].sort() : null]);
  let batch = activeBatchPlan(manifest);
  if (batch) {
    if (batch.scope !== scope) throw new Error('Resume with the same account and scan scope, or finish and reset the active batch');
    if ((requested.maxItems != null && requested.maxItems !== batch.maxItems) ||
        (requested.maxBytes != null && requested.maxBytes !== batch.maxBytes)) {
      throw new Error('The active batch keeps its original limits. Finish and reset it before changing limits.');
    }
    if (active.some(i => i.trashAttemptedAt || i.trashedAt || i.reuploadComplete)) throw new Error('Finish and reset the active batch before downloading more');
  } else if (requested.maxItems != null || requested.maxBytes != null) {
    if (manifest.some(needsRecovery)) throw new Error('Finish any earlier migration before starting a bounded batch');
    batch = { scope, ...requested };
    if (manifest.length) {
      manifest[0].batchPlan = batch;
      writeManifest(manifest);
    }
  }
  const mediaKeys = new Set(albumItems.map(i => i?.[0]).filter(Boolean));
  const dedupKeys = new Set(albumItems.map(i => i?.[3]).filter(Boolean));
  const candidates = manifest.filter(i => i.consumesQuota && !i.trashAttemptedAt && !i.trashedAt && !i.reuploadComplete &&
    (!filtered || i.inScanFilter) &&
    (mediaKeys.has(i.mediaKey) || (i.dedupKey && dedupKeys.has(i.dedupKey))));
  const seen = new Set();
  const activeSet = new Set(active);
  let count = active.length;
  let bytes = 0;
  const sizes = new Map();
  for (const item of new Set([...active, ...candidates])) {
    if (isStopRequested()) break;
    if (!item.downloaded || !item.downloadedAs) continue;
    const size = await checkedDownloadBytes(item);
    sizes.set(item, size);
    if (size > 0) {
      if (activeSet.has(item)) bytes += size;
      seen.add(item.dedupKey || item.mediaKey);
    }
  }
  let downloaded = 0, errors = 0, deferred = 0, limited = false;
  log(`Checking downloads for ${candidates.length} quota-consuming items in ${albumIds?.length ? 'selected albums' : 'the library'}.`);
  for (const [index, item] of candidates.entries()) {
    if (isStopRequested()) break;
    const key = item.dedupKey || item.mediaKey;
    if (seen.has(key)) continue;
    seen.add(key);
    const remaining = batch?.maxBytes == null ? Infinity : batch.maxBytes - bytes;
    if (remaining <= 0 || (batch?.maxItems != null && count >= batch.maxItems && !activeSet.has(item))) {
      limited = true;
      continue;
    }
    if (item.sizeBytes > remaining) { deferred++; continue; }
    const label = item.filename || item.mediaKey;
    log(`[${index + 1}/${candidates.length}] Downloading ${label}...`);
    let result;
    try { result = await downloadOriginal(cdp, tokens, item, DOWNLOADS_DIR, undefined, remaining); }
    catch (err) {
      if (err instanceof DownloadBudgetError) {
        deferred++;
        log(`Will not fit in this batch: ${label}`, 'warn');
        continue;
      }
      errors++;
      log(`Could not download ${label}: ${err.message}`, 'error');
      continue;
    }
    const previous = item.automaticDownload && item.downloadedAs && !sizes.get(item) ? { ...item } : null;
    Object.assign(item, result);
    item.downloaded = true;
    item.automaticDownload = true;
    if (batch) {
      item.downloadBatch = true;
      if (!activeSet.has(item)) count++;
      bytes += result.downloadFiles.reduce((sum, file) => sum + file.size, 0);
    }
    writeManifest(manifest);
    if (previous) {
      try { removeAutomaticFiles(previous, DOWNLOADS_DIR); }
      catch { log(`Could not clean up the previous incomplete download for ${label}`, 'warn'); }
    }
    if (item.motionKind === 'unsupported-motion') log(`Saved ${label}, but its motion format is not supported for reupload`, 'warn');
    else if (item.motionKind) log(`Saved ${label} as a Motion Photo`);
    downloaded++;
  }
  const stopped = isStopRequested();
  const summary = `Downloaded ${downloaded} original(s); ${errors} failed${stopped ? '; stopped' : ''}.` +
    (batch ? ` Batch: ${count} item(s), ${(bytes / 1e9).toFixed(3)} GB.${limited ? ' Batch limit reached.' : ''}${deferred ? ` ${deferred} item(s) did not fit.` : ''}` : '');
  return { ok: !errors && !stopped, downloaded, errors, stopped, limited, deferred, summary };
}

export function validAlbumIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && /^[\w-]+$/.test(id));
}

export async function downloadAlbumsStep({ albumIds, scanAll = false, limits, filters } = {}) {
  opStart('download-albums');
  let cdp;
  try {
    if (scanAll !== true && !validAlbumIds(albumIds)) throw new Error('Select at least one valid album or enable Scan all library');
    readBatchLimits(limits);
    cdp = await connectCdp();
    const tokens = await getTokens(cdp);
    const albumItems = [];
    const scopes = scanAll === true ? [{}, { archive: true }] : [...new Set(albumIds)].map(albumId => ({ albumId }));
    for (const options of scopes) {
      if (isStopRequested()) break;
      const items = await enumerateAll(cdp, tokens, options);
      for (const item of items) albumItems.push(item);
    }
    const result = await downloadMissingItems(cdp, tokens, readManifest(), albumItems, {
      albumIds: scanAll === true ? undefined : albumIds, limits, filters: scanAll === true ? filters : undefined,
    });
    opEnd('download-albums', result.ok, result.summary);
    return result;
  } catch (err) {
    opEnd('download-albums', false, err.message);
    return { ok: false, error: err.message };
  } finally { cdp?.close(); }
}
