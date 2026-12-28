# Working on xnu-metal-unkernel

How to build, run and test this repository, and where things are. Plans and open work: [TODO.md](TODO.md). Decisions, how-tos and measurements: [agent-log.md](agent-log.md). Licenses: [README.md](README.md#licenses).

## Build and run (on a Mac)

```
scripts/setup.sh && scripts/xnu-prepare.sh        # upstreams, kwemu, XNU's inputs
scripts/xnu-triage-all.sh                          # the XNU objects (~1 min on 10 cores)
node tools/xnu-node/vendor-net.ts                 # unkernel's network stack -> work/vendor
W=$PWD/work; bash tools/xnu-node/boot-iter.sh $W/xnugen/cfg $W/triage/objects/obj $W/bi

XNU_WASM_OUT=$PWD/work/macos-cli.dmg scripts/make-disk.sh cli   # a disk from this Mac (no sudo)
node tools/xnu-node/udif-expand.ts work/macos-cli.dmg work/macos-cli.img
node tools/xnu-node/hfs-rootown.ts work/macos-cli.img
XNU_BOOTARGS=-s node tools/xnu-node/run.ts work/bi/xnu.wasm --boot --disk work/macos-cli.img --net
```

The last line is an interactive macOS shell (Ctrl-] quits). In the browser:
`node web/serve.ts` (after `cd web && npm install --ignore-scripts`), open
`http://localhost:8080/?XNU_BOOTARGS=-s&net=1` and drop the .dmg on the page:
it is inflated into the page's private storage (OPFS), never uploaded.

Tests: `python3 tests/guests/run.py work/bi` (static guests, HFS+ roots),
`python3 tests/macos/run.py` (macOS user space), `cd tests/browser && npx
playwright test` (the same in Chrome), `tests/link/arm64_div.test.ts`.

## Layout

- `port/`: the wasm machine layer (pmap, fibers, interrupts, user mode on
  kwemu, devices: disk, console, network) and stand-ins for closed kexts
  (AMFI, Sandbox policies); `patches/xnu/`, `patches/kwemu/`,
  `patches/libpthread/`, `patches/libdispatch/`: changes carried on pinned
  upstreams
- `host/`: the one host (kernel imports, fibers, disk, UDIF, HFS+ ownership),
  used by `tools/xnu-node/run.ts` (Node) and `web/` (page + Worker)
- `tools/xnu-gen/`, `tools/migcom/`, `tools/xnu-triage/`, `tools/xnu-link/`:
  XNU's generated inputs, the compile and the link (`arm64_div.mjs` gives the
  module arm64's division semantics)
- `scripts/make-disk.sh`: a bootable disk image from this Mac's macOS
- `.github/workflows/browser.yml`: build on Linux, boot in Chrome on Linux and Windows
