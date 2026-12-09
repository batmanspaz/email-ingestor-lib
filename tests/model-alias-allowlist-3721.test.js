// tasks.db #3721 (stack audit 2026-12-08) — TEST-FIRST.
//
// 1. models.js is this lib's ONE allow-listed mirror of @hx/model-config (dev-rules §7 / Rule 12).
//    It can't import model-config (private TS workspace package in batmanspaz/harness; consumers pin
//    this lib by git SHA), so it stays a hand mirror. tests/ocr-model-alias-2536.test.js checks its
//    VALUES against model-config; this test pins its SCOPE: no other shipped source file in the lib may
//    carry a raw Claude model id. A new raw id anywhere else fails here instead of becoming a fourth map.
// 2. @anthropic-ai/sdk is pinned EXACTLY (no ^ / ~ range) and package-lock.json installs that version.
//    A floating range let an SDK bump reach consumers without a reviewed PR (stack audit 2026-12-08).

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAW_ID = /claude-(haiku|sonnet|opus|fable|mythos)-[0-9]/;
const ALLOW = new Set(['models.js']);
// Not shipped lib source: tests, deps, nested independent clones (gitignored), local tooling.
const SKIP_DIRS = new Set(['node_modules', 'tests', '.git', '.github', '.claude', 'anthropic-gateway', 'harness', 'telemetry']);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) out.push(...sourceFiles(p));
    } else if (/\.(m?js|cjs|ts|py|sh)$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe('#3721 models.js is the only raw-model-id file in the lib', () => {
  it('no shipped source file other than models.js contains a raw Claude model id', () => {
    const offenders = sourceFiles(ROOT)
      .map((p) => relative(ROOT, p))
      .filter((rel) => !ALLOW.has(rel) && RAW_ID.test(readFileSync(join(ROOT, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('models.js itself is still the mirror (has raw ids, says it mirrors @hx/model-config)', () => {
    const src = readFileSync(join(ROOT, 'models.js'), 'utf8');
    expect(src).toMatch(RAW_ID);
    expect(src).toMatch(/@hx\/model-config/);
  });
});

describe('#3721 @anthropic-ai/sdk is pinned exactly', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const spec = pkg.dependencies['@anthropic-ai/sdk'];

  it('package.json spec is an exact x.y.z version (no ^, ~, range or tag)', () => {
    expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('package-lock.json root spec and installed version both equal the pin', () => {
    expect(lock.packages[''].dependencies['@anthropic-ai/sdk']).toBe(spec);
    expect(lock.packages['node_modules/@anthropic-ai/sdk'].version).toBe(spec);
  });
});
