// #2945 L4a: the macOS-only suites skip on the Linux CI runner (tests/support/platform.mjs), so pc-server is the only
// place they run. This guard makes that real: `npm run test:darwin` fails off macOS, and on macOS every prerequisite
// those suites need must be present — a missing one is a failure here, never a silent skip there.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DARWIN, MACOS_ONLY } from './support/platform.mjs';

describe('platform guard', () => {
  it('npm run test:darwin (REQUIRE_DARWIN=1) runs on macOS only', () => {
    if (process.env.REQUIRE_DARWIN === '1') expect(process.platform).toBe('darwin');
  });
});

describe.runIf(DARWIN)(`macOS prerequisites of the macOS-only suites ${MACOS_ONLY}`, () => {
  it('swiftc is available (builds the Vision CLI)', () => {
    expect(execFileSync('/usr/bin/xcrun', ['--find', 'swiftc'], { encoding: 'utf8' }).trim()).toMatch(/swiftc$/);
  });
  it('sandbox-exec exists (network-denied OCR)', () => { expect(fs.existsSync('/usr/bin/sandbox-exec')).toBe(true); });
  it('the firmlink root exists (/System/Volumes/Data)', () => { expect(fs.existsSync('/System/Volumes/Data')).toBe(true); });
  it('/Volumes exists (removable/network mounts are refused under it)', () => { expect(fs.existsSync('/Volumes')).toBe(true); });
});
