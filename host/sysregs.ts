// The AArch64 system registers XNU's (reused) arm code reads and writes,
// modelled for one wasm CPU. Shared by the Node runner and the browser host.
// __builtin_arm_rsr/wsr(name) become xnu_host.rsr64/wsr64 calls with the
// register's name (port/include/wasm_compat.h).
// Interrupts: the CPU has an IRQ line (raised by host devices and the
// interrupt controller's IPIs, xnu_host.irq_set) and a FIQ line (the
// virtual timer, CNTV_*). pending() says which unmasked line is asserted;
// the kernel takes it at its next unmask point (port/osfmk-wasm/wasm_intr.c).
const ALIAS = {
  // Apple's EL1 aliases of the virtual timer (osfmk/arm64/machine_routines.c)
  S3_1_C15_C15_4: 'CNTV_TVAL_EL0', S3_1_C15_C0_5: 'CNTV_CTL_EL0',
  S3_4_C15_C11_7: 'CNTVCT_EL0', S3_4_C15_C10_6: 'CNTVCTSS_EL0',
};
const DAIF_I = 1n << 7n, DAIF_F = 1n << 6n;
const CTL_ENABLE = 1n, CTL_IMASK = 2n, CTL_ISTATUS = 4n;

// Several CPUs (host/smp): each has its own register file; irqLine(): its pending word says an interrupt is raised;
// cpu: its number; onDeadline(ticks or null): its timer, as the others see it.
export function makeSysregs({ now24MHz = undefined, now24MHzBig = null, trace = false, log = console.log, realtime = () => false, sleep = null, irqLine = null, cpu = 0, onDeadline = null }: Record<string, any> = {}) {
  const regs = new Map(Object.entries({
    // Apple implementer (0x61), an M1-class part; XNU reads it to pick CPU
    // family quirks (osfmk/arm/cpuid.c)
    MIDR_EL1: 0x611f0220n,
    MPIDR_EL1: 0x80000000n | BigInt(cpu),     // aff0 = the CPU (0: uniprocessor)
    CNTFRQ_EL0: 24000000n,
    DAIF: 0x3c0n,               // D, A, I, F masked at reset
    CurrentEL: 1n << 2n,        // EL1
    pan: 1n << 22n,             // PSTATE.PAN set (XNU panics on a context switch without it)
    SPSel: 1n,
    // What kwemu implements (kernel commpage -> hw.optional.arm.*; user code
    // picks its paths by these, so they must not claim more): ISAR0 AES+PMULL,
    // SHA1, SHA2+SHA512, CRC32, LSE, RDM, SHA3, DotProd, FHM; ISAR1 JSCVT,
    // FCMA, LRCPC2, FRINTTS, BF16, I8MM; ISAR2 HBC, CSSC; PFR0 FP and AdvSIMD
    // with FP16. Not: PAuth (NOPs), FlagM, SB, DPB, DIT, SVE/SME, MTE.
    ID_AA64ISAR0_EL1: (2n << 4n) | (1n << 8n) | (2n << 12n) | (1n << 16n) | (2n << 20n) | (1n << 28n) |
      (1n << 32n) | (1n << 44n) | (1n << 48n),
    ID_AA64ISAR1_EL1: (1n << 12n) | (1n << 16n) | (2n << 20n) | (1n << 32n) | (1n << 36n) | (1n << 44n) | (1n << 52n),
    ID_AA64ISAR2_EL1: (1n << 20n) | (1n << 52n),
    ID_AA64PFR0_EL1: 0x11n | (1n << 16n) | (1n << 20n) | (1n << 48n),   // EL0/EL1 AArch64 only, FP/AdvSIMD with FP16, DIT
    ID_AA64MMFR0_EL1: 0x5n,     // 48-bit PA
    CTR_EL0: 0x8444c004n,       // 64-byte lines (DminLine/IminLine = 4)
    DCZID_EL0: 0x4n,            // DC ZVA 64 bytes
    CLIDR_EL1: 0x0a200023n,     // L1 split I/D, L2 unified
    CCSIDR_EL1: 0xfe03an,       // 64 KiB, 8-way, 64-byte lines (whatever CSSELR says)
    CNTV_CTL_EL0: CTL_ENABLE,
  }));
  // PSTATE.DAIF: the kernel keeps it in linear memory (port/raw/wasm_sysreg.c,
  // xnu_wasm_daif); bindDaif() points these at it. Until then: the map.
  let daifGet = () => regs.get('DAIF'), daifSet = (v) => regs.set('DAIF', v);
  let cntvCtl = CTL_ENABLE;
  const seen = new Set();
  let skew = 0;                 // ticks skipped while idle (Node: virtual time)
  let skewBig = 0n;
  const counter = now24MHzBig ? () => (skewBig === 0n ? now24MHzBig() : now24MHzBig() + skewBig)
    : () => (skewBig === 0n ? BigInt(Math.floor(now24MHz())) : BigInt(Math.floor(now24MHz())) + skewBig);
  let deadline = null;          // CNTV compare value (absolute ticks)
  let irq = false;
  const irqNow = irqLine ?? (() => irq);
  const publish = () => { if (onDeadline) onDeadline((cntvCtl & CTL_ENABLE) && !(cntvCtl & CTL_IMASK) ? deadline : null); };
  const timerFiring = () => (cntvCtl & CTL_ENABLE) !== 0n && deadline !== null && counter() >= deadline;
  const sr = {
    regs,
    counter,
    read(name) {
      name = ALIAS[name] ?? name;
      switch (name) {
        case 'CNTVCT_EL0': case 'CNTPCT_EL0': case 'CNTVCTSS_EL0': case 'CNTPCTSS_EL0':
          return counter();
        case 'CNTV_TVAL_EL0':
          return deadline === null ? 0n : BigInt.asUintN(32, (deadline as bigint) - counter());
        case 'CNTV_CTL_EL0':
          return (cntvCtl & ~CTL_ISTATUS) | (timerFiring() ? CTL_ISTATUS : 0n);
        case 'ISR_EL1':   // what is asserted, masked or not (WFI with interrupts masked waits on it)
          return (irqNow() ? DAIF_I : 0n) | (!(cntvCtl & CTL_IMASK) && timerFiring() ? DAIF_F : 0n);
        case 'DAIF': return daifGet();
      }
      if (!regs.has(name)) {
        if (trace && !seen.has(name)) { seen.add(name); log(`[sysreg] read of unmodelled ${name} -> 0`); }
        return 0n;
      }
      return regs.get(name);
    },
    write(name, v) {
      name = ALIAS[name] ?? name;
      v = BigInt.asUintN(64, BigInt(v));
      switch (name) {
        // MSR DAIFSet/DAIFClr, #imm: the immediate is the DAIF nibble
        case 'DAIFSet': daifSet(daifGet() | ((v & 0xfn) << 6n)); return;
        case 'DAIFClr': daifSet(daifGet() & ~((v & 0xfn) << 6n)); return;
        case 'DAIF': daifSet(v); return;
        case 'CNTV_TVAL_EL0': deadline = counter() + BigInt.asIntN(32, v & 0xffffffffn); publish(); return;
        case 'CNTV_CVAL_EL0': deadline = v; publish(); return;
        case 'CNTV_CTL_EL0': cntvCtl = v; regs.set(name, v); publish(); return;
      }
      if (trace && !regs.has(name) && !seen.has(name)) { seen.add(name); log(`[sysreg] write of unmodelled ${name} = 0x${v.toString(16)}`); }
      regs.set(name, v);
    },
    setIrq(level) { irq = !!level; },
    // snapshots (host/kernel.ts): the registers, the timer, the IRQ line and
    // the counter, which continues from the saved value after a restore
    save() {
      return { regs: [...regs].map(([k, v]) => [k, v.toString()]), counter: counter().toString(),
        deadline: deadline === null ? null : deadline.toString(), irq };
    },
    // skewOf: several CPUs resume with one clock offset (CPU 0's), not one computed at each Worker's own moment
    load(s, skewOf = null) {
      regs.clear();
      for (const [k, v] of s.regs) regs.set(k, BigInt(v));
      cntvCtl = regs.get('CNTV_CTL_EL0') ?? CTL_ENABLE;
      skew = skewOf ?? Number(BigInt(s.counter) - (now24MHzBig ? now24MHzBig() : BigInt(Math.floor(now24MHz()))));
      skewBig = BigInt(skew);
      deadline = s.deadline === null ? null : BigInt(s.deadline);
      irq = !!s.irq;
      publish();
    },
    skewTicks() { return skew; },
    bindDaif(get, set) { daifGet = get; daifSet = set; },
    skipped() { return skew; },   // ticks the clock jumped while idle (virtual time)
    debug() { return `daif 0x${daifGet().toString(16)} ctl 0x${cntvCtl.toString(16)} deadline ${deadline === null ? 'none' : (deadline - counter()).toString() + ' ticks away'} irq ${irq}`; },
    // 0: nothing unmasked is asserted, 1: IRQ, 2: FIQ (timer)
    pending() {
      const daif = daifGet();
      if (!(daif & DAIF_F) && !(cntvCtl & CTL_IMASK) && timerFiring()) return 2;
      if (!(daif & DAIF_I) && irqNow()) return 1;
      return 0;
    },
    // EL0 runs with IRQ/FIQ unmasked (even though xnu_wasm_daif holds EL1's mask while in user mode):
    // returns current counter when no interrupt/timer is pending, or -1n when the kernel must handle one.
    userBudgetCheck() {
      const now = counter();
      if (!(cntvCtl & CTL_IMASK) && (cntvCtl & CTL_ENABLE) !== 0n && deadline !== null && now >= deadline) return -1n;
      if (irqNow()) return -1n;
      return now;
    },
    // several CPUs: ticks until this CPU's timer (0: it fires), null: none armed
    untilTimer() {
      if (deadline === null || !(cntvCtl & CTL_ENABLE) || (cntvCtl & CTL_IMASK)) return null;
      const d = deadline - counter();
      return d > 0n ? d : 0n;
    },
    // WFI with nothing to do: jump the clock to the timer (Node: virtual time).
    // Returns false when no wake-up source is armed at all.
    // realtime(): the host wants real time now (network traffic): no skip
    idle() {
      if (irq || timerFiring()) return true;
      if (deadline === null || !(cntvCtl & CTL_ENABLE) || (cntvCtl & CTL_IMASK)) return false;
      if (realtime()) {
        // real time: wait for the timer (or a wake-up, e.g. a key) instead of spinning
        if (sleep) sleep(Math.min(20, Number(deadline - counter()) / 24000));
        return true;
      }
      skew += Number(deadline - counter());
      skewBig = BigInt(skew);
      return true;
    },
  };
  return sr;
}
