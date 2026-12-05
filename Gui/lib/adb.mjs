import fs from 'fs';
import { execSync, exec, execFile } from 'child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ADB_PATH, ADB_EXE, ADB_DOWNLOAD_URL } from './config.mjs';

// Keep other tools' older ADB clients from repeatedly replacing our server on 5037.
export const ADB_SERVER_PORT = Number(process.env.GPHOTOS_ADB_SERVER_PORT || 5038);
if (!Number.isInteger(ADB_SERVER_PORT) || ADB_SERVER_PORT < 1 || ADB_SERVER_PORT > 65535) {
  throw new Error('GPHOTOS_ADB_SERVER_PORT must be an integer from 1 to 65535');
}
const adbEnv = { ...process.env };
delete adbEnv.ADB_SERVER_SOCKET;
delete adbEnv.ANDROID_ADB_SERVER_PORT;
delete adbEnv.ANDROID_ADB_SERVER_ADDRESS;
const FALLBACK_SERVER_PORT = 5037;
let commandQueue = Promise.resolve();
let pendingCommands = 0;
let lastConnected = false;
let activePort = null;

function ensureAdbBinary() {
  if (!fs.existsSync(ADB_PATH)) {
    throw new Error(`ADB binary not found at ${ADB_PATH}. Download Platform Tools from ${ADB_DOWNLOAD_URL} and place ${ADB_EXE} in the adb/ folder.`);
  }
}

function devicesOn(port) {
  return execSync(`"${ADB_PATH}" -P ${port} devices`, { encoding: 'utf8', timeout: 30000, windowsHide: true, env: adbEnv }).trim();
}

function hasDevice(output) {
  return output.split(/\r?\n/).some(line => /\tdevice(\s|$)/.test(line));
}

function findDevicePort() {
  ensureAdbBinary();
  for (const port of new Set([ADB_SERVER_PORT, FALLBACK_SERVER_PORT])) {
    try {
      if (hasDevice(devicesOn(port))) return port;
    } catch {}
  }
  return null;
}

export function adbPort() {
  if (!activePort) activePort = findDevicePort() ?? ADB_SERVER_PORT;
  return activePort;
}

export function adb(cmd) {
  ensureAdbBinary();
  return execSync(`"${ADB_PATH}" -P ${adbPort()} ${cmd}`, { encoding: 'utf8', timeout: 30000, windowsHide: true, env: adbEnv }).trim();
}

function runAdbAsync(cmd) {
  ensureAdbBinary();
  const port = adbPort();
  return new Promise((resolve, reject) => {
    const callback = (err, stdout, stderr) => {
      if (err) {
        err.adbTransportFailure = /server version|protocol fault|connection reset|connect failed|device offline|no devices\/emulators|device .* not found/i.test(`${err.message}\n${stderr || ''}`);
        reject(err);
      } else resolve(stdout.trim());
    };
    const options = { encoding: 'utf8', timeout: 600000, windowsHide: true, env: adbEnv };
    if (Array.isArray(cmd)) execFile(ADB_PATH, ['-P', String(port), ...cmd], options, callback);
    else exec(`"${ADB_PATH}" -P ${port} ${cmd}`, options, callback);
  });
}

export function adbAsync(cmd) {
  pendingCommands++;
  const task = commandQueue.then(async () => {
    // Only retry idempotent transfers/scans; never repeat arbitrary shell mutations.
    const retryable = Array.isArray(cmd) && (cmd[0] === 'push' ||
      (cmd[0] === 'shell' && cmd[1]?.startsWith('am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE ')));
    for (let attempt = 0; ; attempt++) {
      try { return await runAdbAsync(cmd); }
      catch (err) {
        if (!retryable || !err.adbTransportFailure || attempt >= 2) throw err;
        activePort = null;
        await delay(500 * (attempt + 1));
      }
    }
  }).finally(() => { pendingCommands--; });
  commandQueue = task.catch(() => {});
  return task;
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
  // Status polling must not start/restart a server in the middle of a transfer.
  if (pendingCommands) return lastConnected;
  try {
    ensureAdbBinary();
    if (activePort && hasDevice(devicesOn(activePort))) {
      lastConnected = true;
      return true;
    }
    const found = findDevicePort();
    activePort = found ?? ADB_SERVER_PORT;
    lastConnected = found !== null;
  } catch { lastConnected = false; }
  return lastConnected;
}

export function safeName(name) {
  return name.replace(/[ /\\?%*:|"<>]/g, '_');
}
