import path from 'node:path';
import fs from 'node:fs/promises';

const heicBrands = ['heic', 'heix', 'hevc', 'hevx', 'heis', 'heim', 'hevs', 'hevm'];
export const specialMotionExtension = /^(?:\.mp(?:~\d+)?|\.mv|\.cover)$/i;

export function detectExtension(b) {
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return '.jpg';
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (/^GIF8[79]a/.test(b.toString('ascii', 0, 6))) return '.gif';
  if (b.toString('ascii', 0, 4) === 'RIFF') {
    const type = b.toString('ascii', 8, 12);
    if (type === 'WEBP') return '.webp';
    if (type === 'AVI ') return '.avi';
    if (type === 'WAVE') return '.wav';
  }
  if (['49492a00', '4d4d002a'].includes(b.subarray(0, 4).toString('hex'))) return '.tiff';
  if (b.length >= 16 && b.toString('latin1', 4, 8) === 'ftyp') {
    const end = b.readUInt32BE(0);
    if (end < 16 || end > b.length || end % 4) return null;
    const brands = [b.toString('latin1', 8, 12)];
    for (let i = 16; i < end; i += 4) brands.push(b.toString('latin1', i, i + 4));
    if (brands.some(x => ['avif', 'avis'].includes(x))) return '.avif';
    if (brands.some(x => heicBrands.includes(x))) return '.heic';
    if (brands.includes('mif1') || brands.includes('msf1')) return null; // generic HEIF, not necessarily HEIC
    if (brands.includes('qt  ')) return '.mov';
    if (brands.some(x => /^3g[p2]/.test(x))) return brands.some(x => /^3g2/.test(x)) ? '.3g2' : '.3gp';
    if (brands.some(x => /^(?:iso[m2-9]|mp4[12]|avc1|M4[AV] )$/.test(x))) return brands[0] === 'M4A ' ? '.m4a' : '.mp4';
  }
  return null;
}

export async function readPrefix(file, length = 4096) {
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

export function compatibleExtension(filename, detected) {
  const ext = path.extname(filename);
  const lower = ext.toLowerCase();
  if (detected === '.tiff' && /^\.(?:tiff?|dng|cr2|nef|arw|orf|rw2|pef|srw|sr2|raw|3fr|iiq|rwl)$/i.test(ext)) return ext;
  if ((detected === '.jpg' && /^\.jpe?g$/i.test(ext)) ||
      (detected === '.heic' && /^\.hei[cf]$/i.test(ext)) || detected === lower) return ext;
  return detected || (/^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : null);
}
