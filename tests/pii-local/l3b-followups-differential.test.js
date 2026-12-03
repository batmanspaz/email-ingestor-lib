// lib#121 (#3550) base-vs-head differential. This is a verifier: a change that clears a false hold must not let
// anything else through. Everything the pre-PR verifier (frozen at 2050230, vendored under fixtures/verifier-base/)
// held must still be held, except the false holds this PR clears on purpose (support/l3b-diff-cases.mjs
// INTENDED_CLEARS). Base and head each run in their own process, so module state (a /g regex's lastIndex) in one
// cannot hide or cause a difference in the other. Synthetic values only.
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { INTENDED_CLEARS } from './support/l3b-diff-cases.mjs';

const run = promisify(execFile);
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const RUNNER = here('./support/l3b-diff-run.mjs');
const verdicts = async (verifier) =>
  JSON.parse((await run(process.execPath, [RUNNER, verifier], { maxBuffer: 64 * 1024 * 1024 })).stdout);

describe('lib#121 differential: nothing the base verifier held passes at head', () => {
  it('over the repro set and the 1,600-document corpus, only the intended clears change', async () => {
    const [base, head] = await Promise.all([
      verdicts(here('./fixtures/verifier-base/pii-local-verify.base-2050230.js')),
      verdicts(here('../../pii-local-verify.js')),
    ]);
    expect(base.total).toBeGreaterThan(3000);
    expect(base.held.length).toBeGreaterThan(1000); // the check can fail: base holds every unredacted corpus doc
    expect(head.unstable).toEqual([]); // the same input gets the same answer on every call
    const headHeld = new Set(head.held);
    expect(base.held.filter((id) => !headHeld.has(id)).sort()).toEqual([...INTENDED_CLEARS].sort());
  }, 300_000);
});
