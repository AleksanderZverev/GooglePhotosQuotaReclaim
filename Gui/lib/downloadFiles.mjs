import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export async function describeDownload(file) {
  let size = 0;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { path: file, size, sha256: hash.digest('hex') };
}

export async function checkedDownloadBytes(item) {
  if (!item.downloadedAs) return 0;
  try {
    if (!item.downloadFiles) { // existing manifests and manually matched files
      const st = fs.statSync(item.downloadedAs, { throwIfNoEntry: false });
      return st?.isFile() ? st.size : 0;
    }
    if (!item.downloadFiles.some(file => file.path === item.downloadedAs)) return 0;
    let total = 0;
    for (const { path: file, size, sha256 } of item.downloadFiles) {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile() || size <= 0 || st.size !== size) return 0;
      const actual = await describeDownload(file);
      if (actual.size !== size || actual.sha256 !== sha256) return 0;
      total += size;
    }
    return total;
  } catch { return 0; }
}

export function removeAutomaticFiles(item, downloadsDir) {
  if (typeof item.mediaKey !== 'string') return 0;
  const root = path.resolve(downloadsDir, 'automatic');
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return 0;
  const id = createHash('sha256').update(item.mediaKey).digest('hex').slice(0, 20);
  let removed = 0;
  for (const name of new Set([item.downloadedAs, ...(item.downloadFiles || []).map(f => f.path)])) {
    if (typeof name !== 'string') continue;
    const file = path.resolve(name);
    const dir = path.dirname(file);
    if (path.dirname(dir) !== root || !/^item-[A-Za-z0-9]{6}$/.test(path.basename(dir)) ||
        !path.basename(file).startsWith(`gp-${id}-`) ||
        !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    fs.unlinkSync(file);
    removed++;
    try { fs.rmdirSync(dir); }
    catch (err) { if (err.code !== 'ENOTEMPTY') throw err; }
  }
  return removed;
}
