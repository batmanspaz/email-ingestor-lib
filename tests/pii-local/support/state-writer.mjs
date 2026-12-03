// #2945 #3553 — a real separate process for the local-ocr state-file tests. SYNTHETIC only, no OCR engine is run.
// argv: <mode> <stateFile> [n] [goFile]
//   fail   — run n engine timeouts (each one a failure that must be counted) after <goFile> appears, then exit
//   health — print localOcrHealth({stateFile}) as JSON from a fresh process (its in-memory stats are empty)
import fs from 'node:fs';
import { runLocalOcr, localOcrHealth } from '../../../local-ocr.js';

const [mode, stateFile, n = '0', goFile] = process.argv.slice(2);
if (mode === 'health') {
  process.stdout.write(JSON.stringify(localOcrHealth({ stateFile, osBuild: 'b', benchmarkOsBuild: 'b', cliPath: process.execPath })));
} else if (mode === 'fail') {
  const timeout = async () => { const e = new Error('t'); e.code = 'ETIMEDOUT'; throw e; };
  const deadline = Date.now() + 10_000;
  while (goFile && !fs.existsSync(goFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
  for (let i = 0; i < Number(n); i++) {
    await runLocalOcr(Buffer.from('x'), { deps: { execFile: timeout, cliPath: process.execPath, osBuild: async () => 'b', stateFile } });
  }
  if (process.send) process.send('done');
}
