// lib#148 r2: the ONLY characters base masked that head may leave clear (#3566). A valid date DIRECTLY after an
// SSN-kind label (label, then filler only) and, joined to it by spaces / a dash, a trailing run of fewer than 5 digits
// ('SSN 12-03-2026 9am': the hour). Nothing else: no account-label date, no toll-free, no tracking run.
import { dateLengthAt, SSN_LABEL_ALTERNATION } from '../../../pii-rules.js';

const SSN_LABEL = new RegExp(`(?<![A-Za-z])(?:${SSN_LABEL_ALTERNATION})(?![a-z])`, 'gi');
const FILL = /^[\s:#.\-*=\/|$]*/;

/** Uint8Array over text: 1 = a character head may leave clear although base masked it. */
export function excusedChars(text) {
  const ex = new Uint8Array(text.length);
  for (const lm of text.matchAll(SSN_LABEL)) {
    const k = lm.index + lm[0].length + FILL.exec(text.slice(lm.index + lm[0].length, lm.index + lm[0].length + 60))[0].length;
    const l = dateLengthAt(text, k);
    if (!l) continue;
    ex.fill(1, k, k + l);
    const tail = /^(?:[ \t]{1,3}|[ \t]{0,3}-[ \t]{0,3})(\d+)(?![0-9])/.exec(text.slice(k + l, k + l + 40));
    if (tail && tail[1].length < 5) ex.fill(1, k + l, k + l + tail[0].length);
  }
  return ex;
}
