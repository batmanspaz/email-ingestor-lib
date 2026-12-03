// #2945 L1 — lazy module loader for the local-PII RED contract.
// Each test awaits load('<module>.js') itself, so while a module does not exist EVERY test fails individually with
// "Cannot find module" (the right RED reason, countable per test) instead of the whole file failing once at import.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const load = (rel) => import(new URL(`../../../${rel}`, import.meta.url).href);
/** Source text of a lib module (for static independence / no-network checks). Throws ENOENT while it is missing. */
export const source = (rel) => fs.readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
