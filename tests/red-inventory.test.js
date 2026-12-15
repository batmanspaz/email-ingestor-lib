// #2945 L4a (plan Q3): CI runs `npm run test:green`, which excludes every `*.red.test.js`. So the exclude must never
// hide anything but the planned REDs: this pins the EXACT list. Today that is the seven 10-15 PDF-engine contract files
// (redactBuffer / vault / reporter; out of #2945 scope) plus the #3858 P0 poll "Not junk" contract. A RED that goes green is renamed to `.test.js`; a new RED needs
// this list changed in review, on purpose.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_RED = [
  'tests/pii-redact/engine-images.red.test.js',
  'tests/pii-redact/engine-other.red.test.js',
  'tests/pii-redact/engine-pdf.red.test.js',
  'tests/pii-redact/modes-vault-report.red.test.js',
  'tests/pii-redact/no-network.red.test.js',
  'tests/pii-redact/reporter.red.test.js',
  'tests/pii-redact/temp-hygiene.red.test.js',
  'tests/poll-not-junk-3858.red.test.js', // #3858 P0: "Not junk" re-entry (Phase 2 renames it to .test.js)
];
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(path.relative(ROOT, p).split(path.sep).join('/'));
  }
  return out;
}

describe('RED inventory (what test:green may exclude)', () => {
  const files = walk(ROOT);
  it('the *.red.test.js files are exactly the seven 10-15 PDF-engine contract files plus #3858 P0', () => {
    expect(files.filter((f) => /\.red\.test\.[cm]?[jt]s$/.test(f)).sort()).toEqual(ALLOWED_RED);
  });
  it('no RED hides under another spelling (.red.spec, -red.test, .RED.)', () => {
    expect(files.filter((f) => /(?:^|[/._-])red[.-](?:test|spec)\./i.test(f) && !ALLOWED_RED.includes(f))).toEqual([]);
  });
  it('test:green excludes only *.red.test.js, and CI runs test:green', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:green']).toBe('vitest run --dir tests --exclude "**/*.red.test.js"');
    const ci = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(ci).toMatch(/^\s+run: npm run test:green\s*$/m);
    expect(ci).not.toMatch(/npx vitest run/);
  });
  it('test:darwin runs the same set and insists on macOS', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:darwin']).toBe('REQUIRE_DARWIN=1 vitest run --dir tests --exclude "**/*.red.test.js"');
  });
});
