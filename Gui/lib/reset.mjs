import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { needsRecovery } from './batch.mjs';

export function resetMigration(manifestFile, downloadsDir, { force = false, removeDownloads = false } = {}) {
  if (!fs.existsSync(manifestFile)) return 0;
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (!Array.isArray(manifest)) throw new Error('Invalid manifest; reset aborted');
  if (force !== true && manifest.some(needsRecovery)) {
    throw new Error('Reset blocked: verify and restore any already-trashed items first. Your recovery files and manifest were kept.');
  }

  const root = path.resolve(downloadsDir, 'automatic');
  const files = new Set();
  if (removeDownloads === true && fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    for (const item of manifest) {
      if (typeof item.downloadedAs !== 'string' || typeof item.mediaKey !== 'string') continue;
      const file = path.resolve(item.downloadedAs);
      const dir = path.dirname(file);
      const id = createHash('sha256').update(item.mediaKey).digest('hex').slice(0, 20);
      // Recognize files produced by the automatic downloader even in older manifests.
      if (path.dirname(dir) !== root || !/^item-[A-Za-z0-9]{6}$/.test(path.basename(dir)) ||
          !path.basename(file).startsWith(`gp-${id}-`)) continue;
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
          fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) files.add(file);
    }
  }

  for (const file of files) {
    fs.unlinkSync(file);
    try { fs.rmdirSync(path.dirname(file)); }
    catch (err) { if (err.code !== 'ENOTEMPTY') throw err; }
  }
  fs.unlinkSync(manifestFile);
  return files.size;
}
