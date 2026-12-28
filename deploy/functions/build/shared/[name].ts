// Pages Function for /build/shared/<name>: the several-CPU kernel's files that build-site.sh split into parts
// (xnu.wasm, xnu-cpu.wasm: over Pages' 25 MiB). The same code as ../[name].ts, which reads the manifest and the parts
// from the directory of the request.
export { onRequest } from '../[name].ts';
