// Runs every lib#121 differential case through ONE verifier, in its own process (no state shared with the other
// verifier). Each case is verified 3 times; it counts as held only if all 3 calls hold, and any case whose answer
// changes between calls is reported as unstable.
// usage: node l3b-diff-run.mjs <absolute path to a pii-local-verify.js>   -> JSON { held: [ids], unstable: [ids] }
import { pathToFileURL } from 'node:url';
import { diffCases } from './l3b-diff-cases.mjs';

const { verifyLocal } = await import(pathToFileURL(process.argv[2]).href);
const held = [];
const unstable = [];
for (const c of diffCases()) {
  const res = [];
  for (let i = 0; i < 3; i++) {
    res.push((await verifyLocal({ buffer: Buffer.from('x'), redactedText: c.redactedText, kind: 'image',
      streetLineCheck: c.streetLineCheck, deps: { tesseract: async () => c.read } })).ok);
  }
  if (new Set(res).size > 1) unstable.push(c.id);
  if (res.every((ok) => ok === false)) held.push(c.id);
}
process.stdout.write(JSON.stringify({ held, unstable, total: diffCases().length }));
