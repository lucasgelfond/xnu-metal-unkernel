// node tests/link/arm64_div.test.ts MODULE.wasm (tests/link/arm64_div.c after arm64_div.mjs)
import fs from 'node:fs';
const { exports: e } = (await WebAssembly.instantiate(fs.readFileSync(process.argv[2]))).instance;
const MIN32 = -2147483648, MIN64 = -(2n ** 63n);
const cases: [string, number | bigint, number | bigint, number | bigint][] = [
  ['i32_div_s', 7, 2, 3], ['i32_div_s', 7, 0, 0], ['i32_div_s', MIN32, -1, MIN32], ['i32_div_s', -7, 2, -3],
  ['i32_div_u', 7, 0, 0], ['i32_div_u', -1, 2, 2147483647],
  ['i32_rem_s', 7, 0, 7], ['i32_rem_s', MIN32, -1, 0], ['i32_rem_s', -7, 2, -1],
  ['i32_rem_u', 7, 0, 7], ['i32_rem_u', 7, 4, 3],
  ['i64_div_s', 7n, 0n, 0n], ['i64_div_s', MIN64, -1n, MIN64], ['i64_div_s', -9n, 2n, -4n],
  ['i64_div_u', 9n, 0n, 0n], ['i64_div_u', -1n, 2n, 2n ** 63n - 1n],
  ['i64_rem_s', 9n, 0n, 9n], ['i64_rem_s', MIN64, -1n, 0n],
  ['i64_rem_u', 9n, 0n, 9n], ['i64_rem_u', 9n, 4n, 1n],
];
let bad = 0;
for (const [f, a, b, want] of cases) {
  let got = (e[f] as any)(a, b);
  if (typeof want === 'bigint') got = BigInt.asIntN(64, got), want === BigInt.asIntN(64, want) || 0;
  const w = typeof want === 'bigint' ? BigInt.asIntN(64, want) : want | 0;
  if ((typeof got === 'bigint' ? got : got | 0) !== w) { bad++; console.log(`FAIL ${f}(${a}, ${b}) = ${got}, want ${w}`); }
}
console.log(`arm64_div: ${cases.length - bad}/${cases.length} ok`);
process.exit(bad ? 1 : 0);
