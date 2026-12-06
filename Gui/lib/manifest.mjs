import fs from 'fs';
import { MANIFEST_FILE } from './config.mjs';
import { activeBatchPlan, metadataPlan, migrationItems, scanFilterPlan } from './batch.mjs';

export function readManifest() {
  if (!fs.existsSync(MANIFEST_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch { return []; }
}

export function writeManifest(data) {
  const temp = `${MANIFEST_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, MANIFEST_FILE);
}

export function manifestStats(manifest) {
  const items = migrationItems(manifest);
  const batch = activeBatchPlan(manifest);
  return {
    total: manifest.length,
    quota: items.filter(i => i.consumesQuota).length,
    downloaded: items.filter(i => i.downloaded).length,
    enriched: items.filter(i => i.dedupKey).length,
    albumsSaved: items.filter(i => i.albums !== undefined).length,
    trashed: items.filter(i => i.reuploadComplete).length,
    pendingPush: items.filter(i => i.trashedAt && i.downloadedAs && !i.reuploadComplete).length,
    verified: items.filter(i => i.verified === true).length,
    restored: items.filter(i => i.albumsRestored).length,
    favoritesSaved: items.filter(i => i.isFavorite === true).length,
    favoritesRestored: items.filter(i => i.favoriteRestored === true).length,
    favoritesPending: items.filter(i => i.verified && i.isFavorite && !i.favoriteRestored).length,
    ...(batch ? { batch: { maxItems: batch.maxItems, maxBytes: batch.maxBytes } } : {}),
    ...(scanFilterPlan(manifest) ? { filters: scanFilterPlan(manifest).filters } : {}),
    metadataEdits: Boolean(metadataPlan(manifest)?.write),
  };
}
