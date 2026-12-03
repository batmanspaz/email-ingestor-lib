/**
 * local-paths.js — drop / release folders for the local-first PII pipeline must be LOCAL (#2945 plan §11, L3.5).
 *
 * A folder inside iCloud Drive (~/Library/Mobile Documents) or a File Provider mount (~/Library/CloudStorage: Google
 * Drive, Dropbox, OneDrive, ...) syncs its contents off the machine, which would defeat local-only processing. The
 * check runs on the REALPATH, so a symlink into one of those trees is refused too. Errors never carry a path (they
 * reach logs). A missing folder is refused, never created.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLOUD_ROOTS = [['Library', 'Mobile Documents'], ['Library', 'CloudStorage']];

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * @param {string} dir
 * @param {{home?: string}} [o] home directory to resolve the cloud roots against (default: os.homedir())
 * @returns {string} the folder's realpath
 * @throws {Error} code E_DIR_MISSING | E_NOT_A_DIR | E_CLOUD_SYNCED_DIR
 */
export function assertLocalOnlyDir(dir, { home = os.homedir() } = {}) {
  let real;
  try {
    real = fs.realpathSync(String(dir ?? ''));
  } catch {
    throw fail('E_DIR_MISSING', 'local-only folder does not exist');
  }
  if (!fs.statSync(real).isDirectory()) throw fail('E_NOT_A_DIR', 'local-only folder is not a directory');
  let realHome;
  try { realHome = fs.realpathSync(home); } catch { realHome = path.resolve(home); }
  const lower = real.toLowerCase(); // APFS is case-insensitive by default
  for (const parts of CLOUD_ROOTS) {
    for (const base of new Set([realHome, path.resolve(home)])) {
      const root = path.join(base, ...parts).toLowerCase();
      if (lower === root || lower.startsWith(root + path.sep)) {
        throw fail('E_CLOUD_SYNCED_DIR', 'folder syncs to a cloud service; choose a local-only folder');
      }
    }
  }
  return real;
}
