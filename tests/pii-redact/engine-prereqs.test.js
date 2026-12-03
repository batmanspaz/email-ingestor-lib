// GREEN guard (R2, Sonnet M10): engine tests must FAIL, not silently skip, on a machine without the local engine.
// #2945 L4a (plan Q3, Paul 2026-12-02): the local engine runs on pc-server (macOS) only. This guard and the fixture
// harness run there (npm run test:darwin, enforced by tests/platform-guard.test.js) and skip on the Linux CI runner,
// with the reason in the suite name. On macOS a missing prerequisite still FAILS here.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { DARWIN, MACOS_ONLY } from '../support/platform.mjs';

describe.runIf(DARWIN)(`local redaction engine prerequisites are present ${MACOS_ONLY}`, () => {
  it('python3 can import PyMuPDF (fitz) and Pillow', () => {
    const v = execFileSync('python3', ['-c', 'import fitz, PIL; print(fitz.VersionBind)']).toString().trim();
    expect(v).toMatch(/^\d+\.\d+/);
  });
  it('tesseract is on PATH', () => {
    expect(execFileSync('tesseract', ['--version']).toString()).toMatch(/tesseract/i);
  });
});
