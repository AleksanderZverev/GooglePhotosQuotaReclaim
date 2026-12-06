export function readBatchLimits({ maxItems, maxGB } = {}) {
  if (maxItems != null && (!Number.isSafeInteger(maxItems) || maxItems < 1)) {
    throw new Error('Maximum items must be a positive whole number');
  }
  const maxBytes = maxGB == null ? null : Math.floor(maxGB * 1_000_000_000);
  if (maxGB != null && (typeof maxGB !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error('Maximum GB must be a positive number (at least one byte)');
  }
  return { maxItems: maxItems ?? null, maxBytes };
}

export function activeBatchItems(manifest) {
  return manifest.filter(i => i.downloadBatch);
}

export function activeBatchPlan(manifest) {
  return manifest.find(i => i.batchPlan)?.batchPlan;
}

export function migrationItems(manifest) {
  if (activeBatchPlan(manifest)) return activeBatchItems(manifest);
  return scanFilterPlan(manifest) ? manifest.filter(i => i.inScanFilter) : manifest;
}

export function scanFilterPlan(manifest) {
  return manifest.find(i => i.scanFilterPlan)?.scanFilterPlan;
}

export function metadataPlan(manifest) {
  return manifest.find(i => i.metadataPlan)?.metadataPlan;
}

export function needsRecovery(item) {
  return Boolean(item.trashAttemptedAt || (item.trashedAt || item.reuploadComplete) && (!item.verified ||
    (item.isFavorite && !item.favoriteRestored) ||
    (item.isArchived && !item.archivedRestored) ||
    (item.albums?.some(a => !a.isOtherOwner) && !item.albumsRestored)));
}
