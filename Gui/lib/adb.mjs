import fs from 'fs';
import { execSync, exec, execFile } from 'child_process';
import { ADB_PATH, ADB_EXE, ADB_DOWNLOAD_URL } from './config.mjs';

export function adb(cmd) {
  if (!fs.existsSync(ADB_PATH)) {
    throw new Error(`ADB binary not found at ${ADB_PATH}. Download Platform Tools from ${ADB_DOWNLOAD_URL} and place ${ADB_EXE} in the adb/ folder.`);
  }
  return execSync(`"${ADB_PATH}" ${cmd}`, { encoding: 'utf8', timeout: 30000 }).trim();
}

export function adbAsync(cmd) {
  if (!fs.existsSync(ADB_PATH)) {
    return Promise.reject(new Error(`ADB binary not found at ${ADB_PATH}. Download Platform Tools from ${ADB_DOWNLOAD_URL} and place ${ADB_EXE} in the adb/ folder.`));
  }
  return new Promise((resolve, reject) => {
    const callback = (err, stdout) => {
      if (err) reject(err); else resolve(stdout.trim());
    };
    const options = { encoding: 'utf8', timeout: 600000 };
    if (Array.isArray(cmd)) execFile(ADB_PATH, cmd, options, callback);
    else exec(`"${ADB_PATH}" ${cmd}`, options, callback);
  });
}

export function pixelMediaPath(name) {
  if (!name || name === '.' || name === '..' || name !== safeName(name) || /[\r\n\0]/.test(name)) {
    throw new Error('Invalid Pixel media filename');
  }
  return `/sdcard/DCIM/Camera/${name}`;
}

export function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export async function scanPixelMedia(name) {
  pixelMediaPath(name);
  // Let Android detect the MIME type and embedded dates/GPS, including videos.
  const uri = `file:///sdcard/DCIM/Camera/${encodeURIComponent(name)}`;
  await adbAsync(['shell', `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${shellQuote(uri)}`]);
}

export function checkAdb() {
  try { return adb('devices').includes('\tdevice'); } catch { return false; }
}

export function safeName(name) {
  return name.replace(/[ /\\?%*:|"<>]/g, '_');
}
