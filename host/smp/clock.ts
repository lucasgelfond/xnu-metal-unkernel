// One 24 MHz counter for every CPU. performance.now() counts from each Worker's own start, so the base is
// performance.timeOrigin + now(); the sources may differ by the timer's granularity, and XNU panics on time that
// goes backwards between CPUs ("Non-monotonic time"), so a shared word keeps the largest value seen.
// shared: BigInt64Array(1) on a SharedArrayBuffer; base: CPU 0's clockBase(), sent to the others.
export const clockBase = () => performance.timeOrigin + performance.now();
export function makeClock({ shared, base, skew = () => 0n }) {
  const originDelta = performance.timeOrigin - base;
  return () => {
    const raw = BigInt(Math.floor((originDelta + performance.now()) * 24000));
    const sk = skew();
    const now = sk === 0n ? raw : raw + sk;
    let last = Atomics.load(shared, 0);
    for (;;) {
      if (now <= last) return last;
      const prev = Atomics.compareExchange(shared, 0, last, now);
      if (prev === last) return now;
      last = prev;
    }
  };
}
