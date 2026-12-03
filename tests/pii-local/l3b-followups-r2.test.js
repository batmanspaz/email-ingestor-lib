// lib#121 Tier 2 re-check r2 (FIX-FIRST). Synthetic values only.
// 1. labelWindow left lastIndex set on the shared /g label regexes, so the NEXT findPrivateValues call (the next
//    verifyLocal, or step 3 of the same one) skipped labels: an unredacted SSN / DOB passed from the second call on.
//    Each repro runs in a FRESH process and calls verifyLocal 3 times: every call must hold.
// 2. The 'a/an member' exemption matched the plan letter 'A' ('Medigap Plan A Member W12345678'). It is gone.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERIFIER = fileURLToPath(new URL('../../pii-local-verify.js', import.meta.url));
const SCRIPT = `
const { verifyLocal } = await import(${JSON.stringify(pathToFileURL(VERIFIER).href)});
const t = process.argv[1];
const out = [];
for (let i = 0; i < 3; i++) out.push((await verifyLocal({ buffer: Buffer.from('x'), redactedText: t, kind: 'image',
  streetLineCheck: true, deps: { tesseract: async () => t } })).ok);
process.stdout.write(JSON.stringify(out));`;
const fresh3 = (t) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', SCRIPT, t], { encoding: 'utf8' }));

describe('r2 #1: no state carries between calls (fresh process, 3 calls)', () => {
  it.each([
    'Rx 1  Tax ID: 987654321', 'Claim 7  Social: 987654321', 'Claim 2 of 3   Birth Dt 01/02/1980',
    'Rx 1  Date of Birth 01/02/1980', // fails open at base too
  ])('held on every call: %j', (t) => { expect(fresh3(t)).toEqual([false, false, false]); });

  it('no shared /g regex is mutated: no lastIndex writes, no .test/.exec on a module-level /g regex', () => {
    const src = readFileSync(VERIFIER, 'utf8');
    expect(src).not.toMatch(/\.lastIndex\s*=/);
    const globals = [...src.matchAll(/^const ([A-Z_]+) = (?:\/.*\/([a-z]*)|new RegExp\(.*'([a-z]*)'\));?\s*(?:\/\/.*)?$/gm)]
      .filter((m) => (m[2] ?? m[3] ?? '').includes('g')).map((m) => m[1]);
    expect(globals).toContain('FILLERS');
    for (const g of globals) expect(src, g).not.toMatch(new RegExp(`\\b${g}\\.(?:test|exec)\\(`));
    // the label table is all /g: matchAll copies it; labelWindow's exec runs on non-global clones only
    expect(src).toMatch(/const ALL_LABELS = Object\.values\(L\)\.map\(\(re\) => new RegExp\(re\.source, re\.flags\.replace\('g', ''\)\)\);/);
  });
});

describe('r2 #2: a plan letter A is not the article a', () => {
  it.each([
    'Medigap Plan A Member W12345678', 'Medicare Part A Member W12345678', 'Group A Member W12345678',
    'Member Since 2019 W12345678', 'Medigap Plan A Member Since 2019 W12345678', 'Member Since W12345678',
    'Member Since 2019\nW12345678',
  ])('held on every call: %j', (b) => {
    expect(fresh3(`Acme Clinic LLC\nStatement of services\nPatient copy\n${b}`)).toEqual([false, false, false]);
    expect(fresh3(b)).toEqual([false, false, false]);
  });
});
