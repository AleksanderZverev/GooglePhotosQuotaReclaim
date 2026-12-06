import fs from 'node:fs';
import path from 'node:path';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.qt', '.3gp', '.3g2']);

export function isValidGps(latitude, longitude) {
  return Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0);
}

export function editsFromQuotaInfo(qi) {
  if (!Array.isArray(qi)) return null;
  const captureTime = Number.isFinite(qi[3]) ? qi[3] : null;
  const captureOffsetMs = Number.isFinite(qi[4]) ? qi[4] : 0;
  let latitude = null;
  let longitude = null;
  const coordinates = Array.isArray(qi[9]) ? qi[9][0] : null;
  if (Array.isArray(coordinates) && coordinates.length >= 2) {
    const lat = Number(coordinates[0]) / 1e7;
    const lon = Number(coordinates[1]) / 1e7;
    if (isValidGps(lat, lon)) {
      latitude = lat;
      longitude = lon;
    }
  }
  if (captureTime == null && latitude == null) return null;
  return {
    ...(captureTime == null ? {} : { captureTime, captureOffsetMs }),
    ...(latitude == null ? {} : { latitude, longitude }),
  };
}

export function applyQuotaEdits(item, qi) {
  if (!item || !Array.isArray(qi)) return false;
  const edits = editsFromQuotaInfo(qi);
  delete item.captureTime;
  delete item.captureOffsetMs;
  delete item.latitude;
  delete item.longitude;
  if (!edits) return false;
  Object.assign(item, edits);
  return true;
}

export function hasEdits(item) {
  return Number.isFinite(item?.captureTime) || isValidGps(item?.latitude, item?.longitude);
}

export function formatOffset(offsetMs = 0) {
  const sign = offsetMs < 0 ? '-' : '+';
  const minutes = Math.round(Math.abs(offsetMs) / 60000);
  const hours = Math.floor(minutes / 60);
  return `${sign}${String(hours).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function formatDateTime(date) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getUTCFullYear()}:${pad(date.getUTCMonth() + 1)}:${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function formatExifDateTime(captureTime, captureOffsetMs = 0) {
  const date = new Date(captureTime + captureOffsetMs);
  const milliseconds = date.getUTCMilliseconds();
  return {
    value: formatDateTime(date),
    offset: formatOffset(captureOffsetMs),
    subSeconds: milliseconds === 0 ? null : String(milliseconds).padStart(3, '0'),
  };
}

export function formatUtcExifDateTime(captureTime) {
  return formatDateTime(new Date(captureTime));
}

export function formatIso6709(latitude, longitude) {
  const lat = Math.abs(latitude).toFixed(7).padStart(10, '0');
  const lon = Math.abs(longitude).toFixed(7).padStart(11, '0');
  return `${latitude < 0 ? '-' : '+'}${lat}${longitude < 0 ? '-' : '+'}${lon}/`;
}

export function buildWriteTags(extension, media) {
  const isVideo = VIDEO_EXTENSIONS.has(String(extension || '').toLowerCase());
  const tags = {};
  if (Number.isFinite(media?.captureTime)) {
    if (isVideo) {
      const value = formatUtcExifDateTime(media.captureTime);
      tags['QuickTime:CreateDate'] = value;
      tags['QuickTime:ModifyDate'] = value;
    } else {
      const { value, offset, subSeconds } = formatExifDateTime(media.captureTime, media.captureOffsetMs);
      tags['EXIF:DateTimeOriginal'] = value;
      tags['EXIF:CreateDate'] = value;
      tags['IFD0:ModifyDate'] = value;
      tags['EXIF:OffsetTimeOriginal'] = offset;
      tags['EXIF:OffsetTimeDigitized'] = offset;
      tags['EXIF:OffsetTime'] = offset;
      if (subSeconds) tags['EXIF:SubSecTimeOriginal'] = subSeconds;
    }
  }
  if (isValidGps(media?.latitude, media?.longitude)) {
    if (isVideo) {
      tags['QuickTime:GPSCoordinates'] = formatIso6709(media.latitude, media.longitude);
    } else {
      tags['EXIF:GPSLatitude'] = Math.abs(media.latitude);
      tags['EXIF:GPSLatitudeRef'] = media.latitude >= 0 ? 'N' : 'S';
      tags['EXIF:GPSLongitude'] = Math.abs(media.longitude);
      tags['EXIF:GPSLongitudeRef'] = media.longitude >= 0 ? 'E' : 'W';
    }
  }
  return { tags, isVideo };
}

export function setFileModificationTime(file, media) {
  if (!Number.isFinite(media?.captureTime)) return;
  try {
    const when = new Date(media.captureTime);
    fs.utimesSync(file, when, when);
  } catch {
    // Media timestamps are best-effort; EXIF remains authoritative.
  }
}

async function defaultWriter(file, tags, writeArgs) {
  const { exiftool } = await import('exiftool-vendored');
  return exiftool.write(file, tags, { writeArgs });
}

export async function writeMediaMetadata(file, media, { extension, writer } = {}) {
  const ext = extension || path.extname(file).toLowerCase();
  const { tags, isVideo } = buildWriteTags(ext, media);
  if (!Object.keys(tags).length) return { applied: false, tags, isVideo };
  const writeArgs = isVideo
    ? ['-overwrite_original', '-api', 'QuickTimeUTC']
    : ['-overwrite_original'];
  await (writer || defaultWriter)(file, tags, writeArgs);
  setFileModificationTime(file, media);
  return { applied: true, tags, isVideo };
}
