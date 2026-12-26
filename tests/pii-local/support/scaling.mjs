// #2945 L4a — machine-independent performance checks. An absolute wall-clock budget ("under 500 ms") is flaky: it
// depends on the runner (the same test took 6.7 s on the CI runner and 1.1 s on pc-server). What a perf regression
// actually changes is the GROWTH: a linear pass over 4x the input takes ~4x as long, a quadratic one ~16x. So time
// the same function on n and on 4n chars (fastest of several runs each, after a warm-up) and compare.
/** Fastest wall time of `runs` calls of fn(input), in ms. */
export function fastest(fn, input, runs = 5) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn(input);
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}
/** Growth factor of fn when its input grows 4x: ~4 for linear work, ~16 for quadratic.
 * Best of up to 3 independent measurements (stops at the first one under LINEAR_4X_MAX). CI flakes 12-12 (8.43 and
 * 9.37 against 8, both passed on rerun): a shared runner can land a GC pause or noisy neighbour on one 4n timing.
 * Linear work measures ~4-6 on at least one attempt; a quadratic regression measures ~16 on EVERY attempt (checked
 * 15.82), so this removes noise without weakening the guard. The limit is unchanged. */
export function growth4x(fn, make, n) {
  const small = make(n);
  const big = make(4 * n);
  fn(big); // warm up (JIT, regex caches) on the big input
  let best = Infinity;
  for (let attempt = 0; attempt < 3 && best >= LINEAR_4X_MAX; attempt++) {
    best = Math.min(best, fastest(fn, big) / Math.max(fastest(fn, small), 0.05));
  }
  return best;
}
/** Linear work gives ~4 (GC and cache effects push it to 5-6); quadratic gives ~16. 8 is the geometric midpoint. */
export const LINEAR_4X_MAX = 8;

const cpuMs = (fn) => { const c0 = process.cpuUsage(); fn(); const c = process.cpuUsage(c0); return (c.user + c.system) / 1000; };
/** growth4x in CPU time, small and big interleaved, fastest of 5: other processes on a busy machine do not count (#4225). */
export function cpuGrowth4x(run, build, n) {
  const small = build(n);
  const big = build(4 * n);
  run(small); // warm up
  let s = Infinity;
  let b = Infinity;
  for (let i = 0; i < 5; i++) { s = Math.min(s, cpuMs(() => run(small))); b = Math.min(b, cpuMs(() => run(big))); }
  return b / Math.max(s, 1);
}
