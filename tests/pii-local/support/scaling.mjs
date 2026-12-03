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
/** Growth factor of fn when its input grows 4x: ~4 for linear work, ~16 for quadratic. */
export function growth4x(fn, make, n) {
  const small = make(n);
  const big = make(4 * n);
  fn(big); // warm up (JIT, regex caches) on the big input
  return fastest(fn, big) / Math.max(fastest(fn, small), 0.05);
}
/** Linear work gives ~4 (GC and cache effects push it to 5-6); quadratic gives ~16. 8 is the geometric midpoint. */
export const LINEAR_4X_MAX = 8;
