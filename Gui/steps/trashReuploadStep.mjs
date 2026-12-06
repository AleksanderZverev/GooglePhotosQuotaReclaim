import fs from 'fs';
import path from 'path';
import { connectCdp } from '../lib/cdp.mjs';
import { getTokens, enumerateAll, listAllAlbums, quotaInfo } from '../lib/rpc.mjs';
import { readManifest, writeManifest } from '../lib/manifest.mjs';
import { metadataPlan, migrationItems } from '../lib/batch.mjs';
import { applyQuotaEdits, hasEdits, writeMediaMetadata } from '../lib/mediaMetadata.mjs';
import { snapshotFavorites } from '../lib/favorites.mjs';
import { adb, adbAsync, checkAdb, safeName, pixelMediaPath, scanPixelMedia } from '../lib/adb.mjs';
import { log, opStart, opEnd, isStopRequested } from '../lib/sse.mjs';

async function saveAlbumMembershipsForItems(cdp, tokens, manifest, itemsNeedingAlbums) {
  log(`Saving album memberships for ${itemsNeedingAlbums.length} items...`);
  const albums = await listAllAlbums(cdp, tokens);
  log(`Found ${albums.length} albums.`);
  const targetKeys = new Set(itemsNeedingAlbums.map(i => i.mediaKey));
  const keyToItem = new Map(manifest.map(i => [i.mediaKey, i]));
  for (let i = 0; i < albums.length; i++) {
    const { albumId, title } = albums[i];
    const albumItems = await enumerateAll(cdp, tokens, { albumId });
    for (const rawItem of albumItems) {
      const key = rawItem?.[0];
      if (!key || !targetKeys.has(key)) continue;
      const item = keyToItem.get(key);
      if (!item) continue;
      if (!item.albums) item.albums = [];
      if (!item.albums.find(a => a.albumId === albumId))
        item.albums.push({ albumId, albumTitle: title });
    }
    if ((i + 1) % 10 === 0) log(`  Albums: ${i + 1}/${albums.length}`);
  }
  writeManifest(manifest);
  log('Album memberships saved.', 'success');
}

async function trashPhoto(cdp, tokens, dedupKey) {
  const tr = await cdp.evaluate(`
    (async () => {
      const d = [null, 1, [${JSON.stringify(dedupKey)}], 3];
      const w = [[['XwAOJf', JSON.stringify(d), null, 'generic']]];
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(w)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
      const p = new URLSearchParams({ rpcids: 'XwAOJf', 'source-path': '/photos', 'f.sid': ${JSON.stringify(tokens.fsid)}, bl: ${JSON.stringify(tokens.bl)}, pageId: 'none', rt: 'c' });
      const r = await fetch(${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + p, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body,
      });
      const t = await r.text();
      return { status: r.status, hasError: t.includes('"er"'), body: t };
    })()`);
  if (tr.status !== 200 || tr.hasError) throw new Error(`Trash status=${tr.status} body=${tr.body}`);
}

async function permanentDeleteFromTrash(cdp, tokens, dedupKey) {
  const r = await cdp.evaluate(`
    (async () => {
      const d = [null, 2, [${JSON.stringify(dedupKey)}], 2];
      const w = [[['XwAOJf', JSON.stringify(d), null, 'generic']]];
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(w)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
      const p = new URLSearchParams({ rpcids: 'XwAOJf', 'source-path': '/trash', 'f.sid': ${JSON.stringify(tokens.fsid)}, bl: ${JSON.stringify(tokens.bl)}, pageId: 'none', rt: 'c' });
      const resp = await fetch(${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + p, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body,
      });
      const t = await resp.text();
      return { status: resp.status, hasError: t.includes('"er"'), body: t };
    })()`);
  if (r.status !== 200 || r.hasError) throw new Error(`XwAOJf/trash status=${r.status} hasError=${r.hasError} body=${r.body}`);
}

export async function repushStep({ concurrency = 3 } = {}) {
  opStart('repush');
  if (!checkAdb()) {
    const msg = 'No ADB device connected';
    log(msg, 'error');
    opEnd('repush', false, msg);
    return { ok: false, error: msg };
  }
  try {
    const manifest = readManifest();
    const writeMetadata = Boolean(metadataPlan(manifest)?.write);
    const items = migrationItems(manifest).filter(i => i.trashedAt && i.downloadedAs && !i.reuploadComplete);
    if (!items.length) {
      const msg = 'No trashed items to repush';
      log(msg, 'success');
      opEnd('repush', true, msg);
      return { ok: true, done: 0 };
    }
    const missing = items.filter(i => !fs.existsSync(i.downloadedAs));
    if (missing.length) log(`Warning: ${missing.length} files missing from disk (will be skipped).`, 'warn');
    const toPush = items.filter(i => fs.existsSync(i.downloadedAs));
    if (!toPush.length) {
      const msg = 'All files missing from disk — nothing to push';
      log(msg, 'error');
      opEnd('repush', false, msg);
      return { ok: false, error: msg };
    }
    const poolSize = Math.max(1, Math.min(concurrency, 10));
    log(`Repushing ${toPush.length} items to Pixel (concurrency: ${poolSize}).`);
    let counter = 0, done = 0, errors = 0, halted = false;
    const iter = toPush[Symbol.iterator]();
    async function worker() {
      for (;;) {
        if (halted || isStopRequested()) break;
        const { value: item, done: d } = iter.next();
        if (d) break;
        const n = ++counter;
        const label = item.filename || item.mediaKey.slice(0, 16);
        try {
          log(`[${n}/${toPush.length}] Pushing ${label}...`);
          await pushPhotoToPixel(item, { writeMetadata });
          item.reuploadComplete = true;
          item.reuploadedAt = new Date().toISOString();
          delete item.trashError;
          delete item.pixelCleanedAt;
          done++;
          log(`  ✓ ${label}`);
        } catch (err) {
          log(`  ✗ ${label}: ${err.message}`, 'error');
          item.trashError = err.message;
          halted = true;
          errors++;
        }
        writeManifest(manifest);
      }
    }
    await Promise.all(Array.from({ length: poolSize }, worker));
    writeManifest(manifest);
    try {
      adb('shell am force-stop com.google.android.apps.photos');
      adb('shell am start -a android.intent.action.MAIN -n com.google.android.apps.photos/.home.HomeActivity');
      log('Photos app restarted.', 'success');
    } catch (err) { log(`Could not restart Photos: ${err.message}`, 'warn'); }
    const summary = `Repushed ${done}/${toPush.length} items${errors ? `, ${errors} errors` : ''}.`;
    log(summary, errors > 0 ? 'warn' : 'success');
    opEnd('repush', errors === 0 && done === toPush.length, summary);
    return { ok: errors === 0 && done === toPush.length, done, errors };
  } catch (err) {
    log(`Repush failed: ${err.message}`, 'error');
    opEnd('repush', false, err.message);
    return { ok: false, error: err.message };
  }
}

export function stripExifThumbnail(buf) {
  if (buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF || buf[3] !== 0xE0) return buf;
  const app0Len = buf.readUInt16BE(4);
  const app1Off = 2 + 2 + app0Len;
  if (buf[app1Off] !== 0xFF || buf[app1Off + 1] !== 0xE1) return buf;
  const app1Len = buf.readUInt16BE(app1Off + 2);
  if (app1Len < 1000) return buf; // маленький EXIF — thumbnail точно нет
  const tiffBase = app1Off + 10; // marker(2) + len(2) + "Exif\0\0"(6)
  if (buf.slice(tiffBase, tiffBase + 2).toString('ascii') !== 'MM') return buf;
  const ifd0Off = buf.readUInt32BE(tiffBase + 4);
  const count   = buf.readUInt16BE(tiffBase + ifd0Off);
  const ifd1PtrOff = tiffBase + ifd0Off + 2 + count * 12;
  if (ifd1PtrOff + 4 > buf.length) return buf;
  const ifd1TiffOff = buf.readUInt32BE(ifd1PtrOff);
  if (ifd1TiffOff === 0) return buf; // уже нет thumbnail

  // Обрезаем APP1 прямо перед IFD1 — полностью удаляем thumbnail из файла
  const fixed = Buffer.from(buf);
  fixed.writeUInt32BE(0, ifd1PtrOff); // обнуляем указатель
  const newApp1Len  = (tiffBase - app1Off - 2) + ifd1TiffOff; // len_field(2) + Exif\0\0(6) + TIFF до IFD1
  const newApp1End  = app1Off + 2 + newApp1Len;
  const oldApp1End  = app1Off + 2 + app1Len;
  fixed.writeUInt16BE(newApp1Len, app1Off + 2);
  return Buffer.concat([fixed.slice(0, newApp1End), fixed.slice(oldApp1End)]);
}

async function pushPhotoToPixel(item, { writeMetadata = false } = {}) {
  const rawName = path.basename(item.downloadedAs);
  const pushName = safeName(rawName);
  const remote = pixelMediaPath(pushName);
  const fileBuf = fs.readFileSync(item.downloadedAs);
  const fixedBuf = stripExifThumbnail(fileBuf);
  let tmpPath = null;
  try {
    if (writeMetadata && hasEdits(item)) {
      tmpPath = item.downloadedAs + '.tmp';
      fs.writeFileSync(tmpPath, fixedBuf);
      try {
        const result = await writeMediaMetadata(tmpPath, item, { extension: path.extname(item.downloadedAs) });
        if (result.applied) {
          item.metadataAppliedAt = new Date().toISOString();
          delete item.metadataError;
        }
      } catch (err) {
        if (/nothing to (write|do)/i.test(err.message)) {
          item.metadataAppliedAt = new Date().toISOString();
          delete item.metadataError;
        } else {
          item.metadataError = err.message;
          log(`Could not apply date/GPS metadata to ${rawName}: ${err.message}`, 'warn');
          try { fs.writeFileSync(tmpPath, fixedBuf); } catch {}
        }
      }
    } else if (fixedBuf !== fileBuf) {
      tmpPath = item.downloadedAs + '.tmp';
      fs.writeFileSync(tmpPath, fixedBuf);
    }
    await adbAsync(['push', tmpPath ?? item.downloadedAs, remote]);
  } finally {
    if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch {} }
  }
  item.pushedAs = pushName;
  await scanPixelMedia(pushName);
}

export async function trashReuploadStep({ mediaKeys: filterKeys, saveAlbumsFirst = true, emptyTrash = false, concurrency = 3 } = {}) {
  opStart('trash-reupload');
  if (!checkAdb()) {
    const msg = 'No ADB device connected';
    log(msg, 'error');
    opEnd('trash-reupload', false, msg);
    return { ok: false, error: msg };
  }
  const cdp = await connectCdp();
  try {
    const manifest = readManifest();
    const items = migrationItems(manifest).filter(i =>
      i.downloaded && i.downloadedAs && i.dedupKey && !i.reuploadComplete &&
      (filterKeys ? filterKeys.includes(i.mediaKey) : i.consumesQuota)
    );
    const missing = items.filter(i => !fs.existsSync(i.downloadedAs));
    if (missing.length > 0) {
      const msg = `${missing.length} files missing from disk.`;
      log(msg, 'error');
      opEnd('trash-reupload', false, msg);
      return { ok: false, error: msg };
    }
    if (!items.length) {
      const msg = 'No items ready for trash+reupload';
      log(msg, 'success');
      opEnd('trash-reupload', true, msg);
      return { ok: true, done: 0 };
    }
    const poolSize = Math.max(1, Math.min(concurrency, 10));
    log(`${items.length} items to process (concurrency: ${poolSize}).`);

    if (saveAlbumsFirst) {
      const itemsNeedingAlbums = items.filter(i => !i.albums);
      if (itemsNeedingAlbums.length > 0) {
        const tokens2 = await getTokens(cdp);
        await saveAlbumMembershipsForItems(cdp, tokens2, manifest, itemsNeedingAlbums);
      }
    }

    const tokens = await getTokens(cdp);
    log('Refreshing favorite selections before deletion...');
    await snapshotFavorites(cdp, tokens, items);
    writeManifest(manifest);
    const writeMetadata = Boolean(metadataPlan(manifest)?.write);
    let counter = 0;
    let completedCount = 0;
    let totalDone = 0;
    let totalErrors = 0;
    let wasStopped = false;
    let transferFailed = false;
    const iter = items[Symbol.iterator]();

    async function worker() {
      for (;;) {
        if (isStopRequested() || transferFailed) { wasStopped = true; break; }
        const { value: item, done } = iter.next();
        if (done) break;

        const n = ++counter;
        const label = item.filename || item.mediaKey.slice(0, 16);
        try {
          if (writeMetadata && !item.trashedAt) {
            try {
              const qi = await quotaInfo(cdp, tokens, item.mediaKey);
              if (qi && applyQuotaEdits(item, qi)) writeManifest(manifest);
            } catch (err) {
              log(`Could not refresh date/GPS for ${label}: ${err.message}`, 'warn');
            }
          }
          if (!item.trashedAt) {
            log(`[${n}/${items.length}] Trashing ${label}...`);
            await trashPhoto(cdp, tokens, item.dedupKey);
            item.trashedAt = new Date().toISOString();
            // Persist before ADB: recovery must not trash this item again after a crash.
            writeManifest(manifest);

            if (emptyTrash) {
              try {
                await permanentDeleteFromTrash(cdp, tokens, item.dedupKey);
                log(`  Permanently deleted from trash: ${label}`);
              } catch (e) {
                log(`  Could not permanently delete: ${e.message}`, 'warn');
              }
            }
          } else log(`[${n}/${items.length}] Resuming transfer of ${label} (already trashed)...`);

          await pushPhotoToPixel(item, { writeMetadata });
          item.reuploadComplete = true;
          item.reuploadedAt = new Date().toISOString();
          delete item.trashError;
          delete item.pixelCleanedAt;
          totalDone++;
          log(`  ✓ ${label}`);
        } catch (err) {
          log(`  ✗ ${label}: ${err.message}`, 'error');
          item.trashError = err.message;
          if (item.trashedAt) {
            transferFailed = true;
            log('Transfer failed; stopping new items. Use Repush to Phone to retry pending transfers without trashing again.', 'warn');
          }
          totalErrors++;
        }

        completedCount++;
        writeManifest(manifest);
      }
    }

    await Promise.all(Array.from({ length: poolSize }, worker));
    writeManifest(manifest);

    if (wasStopped) {
      log(`Stopped. Processed: ${completedCount}/${items.length}, pushed: ${totalDone}, errors: ${totalErrors}.`, 'warn');
    }

    try {
      adb('shell am force-stop com.google.android.apps.photos');
      adb('shell am start -a android.intent.action.MAIN -n com.google.android.apps.photos/.home.HomeActivity');
      log('Photos app restarted.', 'success');
    } catch (err) { log(`Could not restart Photos: ${err.message}`, 'warn'); }

    const summary = wasStopped
      ? `Stopped. ${totalDone} pushed, ${totalErrors} errors, ${items.length - completedCount} skipped.`
      : `Done: ${totalDone} processed, ${totalErrors} errors.`;
    log(summary, wasStopped || totalErrors > 0 ? 'warn' : 'success');
    opEnd('trash-reupload', !wasStopped && totalErrors === 0, summary);
    return { ok: !wasStopped && totalErrors === 0, done: totalDone, errors: totalErrors, stopped: wasStopped };
  } catch (err) {
    log(`Trash+Reupload failed: ${err.message}`, 'error');
    opEnd('trash-reupload', false, err.message);
    return { ok: false, error: err.message };
  } finally { cdp.close(); }
}
