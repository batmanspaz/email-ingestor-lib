// #2945 L4b.4 v2, lib#128 Tier 2 round 2 (69305dc8), SHOULD (data-leak class). Plan §11.18 addendum.
// The deny-default profile still allowed an UNSCOPED file-read* (master.env, ~/.ssh, OAuth tokens readable by a
// compromised server, then put on the loopback listener / a world-readable /private/tmp KMP file / os_log), plus
// unscoped iokit-open and ipc-posix-shm*. Now:
//  - file-read* only of system paths, the binary's keg (Homebrew Cellar/opt), the model file, /dev, the Metal cache;
//    all of $HOME denied (logged), the model file re-allowed by literal;
//  - no /private/tmp write at all (OpenMP's KMP registration file is denied quietly; the server runs without it);
//  - iokit-open only AGXDeviceUserClient + IOSurfaceRootUserClient; shm read only apple.shm.notification_center;
//  - the realpath is exec'd with cwd = its directory (ggml scans the invoked binary's dir and the cwd for backends).
// pc-server smoke 2026-12-03 (real llama-server 1.1.0 + Qwen3-4B): healthy, completion served, 0 children, 0 denials.
// The darwin proofs read secrets with `head -c 1` into an ignored stdout: nothing is ever printed or captured.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { load } from './support/load.mjs';
import { DARWIN } from '../support/platform.mjs';

const model = () => load('pii-local-model.js');
const EXE = '/opt/homebrew/Cellar/llama.cpp/1.1.0/bin/llama-server';
const HOME = '/Users/someone';
const MODEL = '/Users/someone/models/pii-bench/m.gguf';
/** Top-level SBPL clauses of a one-line profile, e.g. '(allow file-read* (subpath "/System") ...)'. */
function clauses(s) {
  const out = [];
  let depth = 0; let start = -1; let inStr = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '"' && s[i - 1] !== '\\') inStr = !inStr;
    if (inStr) continue;
    if (ch === '(') { if (depth === 0) start = i; depth += 1; }
    if (ch === ')') { depth -= 1; if (depth === 0) out.push(s.slice(start, i + 1)); }
  }
  return out;
}
const allows = (s, op) => clauses(s).filter((c) => c.startsWith(`(allow ${op}`));

describe('r2.1 file-read* is scoped; $HOME is denied apart from the model file', () => {
  it('no unscoped read / iokit / shm allow remains', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE, { modelPath: MODEL, home: HOME });
    expect(s).not.toContain('(allow file-read*)');
    expect(s).not.toMatch(/\(allow file-read\*[^)]*\(subpath "\/"\)/);
    expect(s).not.toContain('(allow iokit-open)');
    expect(s).not.toMatch(/\(allow ipc-posix-shm\*?\)/);
    expect(s).toContain('(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "IOSurfaceRootUserClient"))');
    expect(s).toContain('(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))');
    expect(s.match(/\(allow (iokit|ipc)[^(]*/g)).toHaveLength(2);
  });
  it('reads: system paths + the Homebrew keg dirs; never $HOME, /Users, /private/tmp or /opt/homebrew/etc', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE, { modelPath: MODEL, home: HOME });
    for (const p of ['/System', '/usr/lib', '/dev', '/opt/homebrew/Cellar', '/opt/homebrew/opt']) expect(s).toContain(`(subpath "${p}")`);
    const reads = allows(s, 'file-read').join(' ');
    for (const p of ['/Users', HOME, '/private/tmp', '/tmp', '/opt/homebrew', '/opt/homebrew/etc', '/private/var/folders']) {
      expect(reads).not.toContain(`(subpath "${p}")`);
    }
  });
  it('denies all of $HOME (logged), then re-allows only the model file by literal', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE, { modelPath: MODEL, home: HOME });
    const deny = s.indexOf(`(deny file-read* (subpath "${HOME}"))`);
    const allow = s.indexOf(`(allow file-read* (literal "${MODEL}"))`);
    expect(deny).toBeGreaterThan(0);
    expect(allow).toBeGreaterThan(deny); // later rules win in SBPL
    const after = clauses(s.slice(deny)).filter((c) => c.startsWith('(allow'));
    expect(after).toEqual([`(allow file-read* (literal "${MODEL}"))`]); // nothing broader comes after the deny
  });
  it('no model path -> no model read; the home deny is still there (home defaults to os.homedir())', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE);
    expect(s).toContain(`(deny file-read* (subpath "${os.homedir()}"))`);
    expect(s).not.toMatch(/\.gguf/);
  });
  it('no /private/tmp write: the OpenMP KMP registration file is denied (quietly), never allowed', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE, { modelPath: MODEL, home: HOME });
    expect(allows(s, 'file-write').join(' ')).not.toMatch(/\/tmp|__KMP_REGISTERED_LIB_/);
    expect(s).toContain('(deny file-write* (with no-log) (regex #"^/private/tmp/__KMP_REGISTERED_LIB_[0-9]+$"))');
  });
  it('a non-Homebrew binary may read only its own bin dir (and a sibling lib dir)', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, '/usr/local/llama/bin/llama-server', { home: HOME });
    expect(s).toContain('(subpath "/usr/local/llama/bin")');
    expect(s).toContain('(subpath "/usr/local/llama/lib")');
    expect(s).not.toContain('(subpath "/usr/local/llama")');
  });
  it.each([['at /', '/llama-server'], ['directly in $HOME', `${HOME}/llama-server`], ['a model or home with a quote', null]])(
    'refuses a read root that would cover / or $HOME (%s)', async (_n, exe) => {
      const { sandboxProfile } = await model();
      if (exe) expect(() => sandboxProfile(8089, exe, { home: HOME })).toThrow();
      else {
        expect(() => sandboxProfile(8089, EXE, { home: HOME, modelPath: '/x/"m.gguf' })).toThrow();
        expect(() => sandboxProfile(8089, EXE, { home: '/Users/"x' })).toThrow();
        expect(() => sandboxProfile(8089, EXE, { home: 'relative' })).toThrow();
      }
    },
  );
  it('llamaServerArgv puts the model file (given path and realpath) in the profile', async () => {
    const { llamaServerArgv } = await model();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pii-sbx-m-')));
    const real = path.join(dir, 'real.gguf');
    fs.writeFileSync(real, 'x');
    fs.symlinkSync(real, path.join(dir, 'link.gguf'));
    const argv = llamaServerArgv({ binary: EXE, modelPath: path.join(dir, 'link.gguf'), port: 8089 });
    expect(argv[2]).toContain(`(literal "${real}")`);
    expect(argv[2]).toContain(`(literal "${path.join(dir, 'link.gguf')}")`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('r2 manager: spawns the realpath with cwd = its directory', () => {
  it('spawn gets cwd = dirname(realpath(binary))', async () => {
    const { createLlamaServerManager } = await model();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pii-sbx-c-')));
    fs.mkdirSync(path.join(dir, 'keg', 'bin'), { recursive: true });
    const real = path.join(dir, 'keg', 'bin', 'llama-server');
    fs.writeFileSync(real, '#!/bin/sh\n');
    fs.symlinkSync(real, path.join(dir, 'llama-server'));
    const p = path.join(dir, 'tiny.gguf');
    fs.writeFileSync(p, 'synthetic weights r2');
    const sha = crypto.createHash('sha256').update('synthetic weights r2').digest('hex');
    const spawn = vi.fn(() => { throw new Error('no'); });
    const mgr = createLlamaServerManager({ binary: path.join(dir, 'llama-server'), modelPath: p, sha256: sha, port: 8089, spawn, fetch: vi.fn(async () => { throw new TypeError('x'); }), startTimeoutMs: 50, pollMs: 5 });
    await mgr.start();
    const [cmd, argv, opts] = spawn.mock.calls[0];
    expect(cmd).toBe('sandbox-exec');
    expect(argv[2]).toBe(real);
    expect(opts).toMatchObject({ stdio: 'ignore', cwd: path.dirname(real) });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe.runIf(DARWIN)('r2 on this Mac: secrets are unreadable under the profile (head -c 1 to an ignored stdout: nothing is printed or captured)', () => {
  const HEAD = '/usr/bin/head';
  // stdout is 'ignore': whatever head could read is discarded, never printed or captured
  const run = (profile, file) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, HEAD, '-c', '1', file], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'ignore', 'pipe'] });
  it('control: an allowed system file is readable (the probe itself works)', async () => {
    const { sandboxProfile } = await model();
    const r = run(sandboxProfile(18089, HEAD), '/System/Library/CoreServices/SystemVersion.plist');
    expect(r.status).toBe(0);
  });
  const secrets = [
    path.join(os.homedir(), 'claude/shared/config/master.env'),
    path.join(os.homedir(), '.ssh'),
    path.join(os.homedir(), 'developer'),
    path.join(os.homedir(), 'Library/Keychains'),
  ];
  it.each(secrets)('%s is denied', async (file) => {
    if (!fs.existsSync(file)) return; // nothing to prove on a machine without it
    const { sandboxProfile } = await model();
    const target = fs.statSync(file).isDirectory() ? path.join(file, fs.readdirSync(file)[0] ?? '.') : file;
    const r = run(sandboxProfile(18089, HEAD), target);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Operation not permitted/);
  });
});
