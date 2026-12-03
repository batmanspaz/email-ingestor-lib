/**
 * local-paths.js — drop / release folders for the local-first PII pipeline must be LOCAL (#2945 plan §11, L3.5).
 *
 * A folder inside iCloud Drive (~/Library/Mobile Documents), a File Provider mount (~/Library/CloudStorage), iCloud
 * Desktop & Documents, a legacy sync-client folder or a network/removable volume can leave the machine, which would defeat local-only processing. The
 * check runs on the REALPATH, so a symlink into one of those trees is refused too. Errors never carry a path (they
 * reach logs). A missing folder is refused, never created.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Home-relative roots that sync off the machine: iCloud Drive, File Provider mounts, iCloud "Desktop & Documents"
// (on by default on many Macs, and on on pc-server), and the legacy sync-client folders.
const CLOUD_ROOTS = [['Library', 'Mobile Documents'], ['Library', 'CloudStorage'], ['Desktop'], ['Documents'],
  ['Dropbox'], ['Google Drive'], ['My Drive'], ['OneDrive'], ['Box'], ['Box Sync'], ['iCloud Drive'], ['Creative Cloud Files'], ['pCloud Drive']];
// Absolute roots: network and removable volumes.
const ABS_ROOTS = ['/Volumes', '/Network'];

// realpath does not collapse the APFS firmlink: /System/Volumes/Data/Users/x is /Users/x. Every path compared here —
// the folder, the home and each allowed base — goes through this, so no side can carry the prefix alone.
const FIRMLINK = '/System/Volumes/Data';
function unfirm(p) {
  const s = String(p);
  return s.toLowerCase().startsWith(FIRMLINK.toLowerCase() + '/') ? s.slice(FIRMLINK.length) : s;
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * @param {string} dir
 * @param {{home?: string, allowedBases?: string[]}} [o] home directory to resolve the cloud roots against (default:
 *   os.homedir()); allowedBases, when given, is an ALLOWLIST: the folder's realpath must sit inside one of them
 *   (the denylist still applies). Callers that know their folder should pass it — a denylist can never be complete.
 * @returns {string} the folder's realpath
 * @throws {Error} code E_DIR_MISSING | E_NOT_A_DIR | E_CLOUD_SYNCED_DIR | E_NOT_ALLOWED_DIR
 */
export function assertLocalOnlyDir(dir, { home = os.homedir(), allowedBases } = {}) {
  let real;
  try {
    real = fs.realpathSync(String(dir ?? ''));
  } catch {
    throw fail('E_DIR_MISSING', 'local-only folder does not exist');
  }
  if (!fs.statSync(real).isDirectory()) throw fail('E_NOT_A_DIR', 'local-only folder is not a directory');
  let realHome;
  try { realHome = unfirm(fs.realpathSync(home)); } catch { realHome = unfirm(path.resolve(home)); }
  real = unfirm(real);
  const lower = real.toLowerCase(); // APFS is case-insensitive by default
  const under = (root) => { const r = root.toLowerCase(); return lower === r || lower.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
  for (const root of ABS_ROOTS) {
    if (under(root)) throw fail('E_CLOUD_SYNCED_DIR', 'folder is on a network or removable volume; choose a local-only folder');
  }
  for (const parts of CLOUD_ROOTS) {
    for (const base of new Set([realHome, unfirm(path.resolve(home))])) {
      const root = path.join(base, ...parts).toLowerCase();
      if (lower === root || lower.startsWith(root + path.sep)) {
        throw fail('E_CLOUD_SYNCED_DIR', 'folder syncs to a cloud service; choose a local-only folder');
      }
    }
  }
  if (allowedBases !== undefined) {
    const ok = (allowedBases ?? []).some((b) => { let rb; try { rb = unfirm(fs.realpathSync(b)); } catch { return false; } return under(rb); });
    if (!ok) throw fail('E_NOT_ALLOWED_DIR', 'folder is outside the allowed local folders');
  }
  return real;
}
