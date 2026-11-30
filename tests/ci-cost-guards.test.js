// tasks.db #3179 (2026-11-29): GitHub Actions cost. ci.yml ran on `push` to EVERY branch ("**") AND on
// `pull_request`, so each commit on a PR branch ran the same suite twice. Same fix as intake #360 / cs-hub #285:
//   - push runs only on main (post-merge signal stays)
//   - pull_request to main is kept (the required checks come from here)
//   - a newer commit on the same PR cancels the superseded PR run; non-PR runs each get their own group
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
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

// tasks.db #3179 (2026-11-29): secret-scan.yml ran on `push` (every branch) AND on `pull_request`, so every PR commit
// was scanned twice by the same gitleaks job (~40% of this workflow's runs were the pull_request duplicate). The
// pull_request trigger is dropped; push to EVERY branch stays (the reason it was kept in the 11-19 change: a branch
// without a PR is still scanned). The required `scan` check is satisfied by the push run on the PR head commit.
describe('secret-scan.yml: scan once per pushed commit, on every branch (#3179)', () => {
  const lines = strip(readFileSync(join(ROOT, '.github', 'workflows', 'secret-scan.yml'), 'utf8'));
  const on = block(lines, 'on');
  const jobsBlock = block(lines, 'jobs');

  it('still scans pushes to every branch (no branch filter)', () => {
    expect(on).toMatch(/^ {2}push:\s*$/m);
    expect(on).not.toMatch(/branches/);
  });

  it('has no pull_request trigger (it only duplicated the push scan of the same commit)', () => {
    expect(on).not.toMatch(/pull_request/);
  });

  it('keeps the required check job id `scan`, gitleaks with full history, and a timeout', () => {
    expect(jobsBlock).toMatch(/^ {2}scan:\s*$/m);
    expect(jobsBlock).toContain('gitleaks/gitleaks-action@v2');
    expect(jobsBlock).toMatch(/fetch-depth: 0/);
    expect(jobsBlock).toMatch(/^ {4}timeout-minutes:\s*\d+/m);
  });
});
