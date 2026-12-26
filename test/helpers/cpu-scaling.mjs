// Give both sizes equal input volume per round. Accumulate several clock
// ticks even on Windows, where a single short call may use zero reported CPU.
export function measureScaling(run, small, large, cpu = process.cpuUsage) {
  const multiple = large.length / small.length;
  if (!Number.isInteger(multiple) || multiple <= 1) throw new RangeError('Invalid input sizes');

  function batch(input, count) {
    const start = cpu();
    let out;
    let best = Infinity;
    for (let i = 0; i < count; i++) {
      const t = performance.now();
      out = run(input);
      best = Math.min(best, performance.now() - t);
    }
    const { user, system } = cpu(start);
    return { micros: user + system, best, out };
  }

  const samples = [];
  let largeMs = Infinity;
  for (let sample = 0; sample < 5; sample++) {
    let a = 0, b = 0;
    for (let round = 1; round <= 32; round++) {
      const left = batch(small, multiple);
      const right = batch(large, 1);
      a += left.micros;
      b += right.micros;
      largeMs = Math.min(largeMs, right.best);
      if (Math.min(a, b) < 64000) continue;
      samples.push({ ratio: multiple * b / a, outSmall: left.out, outLarge: right.out });
      break;
    }
    if (samples.length !== sample + 1) throw new Error('Insufficient CPU clock resolution');
  }
  return { ...samples.sort((a, b) => a.ratio - b.ratio)[2], largeMs };
}
