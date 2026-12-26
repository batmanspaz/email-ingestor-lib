/**
 * mulberry32: a full-period 32-bit generator, floats in [0, 1). #4194: the `seed * 1103515245 + 12345` LCG used by older
 * fuzz tests loses precision past 2^53 and falls into a short cycle (60,000 iterations gave about 1,650 distinct inputs).
 */
export function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
