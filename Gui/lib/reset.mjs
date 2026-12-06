import fs from 'node:fs';
import { needsRecovery } from './batch.mjs';
import { removeAutomaticFiles } from './downloadFiles.mjs';

export function resetMigration(manifestFile, downloadsDir, { force = false, removeDownloads = false } = {}) {
  if (!fs.existsSync(manifestFile)) return 0;
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (!Array.isArray(manifest)) throw new Error('Invalid manifest; reset aborted');
  if (force !== true && manifest.some(needsRecovery)) {
    throw new Error('Reset blocked: verify and restore any already-trashed items first. Your recovery files and manifest were kept.');
  }

  let removed = 0;
  if (removeDownloads === true) for (const item of manifest) removed += removeAutomaticFiles(item, downloadsDir);
  fs.unlinkSync(manifestFile);
  return removed;
}
