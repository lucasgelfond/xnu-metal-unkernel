# Validation epoch (patches/kwemu/0026–0028, port/osfmk-wasm hooks)

Status: **built, tested, and measured** (Apple Silicon MacBook Air, macOS 27.2.1, Node 24.12.0, Zig 0.16.0, LLVM 18.1.8; plus Linux Node 24 / Zig 0.16.0). Prototype and AOT replay measurement: `tools/kwemu-aot/ceiling-study.patch`,
`docs/kwemu-ceiling.md` section 3 item 1, `work/rerun/results.txt` step2 (`epoch`: -6 % / -5 % / -14 % ns per guest instruction on q9 / ws / l3).

## 1. What is validated today

Two levels, both per CPU:

* **Chain generation** (`Cpu.priv.chain_gen`, `chainStale()`, patches 0021/0022). Every AOT registry entry (`Ent.gen`) and every JIT chain entry remembers the
  generation it was found valid under; a lookup under the same generation enters without a look. Any event that could make a lookup answer differ bumps it:
  every flush, an address-space switch (`kw_set_pgd`), a retire, a store into marked code, IC IVAU, JIT slot management. 0021's `exec_seen` filter keeps
  flushes of data pages from bumping it; 0022 handles the 32-bit wrap (`chainClear` every 0xffff bumps).
* **Validation** (`aot.zig validate`). When an entry's generation is stale, the function is checked against memory: for each range, `execHost(pc)` per page
  (it must still be mapped executable) and **every instruction word compared** with what was translated; then `markCode` re-marks the chunks so that this CPU's
  own stores into them are seen. Cost: ~6 % of host instructions in the replays (`kwemu-ceiling.md` row "validates"), because a function is revalidated after
  *every* generation bump, including each address-space switch (the shared cache's functions are the same words in every process) and every TLB flush.

## 2. What the epoch replaces

Only the word comparison (and re-marking) of the second level; the chain generation stays as the cheap first filter. A function whose generation went
stale is accepted without comparing words when all of these hold (the "short way", `validate`):

1. its **memo** exists: the last full check recorded the CPU's epoch (`lep`), the global epoch (`gep`) and a hash (`sig`) of the host pages its ranges were found on;
2. `cpu.priv.a64.code_epoch == lep` and `valid_epoch == gep`;
3. `execHost` succeeds for every page of every range now and the host pages hash to `sig` (same frames, still executable; one TLB lookup per page, a 4 KiB page
   is up to 1024 words).

Otherwise the long way runs as before and refreshes the memo. Invariant that makes the short way sound: *while neither epoch moves, the words in the frames
behind the memo, and the marks on them, are what the last full check saw.* Everything that can break it moves an epoch (section 3).

An address-space switch does **not** move any epoch: it changes which frames a VA names, which the `sig` comparison sees, not what is in a frame. This is where
the gain comes from (the same libsystem/dyld-cache function runs in every process, in the same frames).

### Block Validation Epoch (`patches/kwemu/0028-block-validation-epoch.patch`)

Patch `0028` extends the same validation-epoch invariant from AOT functions to decoded/JIT `Block` entries in `kwemu.zig:lookupSlow()`:

* Each `Block` stores the packed lower 32 bits of `code_epoch +% valid_epoch` in the previously unused 32-bit slot `BlockState.vep` (zero bytes added; `Block` remains 64 bytes / one cache line), while `Priv.a64.vep_hi` tracks the upper 32 bits (clearing all `vep` slots on 32-bit wrap).
* On a `lookupSlow()` hit (`b.pc == pc and b.host == host and b.op != op_gone`), `blockEpochHit(b.jx.vep)` skips `D.validate()` (word-by-word instruction re-read) and `markCode()` when neither `code_epoch` nor `valid_epoch` has moved since the block was decoded or last validated.
* `flushAllKeep()` (used by `setPgd`) keeps `exec_seen` intact so a subsequent `flushRange` on a page whose block or AOT memo predates `setPgd` still sees the bit and bumps `code_epoch`; `flushAll()` clears `exec_seen` and bumps `code_epoch` once without double-bumping `chain_gen`.
* `clearMarks()` calls `self.codeChanged()` (bumping both `code_epoch` and `chain_gen`) so `resetNursery()` forces AOT entries and blocks to re-validate and re-mark rather than bypassing via `chain_gen`; `resetCache()` relies on `clearMarks()` instead of bumping twice.

## 3. Every event that bumps it

Own epoch, `Cpu.codeChanged()` = `code_epoch +%= 1; chainStale()` (kwemu.zig; each site below used to call plain `chainStale()`):

| site | why |
|---|---|
| `flushAll` (kw_flush_tlb_all, `kw_cpu_init`, `kw_set_isa`) | everything may have changed (bumps `code_epoch` + clears `exec_seen`, then `flushAllKeep` bumps `chain_gen` once) |
| `flushRange` when a page in the range has an `exec_seen` bit | a code mapping on this CPU was dropped; data flushes do not bump (0021's filter; `exec_seen` survives `setPgd`) |
| `retireAll` (the cross-CPU IVAU catch-up) | another CPU invalidated code |
| `icInvalidate` (this CPU's IC IVAU) | code written without a store this CPU saw |
| `codeStore` (own store into a marked chunk) | the code changed; the chunk's mark is cleared |
| `clearMarks` (nursery reset, `resetCache`), `resetTenured` | marks dropped: nothing watches the chunks any more, and the short way does not re-mark (`clearMarks` calls `codeChanged()` so both `code_epoch` and `chain_gen` move). **Most important invariant: no mark disappears without a bump** (checked: `markChunks` only takes a slot with mask 0 or turns it wild) |
| NOT `setPgd` | now `flushAllKeep()` (keeps `exec_seen` and both epochs; moves `chain_gen` and flushes TLB) |
| NOT jitcore's `chainStale()` (slot free/drop/clock) | JIT management, not code content |

Global epoch `tier.valid_epoch` (`bumpValidEpoch()`, atomic RMW):

| site | why |
|---|---|
| `tier.icIvau` (any CPU, before it bumps the IVAU `code_epoch`) | cross-CPU code write with maintenance |
| `kw_code_changed()` called by the kernel pmap, after it wrote the page table: `user_remove_page` (X mapping removed: pmap_remove, pmap_page_protect NONE, replace by another page), `pmap_protect_options` dropping X, `pmap_enter` same page without X, `pv_break` (SMP) / `pv_retarget` (UP): the page's home moves, `pmap_nest`, `pmap_unnest` | frame freed or moved or unmapped while this CPU's root is not the loaded one, so no `kw_flush_*` reaches it (`xnu_wasm_user_tlb_flush`'s `root == wasm_kw_pgd`; `xnu_smp_shootdown` skips CPUs with another root). A frame freed by process A and mapped by process B at the same VA with other code is exactly the case the short way would miss. Data mappings never call it |
| `xnu_wasm_user_ptr(write)` on a PTE with X (copyout etc. into executable pages) | kernel store into code, which no mark sees. Bumps at once and again where this CPU next enters user mode (the caller stores after the call) |

## 4. SMP ordering argument (one Web Worker per CPU, shared memory)

State: per-CPU registry, memo and `code_epoch` (private to the CPU's worker; no sharing, no atomics). `valid_epoch` is one word in shared linear memory on its
own 128-byte line, zero in the data segment (so a later-instantiated CPU does not reset it), written only by atomic RMW (a plain `+=` would lose a bump when two
CPUs race, and a lost bump is a stale pass), read by plain load in the short way (JavaScriptCore compiles atomic loads as RMW: the tier.zig note) and by an
acquire load at the start of a long check.

* **Writer side (kernel or IVAU CPU A):** change (page table / bytes) -> `kw_code_changed` (seq_cst RMW) -> [for pmap: `fence`, flush requests, wait for acks].
* **Reader side (CPU B) short way:** reads `valid_epoch`. If it still sees the old value, B simply has not observed A's change yet: the same race exists on
  hardware before the shootdown/IVAU completes, and the existing protocols close it: B cannot run past the next block boundary after an IVAU (the tier epoch,
  64 instructions), and `xnu_smp_shootdown` does not return before every CPU that is in user mode has acked; a CPU that is not in user mode answers before
  `kw_run` (`open_window`). Seq_cst loads of `flush_req` / `irq` in that path give B visibility of A's earlier RMW, so B's next plain load of `valid_epoch` sees
  it. The frame is not reused until the shootdown returned.
* **Reader side, long way:** reads `valid_epoch` with **acquire before the words**, records it after. A change that lands while B compares words has bumped
  the epoch after the change; B's memo then holds the older value and the next validation redoes it. (The prototype read the epoch after the words; fine on one
  CPU, wrong on several.)
* **IVAU:** A bumps `valid_epoch` first, then `code_epoch` (tier). B sees the tier bump with a plain load, then `epochCatchUp` executes a full barrier (atomic RMW),
  so the `valid_epoch` read by the validation that follows is no older than A's first bump. B's `retireAll` also bumps B's own epoch.
* **Own stores:** B's stores into marked code take `codeStore` -> own bump, as one CPU.
* **Not covered, by design:** another CPU's store into executable memory with **no** IC IVAU and no kernel involvement. The architecture needs IVAU + ISB there
  (JavaScriptCore does it); the old long way happened to catch it at the next generation change, the short way does not.
* **Hash collisions in `sig`:** 64-bit multiplicative hash over the host-page numbers; a collision needs two different frame sets with equal hash and every
  epoch unchanged.

## 5. Self-modifying / JIT'd guest code

JavaScriptCore: it writes code (own store: marked page -> `codeStore` -> own epoch bump -> all memos of this CPU fail -> long way) and IC IVAUs (global bump:
every CPU's memos fail). Cost: every JIT code emission makes every CPU redo long validations once per function it touches next. That is the old cost, not a new
one; but a CPU that JITs constantly can keep the others on the long way (watch `n_fast / n_validate`).
W^X flips (`pmap_protect` / `mprotect`): X dropped -> `kw_code_changed`; pages only ever X-mapped from a file (the common case) never bump.

## 6. Verification & Measurements

Completed checks (`patches/kwemu/0001..0028` + `port/osfmk-wasm/wasm_pmap.c` + `port/osfmk-wasm/wasm_user.c`):

1. **kwemu unit & JIT tests** (Apple Silicon Mac & Linux, Zig 0.16.0, Node 24):
   * `zig build test -Doptimize=ReleaseFast -Dfilter="epoch"`: 222/222 native unit tests + 14/14 `wasm64+jit` (`a64` + `a64-nosimd`) epoch tests pass, including AOT nursery-reset (`clearMarks` `chain_gen` invalidation) and `a64 tier block epoch` tests.
   * `zig build test -Doptimize=ReleaseFast -Dkwemu-epoch=false -Dfilter="epoch"`: 222/222 native + 14/14 `wasm64+jit` pass.
   * 4-CPU SMP `test/smp/smp.mjs --cpus 4`: 33/33 pass (dynamic + Liftoff).
2. **Real macOS kernel & user-space tests** (Apple Silicon MacBook Air, macOS 27.2.1):
   * `tests/guests/run.py`: 5/5 pass (`hello_static`, `trap_static`, `mem_static`, `hfs_empty_root`, `hfs_file_static`).
   * `tests/macos/run.py`: `shell-basics`, `net-basics`, `memory-pressure` pass.
   * `XNU_CPUS=4` boots with `XNU_SMP_FUZZ=1` (3.5 s) and `XNU_SMP_FUZZ=2` (3.3 s) pass cleanly.
3. **Microbenchmark & End-to-End A/B timings** (alternating rounds after discarded warm-up):
   * **Block Validation Epoch microbenchmark** (wasm64, 5,000 `kw_set_pgd` × 64 blocks): `-13.0%` / `-19.5%` / `-32.5%` on 16/32/64-insn blocks (`1.15×–1.48×`).
   * **Real macOS Cold Boot to Bash (UP, n=5)**: `main` `2.043 s` → PR #2 `1.866 s` → PR #3 `1.828 s` (`-0.215 s` / `-10.5%` vs `main`).
   * **Real macOS Memory Pressure / Swap / UPL I/O (UP, n=3)**: `main` `14.510 s` → PR #2 `14.055 s` → PR #3 `13.501 s` (`-1.009 s` / `-7.0%` vs `main`; `-0.554 s` on top of PR #2).
   * **Real macOS Boot + 4-CPU SMP Heavy Fork/Exec/Disk Workload (n=3)**: `main` `10.235 s` → PR #2 `9.576 s` → PR #3 `9.155 s` (`-1.080 s` / `-10.6%` vs `main`; `-0.421 s` on top of PR #2).
   * **Pure `-Dkwemu-epoch=false` vs `true` on same PR #3 kernel (non-AOT single-user 4-CPU SMP workload, n=4)**: `8.986 s` vs `9.092 s` (within ±0.4 s run noise without an AOT registry; the single-user CLI/memory-pressure speedup above comes primarily from `wasm_pmap.c` collapsed walks + `KW_EV_BUDGET` zero-lock continuation, while the epoch fast-path targets AOT-enabled multi-process/desktop runs as in `work/rerun/results.txt` step2).
4. **Remaining Chrome desktop A/B (when a full desktop image + AOT registry is available)**:
   * Run `work/rerun/ws-bench-jpg.mjs --cpus 4 --settle 60` comparing `-Dkwemu-epoch=false` vs default and inspect `kw_aot_counters` `n_fast` vs `n_validate`.
