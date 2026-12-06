import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import { detectExtension, readPrefix } from './mediaFormat.mjs';

const exec = promisify(execFile);
export const MAX_MOTION_BYTES = 128 * 1024 * 1024;
const XMP = Buffer.from('http://ns.adobe.com/xap/1.0/\0');
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function crc32(bytes) {
  if (zlib.crc32) return zlib.crc32(bytes);
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ -1) >>> 0;
}

async function* jpegXmp(file) {
  const handle = await fs.open(file, 'r');
  const hdr = Buffer.alloc(4);
  try {
    if ((await handle.read(hdr, 0, 2, 0)).bytesRead !== 2 || hdr.readUInt16BE() !== 0xffd8) return;
    for (let offset = 2; offset < 4 * 1024 * 1024;) {
      if ((await handle.read(hdr, 0, 4, offset)).bytesRead !== 4 || hdr[0] !== 255) return;
      const marker = hdr[1];
      if (marker === 255) { offset++; continue; }
      if (marker === 0xda || marker === 0xd9) return;
      const length = hdr.readUInt16BE(2);
      if (length < 2) return;
      const end = offset + length + 2;
      if (marker === 0xe1) {
        const segment = Buffer.alloc(length - 2);
        if ((await handle.read(segment, 0, segment.length, offset + 4)).bytesRead !== segment.length) return;
        if (segment.subarray(0, XMP.length).equals(XMP)) {
          yield { offset, end, xml: segment.toString('utf8', XMP.length) };
        }
      }
      offset = end;
    }
  } finally { await handle.close(); }
}

const motionTags = /(?:MotionPhoto|MicroVideo)(?:Offset|Version|PresentationTimestampUs)?\s*=|Semantic\s*=\s*["']MotionPhoto["']/i;

// null = ordinary JPEG; 0 = motion metadata found but the payload could not be validated.
export async function motionVideoOffset(file) {
  let found = false;
  const sizes = new Set();
  for await (const { xml } of jpegXmp(file)) {
    if (!motionTags.test(xml)) continue;
    found = true;
    for (const m of xml.matchAll(/MicroVideoOffset\s*=\s*["'](\d+)["']/gi)) sizes.add(Number(m[1]));
    for (const { 0: tag } of xml.matchAll(/<[^<>]+\bSemantic\s*=\s*["']MotionPhoto["'][^<>]*>/gi)) {
      const match = /\bLength\s*=\s*["'](\d+)["']/i.exec(tag);
      if (match) sizes.add(Number(match[1]));
    }
  }
  if (!found) return null;
  if (sizes.size !== 1) return 0;
  const [length] = sizes;
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = size - length;
    if (!Number.isSafeInteger(length) || length < 16 || start < 4) return 0;
    // Validate the MP4 top-level box boundaries, not a byte-string match within the JPEG.
    const hdr = Buffer.alloc(16);
    const boxes = new Set();
    for (let pos = start, count = 0; pos < size; count++) {
      if (count > 2048 || (await handle.read(hdr, 0, 8, pos)).bytesRead !== 8) return 0;
      const type = hdr.toString('latin1', 4, 8);
      let boxSize = hdr.readUInt32BE();
      if (pos === start && type !== 'ftyp') return 0;
      if (boxSize === 1) {
        if ((await handle.read(hdr, 8, 8, pos + 8)).bytesRead !== 8) return 0;
        boxSize = Number(hdr.readBigUInt64BE(8));
        if (boxSize < 16) return 0;
      } else if (boxSize === 0) boxSize = size - pos;
      if (boxSize < 8 || boxSize > size - pos) return 0;
      boxes.add(type);
      pos += boxSize;
    }
    return boxes.has('moov') && boxes.has('mdat') ? start : 0;
  } finally { await handle.close(); }
}

// Layout adapted from GooglePhotosTakeoutHelper Neo's LivePhotoCreatorService.
// Include both the current Container directory and the legacy EOF-relative offset.
export async function assembleMotionPhoto(still, video, dest) {
  const length = (await fs.stat(video)).size;
  const jpeg = await fs.readFile(still);
  if (detectExtension(jpeg) !== '.jpg' || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
    throw new Error('Live Photo still is not a complete standalone JPEG');
  }
  const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" GCamera:MotionPhotoPresentationTimestampUs="-1" GCamera:MicroVideoOffset="${length}">` +
    `<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>` +
    `<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${length}" Item:Padding="0"/></rdf:li></rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const packet = Buffer.concat([XMP, Buffer.from(xml)]);
  const marker = Buffer.from([255, 225, 0, 0]);
  marker.writeUInt16BE(packet.length + 2, 2);
  const parts = [jpeg.subarray(0, 2), marker, packet];
  let last = 2;
  for await (const { offset, end, xml: existing } of jpegXmp(still)) {
    if (!motionTags.test(existing)) continue;
    parts.push(jpeg.subarray(last, offset));
    last = end;
  }
  parts.push(jpeg.subarray(last), await fs.readFile(video));
  await fs.writeFile(dest, Buffer.concat(parts), { flag: 'wx' });
  if (!(await motionVideoOffset(dest))) throw new Error('Prepared Motion Photo has an invalid video payload');
}

async function runTool(name, args) {
  try { return await exec(name, args, { timeout: 120_000, windowsHide: true }); }
  catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Live Photo preparation requires ${name} on PATH`);
    throw new Error(`${name} could not prepare or decode this Live Photo`);
  }
}

// ZIP entry names are used only for validation. All output paths are generated by the downloader.
export async function prepareLivePhoto(zipPath, stemPath, maxBytes, budgetError) {
  const zip = await yauzl.openPromise(zipPath, { autoClose: false, strictFileNames: true });
  const entries = [];
  const limit = Math.min(maxBytes, MAX_MOTION_BYTES);
  const paths = [];
  let still, clip, isHeic;
  try {
    if (zip.entryCount !== 2) throw new Error('Expected exactly one still and one motion clip in the Live Photo ZIP');
    for await (const entry of zip.eachEntry()) entries.push(entry);
    if (entries.length !== 2 || entries.some(e => !e.uncompressedSize || /[\\/:\x00-\x1f]/.test(e.fileName))) {
      throw new Error('Invalid Live Photo ZIP entries');
    }
    const stillEntry = entries.find(e => /\.(?:jpe?g|hei[cf])$/i.test(e.fileName));
    const clipEntry = entries.find(e => /\.(?:mov|mp4)$/i.test(e.fileName));
    if (!stillEntry || !clipEntry || stillEntry.fileName.replace(/\.[^.]+$/, '').normalize('NFC').toLowerCase() !==
        clipEntry.fileName.replace(/\.[^.]+$/, '').normalize('NFC').toLowerCase()) {
      throw new Error('Live Photo ZIP needs a JPEG or HEIC still and a same-name MOV or MP4 clip');
    }
    const size = stillEntry.uncompressedSize + clipEntry.uncompressedSize;
    if (size > maxBytes) throw budgetError();
    if (size > limit) throw new Error('Live Photo ZIP exceeds the extraction limit');
    for (const entry of [stillEntry, clipEntry]) {
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc32) throw new Error('Live Photo ZIP checksum mismatch');
      const ext = detectExtension(data.subarray(0, 4096));
      const expected = entry === stillEntry ? ['.jpg', '.heic'] : ['.mov', '.mp4'];
      if (!expected.includes(ext)) throw new Error('Live Photo ZIP contains an unsupported still or video format');
      const target = `${stemPath}-${entry === stillEntry ? 'still' : 'clip'}${ext}`;
      await fs.writeFile(target, data, { flag: 'wx' });
      paths.push(target);
      if (entry === stillEntry) { still = target; isHeic = ext === '.heic'; }
      else clip = target;
    }
    if (isHeic && process.env.GPHOTOS_CONVERT_HEIC_LIVE !== '1') {
      throw new Error('HEIC Live Photo conversion is opt-in (GPHOTOS_CONVERT_HEIC_LIVE=1; requires ImageMagick with HEIC support)');
    }
    const jpeg = isHeic ? `${stemPath}.still.tmp.jpg` : still;
    const mp4 = `${stemPath}.clip.tmp.mp4`;
    if (isHeic) await runTool('magick', ['-limit', 'memory', '256MiB', '-limit', 'map', '512MiB', `${still}[0]`, '-quality', '95', jpeg]);
    await runTool('ffmpeg', ['-nostdin', '-v', 'error', '-n', '-i', clip, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', mp4]);
    const preparedSize = (await fs.stat(jpeg)).size + (await fs.stat(mp4)).size;
    if (size + preparedSize > maxBytes) throw budgetError();
    if (preparedSize > MAX_MOTION_BYTES) throw new Error('Prepared Motion Photo exceeds the size limit');
    if (detectExtension(await readPrefix(mp4)) !== '.mp4') throw new Error('Live Photo clip did not remux to MP4');
    const { stdout } = await runTool('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', mp4, '-map', '0:v:0', '-frames:v', '1', '-f', 'framecrc', '-']);
    if (!/^\s*0,.*0x[\da-f]+/im.test(stdout)) throw new Error('Live Photo clip has no decodable video frame');
    const dest = `${stemPath}.MP.jpg`;
    await assembleMotionPhoto(jpeg, mp4, dest);
    await fs.rm(mp4);
    if (isHeic) await fs.rm(jpeg);
    if (size + (await fs.stat(dest)).size > maxBytes) throw budgetError();
    return { dest, files: [...paths, dest], motionKind: isHeic ? 'heic-live-photo' : 'jpeg-live-photo' };
  } finally { zip.close(); }
}
