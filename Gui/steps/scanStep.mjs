import { connectCdp } from '../lib/cdp.mjs';
import { getTokens, callRpc, enumerateAll, enumerateAlbumCached, batchQuotaInfo, listAllAlbums, clearAlbumsCache } from '../lib/rpc.mjs';
import { readManifest, writeManifest } from '../lib/manifest.mjs';
import { log, opStart, opEnd } from '../lib/sse.mjs';
import { downloadMissingItems, validAlbumIds } from './downloadStep.mjs';
import { activeBatchPlan, metadataPlan, migrationItems, needsRecovery, readBatchLimits, scanFilterPlan } from '../lib/batch.mjs';
import { hasScanFilters, matchesCaptureDate, matchesMediaType, readScanFilters } from '../lib/scanFilters.mjs';
import { applyQuotaEdits } from '../lib/mediaMetadata.mjs';
import { snapshotFavorites } from '../lib/favorites.mjs';

async function enumerateLibrary(cdp, tokens) {
  const items = [];
  await enumerateAll(cdp, tokens, {
    onPage: (p, total) => log(`Page ${p}: ${total} items`),
  }).then(r => items.push(...r));

  log('Scanning archive...');
  const archiveItems = await enumerateAll(cdp, tokens, {
    archive: true,
    onPage: (p, total) => log(`Archive page ${p}: ${total} items`),
  });
  log(`Archive: ${archiveItems.length} items`);

  const archivedKeys = new Set();
  for (const i of archiveItems) {
    if (i?.[0]) archivedKeys.add(i[0]);
    if (i?.[3]) archivedKeys.add(i[3]);
  }

  return { rawItems: [...items, ...archiveItems], albumToKeys: new Map(), albumTitleMap: new Map(), archivedKeys, archiveScanned: true };
}

async function enumerateSelectedAlbums(cdp, tokens, albumIds) {
  const allAlbums = await listAllAlbums(cdp, tokens);
  const albumTitleMap = new Map(allAlbums.map(a => [a.albumId, a.title]));
  const albumSharedMap = new Map(allAlbums.filter(a => a.isShared).map(a => [a.albumId, true]));
  const albumToKeys = new Map();
  const albumToForeignKeys = new Map(); // albumId → Set of keys where item has [20] (uploaded by someone else)
  const rawItems = [];
  for (const albumId of albumIds) {
    const title = albumTitleMap.get(albumId) || albumId.slice(-8);
    log(`Enumerating album "${title}"...`);
    const items = await enumerateAll(cdp, tokens, {
      albumId,
      onPage: (p, total) => log(`  Album page ${p}: ${total} items`),
    });
    rawItems.push(...items);
    albumToKeys.set(albumId, new Set(items.map(i => i?.[3] || i?.[0]).filter(Boolean)));
    albumToForeignKeys.set(albumId, new Set(
      items.filter(i => i?.[7]?.some(p => p?.[0] === 20)).map(i => i?.[3] || i?.[0]).filter(Boolean)
    ));
  }

  log('Scanning archive...');
  const archiveItems = await enumerateAll(cdp, tokens, {
    archive: true,
    onPage: (p, total) => log(`  Archive page ${p}: ${total} items`),
  });
  log(`Archive: ${archiveItems.length} items`);
  const archivedKeys = new Set();
  for (const i of archiveItems) {
    if (i?.[0]) archivedKeys.add(i[0]);
    if (i?.[3]) archivedKeys.add(i[3]);
  }

  return { rawItems, albumToKeys, albumToForeignKeys, albumSharedMap, albumTitleMap, archivedKeys, archiveScanned: true };
}

function deduplicateItems(rawItems) {
  const seen = new Set();
  return rawItems.filter(i => {
    const k = i?.[3] || i?.[0]; // prefer dedupKey, fallback to mediaKey
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function buildDedupMap(uniqueItems) {
  return new Map(uniqueItems.filter(i => i?.[0] && i?.[3]).map(i => [i[0], i[3]]));
}

function buildQuotaManifestEntries(quotaInfos, existingKeys, dedupMap, albumToKeys, albumTitleMap, archivedKeys = new Set(), archiveScanned = false, albumToForeignKeys = new Map(), albumSharedMap = new Map()) {
  const newEntries = [];
  for (const qi of quotaInfos) {
    const mediaKey = qi?.[0];
    if (!mediaKey) continue;
    if (qi?.[30]?.[0] !== 1) continue;
    const dedupKey = dedupMap.get(mediaKey) || null;
    const key = dedupKey || mediaKey;
    if (existingKeys.has(key)) continue;
    const itemAlbums = [];
    for (const [albumId, keys] of albumToKeys) {
      if (!keys.has(key)) continue;
      const isOtherOwner = albumToForeignKeys.get(albumId)?.has(key) ?? false;
      const isSharedAlbum = albumSharedMap.get(albumId) ?? false;
      itemAlbums.push({
        albumId, albumTitle: albumTitleMap.get(albumId) || '',
        ...(isSharedAlbum ? { isSharedAlbum: true } : {}),
        ...(isOtherOwner ? { isOtherOwner: true } : {}),
      });
    }
    const isArchived = archivedKeys.has(mediaKey) || (dedupKey && archivedKeys.has(dedupKey));
    newEntries.push({
      mediaKey,
      dedupKey,
      filename: qi?.[2] ?? '',
      sizeBytes: qi?.[5] ?? 0,
      consumesQuota: true,
      isOriginalQuality: qi?.[14] === 2,
      ...(archiveScanned ? { isArchived } : isArchived ? { isArchived: true } : {}),
      albums: itemAlbums.length > 0 ? itemAlbums : undefined,
    });
    existingKeys.add(key);
  }
  return newEntries;
}

async function saveAlbumMemberships(cdp, manifest, albumIds) {
  const targetSet = new Set(manifest.filter(i => i.consumesQuota).map(i => i.dedupKey));
  if (targetSet.size === 0) return;

  const tokens = await getTokens(cdp);
  const allAlbums = await listAllAlbums(cdp, tokens);
  const albumsToCheck = albumIds?.length
    ? allAlbums.filter(a => !albumIds.includes(a.albumId))
    : allAlbums;

  if (albumsToCheck.length === 0) return;

  log(`Checking ${albumsToCheck.length} album${albumsToCheck.length !== 1 ? 's' : ''} for memberships...`);
  const keyToItem = new Map(manifest.map(i => [i.dedupKey, i]));
  let found = 0;
  for (const { albumId, title, isShared } of albumsToCheck) {
    const albumItems = await enumerateAlbumCached(cdp, tokens, albumId);
    for (const rawItem of albumItems) {
      const key = rawItem?.[3];
      if (!key || !targetSet.has(key)) continue;
      const item = keyToItem.get(key);
      if (!item) continue;
      if (!item.albums) item.albums = [];
      if (!item.albums.find(a => a.albumId === albumId)) {
        const isOtherOwner = rawItem?.[7]?.some(p => p?.[0] === 20) ?? false;
        item.albums.push({
          albumId, albumTitle: title,
          ...(isShared ? { isSharedAlbum: true } : {}),
          ...(isOtherOwner ? { isOtherOwner: true } : {}),
        });
        found++;
      }
    }
  }
  if (found > 0) { writeManifest(manifest); log(`Saved ${found} album memberships.`, 'success'); }
  else log('No album memberships found.', 'info');
}

export async function scanStep({ albumIds } = {}) {
  clearAlbumsCache(); // fresh fetch on every explicit scan
  opStart('scan');
  const cdp = await connectCdp();
  try {
    const tokens = await getTokens(cdp);
    log(`Scanning... (account: ${tokens.path})`);

    const { rawItems, albumToKeys, albumToForeignKeys = new Map(), albumSharedMap = new Map(), albumTitleMap, archivedKeys = new Set(), archiveScanned = false } = albumIds?.length
      ? await enumerateSelectedAlbums(cdp, tokens, albumIds)
      : await enumerateLibrary(cdp, tokens);

    log(`Enumerated ${rawItems.length} items. Checking quota...`);
    const uniqueItems = deduplicateItems(rawItems);
    const dedupMap = buildDedupMap(uniqueItems);
    const uniqueKeys = uniqueItems.map(i => i?.[0]).filter(Boolean);
    const quotaInfos = await batchQuotaInfo(cdp, tokens, uniqueKeys);

    const manifest = readManifest();
    const existingKeys = new Set(manifest.map(m => m.dedupKey || m.mediaKey));
    const newEntries = buildQuotaManifestEntries(quotaInfos, existingKeys, dedupMap, albumToKeys, albumTitleMap, archivedKeys, archiveScanned, albumToForeignKeys, albumSharedMap);
    manifest.push(...newEntries);

    log('Saving favorite selections...');
    await snapshotFavorites(cdp, tokens, manifest.filter(i => i.consumesQuota));

    if (archivedKeys.size) {
      for (const item of manifest) {
        if (!item.isArchived && (archivedKeys.has(item.mediaKey) || (item.dedupKey && archivedKeys.has(item.dedupKey)))) {
          item.isArchived = true;
        }
      }
    }

    writeManifest(manifest);
    const archivedCount = manifest.filter(i => i.consumesQuota && i.isArchived).length;
    log(`Added ${newEntries.length} new quota items. Total quota: ${manifest.filter(i => i.consumesQuota).length}${archivedCount ? ` (${archivedCount} archived)` : ''}`, 'success');

    await saveAlbumMemberships(cdp, manifest, albumIds);

    const summary = `Done. ${manifest.filter(i => i.consumesQuota).length} quota items ready.`;
    log(summary, 'success');
    opEnd('scan', true, summary);
    return { ok: true, added: newEntries.length };
  } catch (err) {
    log(`Scan failed: ${err.message}`, 'error');
    opEnd('scan', false, err.message);
    return { ok: false, error: err.message };
  } finally { cdp.close(); }
}

async function enrichDedupKeys(cdp, tokens, manifest) {
  const needsEnrich = manifest.filter(i => !i.dedupKey);
  if (needsEnrich.length === 0) {
    log('All items already have dedupKeys.', 'success');
    return 0;
  }
  log(`Enriching ${needsEnrich.length} items...`);
  const targetKeys = new Set(needsEnrich.map(i => i.mediaKey));
  const found = new Map();
  let pageToken = null, page = 0;
  do {
    const payload = await callRpc(cdp, 'lcxiM', [pageToken, null, 500, null, 1, 1], tokens);
    const items = payload?.[0] ?? [];
    pageToken = payload?.[1] ?? null;
    page++;
    for (const item of items) {
      const key = item?.[0], dk = item?.[3];
      if (key && dk && targetKeys.has(key)) found.set(key, dk);
    }
    log(`  Page ${page}: ${found.size}/${targetKeys.size} found`);
    if (found.size === targetKeys.size) break;
  } while (pageToken);
  let enriched = 0;
  for (const item of manifest) {
    if (found.has(item.mediaKey)) { item.dedupKey = found.get(item.mediaKey); enriched++; }
  }
  writeManifest(manifest);
  const notFound = needsEnrich.length - enriched;
  log(`Enriched ${enriched}${notFound ? `, ${notFound} not found (may be archived)` : ''}.`, 'success');
  return enriched;
}

export async function scanFullStep({ albumIds, downloadOriginals = false, fetchEdits = false, limits, filters } = {}) {
  clearAlbumsCache(); // fresh fetch on every explicit scan
  const scanAll = !albumIds?.length;
  opStart('scan-full');
  let cdp;
  try {
    const scanFilters = readScanFilters(scanAll ? filters : undefined);
    const filtered = hasScanFilters(scanFilters);
    if (fetchEdits && !downloadOriginals) {
      throw new Error('Enable automatic downloads to fetch manual date and GPS edits');
    }
    if (downloadOriginals) {
      if (!scanAll && !validAlbumIds(albumIds)) throw new Error('Select valid albums or scan the whole library');
      readBatchLimits(limits);
    }
    cdp = await connectCdp();
    const tokens = await getTokens(cdp);
    const manifest = readManifest();
    const filterPlan = scanFilterPlan(manifest);
    const batch = activeBatchPlan(manifest);
    const sameFilters = scanAll && filterPlan && filterPlan.path === tokens.path &&
      JSON.stringify(filterPlan.filters) === JSON.stringify(scanFilters);
    if ((batch && (filtered || filterPlan) && !sameFilters) ||
        ((filtered || filterPlan) && !sameFilters && manifest.some(needsRecovery))) {
      throw new Error('Finish and reset the current migration before changing the scan filters');
    }
    const editsActive = Boolean(metadataPlan(manifest)?.write);
    if (downloadOriginals && fetchEdits !== editsActive && (batch || manifest.some(needsRecovery))) {
      throw new Error('Finish and reset the current migration before changing the date/GPS metadata option');
    }
    log(`Scanning... (account: ${tokens.path})`);

    const { rawItems, albumToKeys, albumToForeignKeys = new Map(), albumSharedMap = new Map(), albumTitleMap, archivedKeys = new Set(), archiveScanned = false } = scanAll
      ? await enumerateLibrary(cdp, tokens)
      : await enumerateSelectedAlbums(cdp, tokens, albumIds);

    const uniqueItems = deduplicateItems(rawItems.filter(i => matchesCaptureDate(i, scanFilters)));
    log(`${uniqueItems.length} unique items. Checking quota...`);

    const dedupMap = buildDedupMap(uniqueItems);
    const mediaKeys = uniqueItems.map(i => i?.[0]).filter(Boolean);
    const timeline = new Map(uniqueItems.map(i => [i[0], i]));
    const quotaInfos = (await batchQuotaInfo(cdp, tokens, mediaKeys)).filter(qi =>
      matchesMediaType(timeline.get(qi?.[0]), qi?.[2] ?? '', scanFilters));

    const existingKeys = new Set(manifest.map(m => m.dedupKey || m.mediaKey));
    const newEntries = buildQuotaManifestEntries(quotaInfos, existingKeys, dedupMap, albumToKeys, albumTitleMap, archivedKeys, archiveScanned, albumToForeignKeys, albumSharedMap);
    manifest.push(...newEntries);

    log('Saving favorite selections...');
    await snapshotFavorites(cdp, tokens, manifest.filter(i => i.consumesQuota));

    if (fetchEdits) {
      const quotaByKey = new Map(quotaInfos.filter(qi => qi?.[0]).map(qi => [qi[0], qi]));
      for (const item of manifest) {
        const qi = quotaByKey.get(item.mediaKey);
        if (qi) applyQuotaEdits(item, qi);
      }
    }

    const matchingQuota = quotaInfos.filter(qi => qi?.[30]?.[0] === 1);
    const matchingIds = new Set(matchingQuota.map(qi => dedupMap.get(qi[0]) || qi[0]));
    const matchingMediaKeys = new Set(matchingQuota.map(qi => qi[0]));
    if (filtered || filterPlan) {
      for (const item of manifest) {
        delete item.scanFilterPlan;
        if (filtered && (matchingMediaKeys.has(item.mediaKey) || matchingIds.has(item.dedupKey || item.mediaKey) ||
            (sameFilters && item.inScanFilter && needsRecovery(item)))) item.inScanFilter = true;
        else delete item.inScanFilter;
      }
      if (filtered && manifest.length) manifest[0].scanFilterPlan = { path: tokens.path, filters: scanFilters };
    }

    if (archivedKeys.size) {
      for (const item of manifest) {
        if (!item.isArchived && (archivedKeys.has(item.mediaKey) || (item.dedupKey && archivedKeys.has(item.dedupKey)))) {
          item.isArchived = true;
        }
      }
    }

    if (downloadOriginals) {
      for (const item of manifest) { if (item.metadataPlan) delete item.metadataPlan; }
      if (fetchEdits && manifest.length) manifest[0].metadataPlan = { write: true };
    }

    writeManifest(manifest);
    const archivedCount = manifest.filter(i => i.consumesQuota && i.isArchived).length;
    log(`Scan: ${newEntries.length} new quota items. Total: ${manifest.filter(i => i.consumesQuota).length}${archivedCount ? ` (${archivedCount} archived)` : ''}`, 'success');

    await enrichDedupKeys(cdp, tokens, manifest);
    await saveAlbumMemberships(cdp, manifest, albumIds);

    const download = downloadOriginals ? await downloadMissingItems(cdp, tokens, manifest, filtered
      ? uniqueItems.filter(i => matchingMediaKeys.has(i[0])) : rawItems, { albumIds, limits, filters: scanFilters }) : null;
    const totalQuota = migrationItems(manifest).filter(i => i.consumesQuota).length;
    const summary = `Scan complete. ${totalQuota} quota items found.${download ? ` ${download.summary}` : ''}`;
    const ok = download?.ok ?? true;
    opEnd('scan-full', ok, summary);
    return { ok, added: newEntries.length, download };
  } catch (err) {
    log(`Scan failed: ${err.message}`, 'error');
    opEnd('scan-full', false, err.message);
    return { ok: false, error: err.message };
  } finally { cdp?.close(); }
}
