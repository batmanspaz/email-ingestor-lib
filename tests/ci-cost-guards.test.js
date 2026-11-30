// tasks.db #3179 (2026-11-29): GitHub Actions cost. ci.yml ran on `push` to EVERY branch ("**") AND on
// `pull_request`, so each commit on a PR branch ran the same suite twice. Same fix as intake #360 / cs-hub #285:
//   - push runs only on main (post-merge signal stays)
//   - pull_request to main is kept (the required checks come from here)
//   - a newer commit on the same PR cancels the superseded PR run; non-PR runs each get their own group
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const strip = (src) => src.split('\n').filter((l) => !/^\s*#/.test(l));
function block(lines, key) {
  const start = lines.findIndex((l) => l === `${key}:` || l.startsWith(`${key}: `));
  if (start < 0) return '';
  const end = lines.findIndex((l, i) => i > start && /^[A-Za-z]/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

describe('.github/workflows/ci.yml cost guards (#3179)', () => {
  const lines = strip(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));
  const on = block(lines, 'on');
  const conc = block(lines, 'concurrency');

  it('runs push only on main (no push-to-every-branch duplicate of the PR run)', () => {
    expect(on).toMatch(/^ {2}push:\s*\n {4}branches: \[main\]/m);
    expect(on).not.toMatch(/"\*\*"/);
  });

  it('keeps the pull_request trigger to main that the required checks come from', () => {
    expect(on).toMatch(/^ {2}pull_request:\s*\n {4}branches: \[main\]/m);
  });

  it('cancels a superseded PR run, and never groups non-PR runs together', () => {
    const group = /group:\s*(.+)/.exec(conc)?.[1] ?? '';
    expect(group).toContain('github.event.pull_request.number');
    expect(group).toContain('github.run_id');
    expect(/cancel-in-progress:\s*(.+)/.exec(conc)?.[1]?.trim()).toBe("${{ github.event_name == 'pull_request' }}");
  });
});

// tasks.db #3179 (2026-11-29): secret-scan.yml ran on `push` (every branch) AND on `pull_request`, scanning each PR
// commit twice. The pull_request trigger is dropped; push to EVERY branch stays (Paul 11-19). Review fix (same day):
// gitleaks-action@v2 on push scans only the pushed commits, so a secret in an earlier PR commit went green on a clean
// head. .github/scripts/secret-scan.sh now scans origin/<default>..HEAD on a branch, BEFORE..AFTER on the default
// branch. The range tests below run real git fixtures; the workflow's bite step runs the real gitleaks binary.
describe('secret-scan.yml: whole-branch scan on every pushed branch (#3179)', () => {
  const lines = strip(readFileSync(join(ROOT, '.github', 'workflows', 'secret-scan.yml'), 'utf8'));
  const on = block(lines, 'on');
  const jobsBlock = block(lines, 'jobs');

  it('still scans pushes to every branch (no branch filter), and has no pull_request duplicate', () => {
    expect(on).toMatch(/^ {2}push:\s*$/m);
    expect(on).not.toMatch(/branches/);
    expect(on).not.toMatch(/pull_request/);
  });

  it('keeps job id `scan`, full history, a timeout, the bite step and the range script; no payload-only action', () => {
    expect(jobsBlock).toMatch(/^ {2}scan:\s*$/m);
    expect(jobsBlock).toMatch(/fetch-depth: 0/);
    expect(jobsBlock).toMatch(/^ {4}timeout-minutes:\s*\d+/m);
    expect(jobsBlock).toContain('bash .github/scripts/secret-scan-bite.sh');
    expect(jobsBlock).toContain('bash .github/scripts/secret-scan.sh');
    expect(jobsBlock).toMatch(/GITLEAKS_SHA256:\s*[0-9a-f]{64}/);
    expect(jobsBlock).not.toContain('gitleaks/gitleaks-action');
    for (const v of ['github.event.repository.default_branch', 'github.ref_name', 'github.event.before', 'github.sha']) {
      expect(jobsBlock).toContain(v);
    }
  });
});

describe('secret-scan.sh range: the head-SHA check covers the whole branch (#3179 review fix)', () => {
  const SCRIPT = join(ROOT, '.github', 'scripts', 'secret-scan.sh');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
  const range = (cwd, env) =>
    execFileSync('bash', [SCRIPT], { cwd, encoding: 'utf8', env: { ...process.env, PRINT_RANGE: '1', ...env } }).trim();
  let dir, base, a, b;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'scan-range-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.invalid');
    git(dir, 'config', 'user.name', 't');
    writeFileSync(join(dir, 'f'), '0');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-qb', 'feature');
    for (const [n, v] of [['A', '1'], ['B', '2']]) {
      writeFileSync(join(dir, n), v);
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', n);
    }
    b = git(dir, 'rev-parse', 'HEAD');
    a = git(dir, 'rev-parse', 'HEAD~1');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // 2026-11-29 re-review (SHOULD, data leak): plain `git log -p` shows no diff for a merge commit, so a secret added
  // while resolving a merge was never scanned. The bite step proves it against the real gitleaks binary.
  it('scans merge commits too (--diff-merges=first-parent), and the bite covers merge + clean control', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    expect(script).toMatch(/--log-opts="--diff-merges=first-parent \$range"/);
    const bite = readFileSync(join(ROOT, '.github', 'scripts', 'secret-scan-bite.sh'), 'utf8');
    expect(bite).toContain('git merge');
    expect(bite).toContain('leaks found');
    expect(bite).toMatch(/clean control/);
  });

  it('non-default branch: scans EVERY branch commit (A and B), not just the pushed head', () => {
    const r = range(dir, { DEFAULT_BRANCH: 'main', REF_NAME: 'feature', BEFORE: a, AFTER: b, BASE_REF: 'main' });
    const commits = git(dir, 'rev-list', r).split('\n');
    expect(commits).toEqual(expect.arrayContaining([a, b]));
    expect(commits).not.toContain(base);
  });

  it('non-default branch with no default ref to compare: falls back to full history (more, never less)', () => {
    const r = range(dir, { DEFAULT_BRANCH: 'main', REF_NAME: 'feature', AFTER: b, BASE_REF: 'origin/does-not-exist' });
    expect(git(dir, 'rev-list', r).split('\n')).toEqual(expect.arrayContaining([base, a, b]));
  });

  it('default branch: scans the pushed range BEFORE..AFTER; full history when BEFORE is all zeros', () => {
    expect(range(dir, { DEFAULT_BRANCH: 'feature', REF_NAME: 'feature', BEFORE: a, AFTER: b })).toBe(`${a}..${b}`);
    const r = range(dir, { DEFAULT_BRANCH: 'feature', REF_NAME: 'feature', BEFORE: '0'.repeat(40), AFTER: b });
    expect(git(dir, 'rev-list', r).split('\n')).toEqual(expect.arrayContaining([base, a, b]));
  });
});
