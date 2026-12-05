const imageExt = /\.(?:jpe?g|jpe|mpo|png|gif|webp|heic|heif|avif|bmp|tiff?|ico|dng|arw|cr[23w]|nef|nrw|orf|raf|rw2|pef|srw|raw)$/i;
const videoExt = /\.(?:mp4|m4v|mov|qt|avi|mkv|webm|mpg|mpeg|mpe|mts|m2ts|3gp|3g2|wmv|asf|mod|mmv|tod|rm|rmvb|divx|vob|ts)$/i;

export function readScanFilters({ mediaType = 'both', dateFrom = '', dateTo = '' } = {}) {
  if (!['both', 'images', 'videos'].includes(mediaType)) throw new Error('Invalid media type');
  for (const date of [dateFrom, dateTo]) {
    if (date === '') continue;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) {
      throw new Error('Dates must use YYYY-MM-DD');
    }
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) throw new Error('Invalid calendar date');
  }
  if (dateFrom && dateTo && dateFrom > dateTo) throw new Error('From date must be on or before To date');
  return { mediaType, dateFrom, dateTo };
}

export function hasScanFilters({ mediaType, dateFrom, dateTo }) {
  return mediaType !== 'both' || Boolean(dateFrom || dateTo);
}

export function matchesCaptureDate(item, { dateFrom, dateTo }) {
  if (!dateFrom && !dateTo) return true;
  if (!Number.isFinite(item?.[2])) return false;
  // Timeline fields are capture timestamp and its local offset, both in milliseconds.
  const date = new Date(item[2] + (Number.isFinite(item[4]) ? item[4] : 0));
  if (!Number.isFinite(date.getTime())) return false;
  const day = date.toISOString().slice(0, 10);
  return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
}

export function matchesMediaType(item, filename, { mediaType }) {
  if (mediaType === 'both') return true;
  // Google Photos timeline extension 76647426 identifies video; a motion photo has separate metadata.
  const isVideo = Array.isArray(item) && item.some(value => value?.[76647426] != null);
  if (isVideo || videoExt.test(filename)) return mediaType === 'videos';
  return mediaType === 'images' && imageExt.test(filename);
}
