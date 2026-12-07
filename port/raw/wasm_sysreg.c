/*
 * The kernel's system-register and WFE/WFI hooks. XNU's MRS/MSR become calls
 * to __xnu_wasm_rsr64/__xnu_wasm_wsr64 (port/include/wasm_compat.h); this
 * file defines them, so they are wasm functions rather than host imports:
 * after a write (DAIFClr, a timer reload, ...) or a WFI the host may report an
 * unmasked interrupt pending, and the kernel takes it right here, on its own
 * stack (port/osfmk-wasm/wasm_intr.c). A host import cannot do that itself: a
 * context switch on the way back from the interrupt (preemption) must not
 * have a JS frame below it.
 *
 * PSTATE.DAIF and PSTATE.PAN live here, in linear memory, not in the host:
 * they were ~2/3 of all host calls (multi-user: ~1.2 million a second, DAIF
 * reads alone 6 million in 13 s). The host reads xnu_wasm_daif from memory
 * when it needs it (host/sysregs.mjs, bindDaif): its interrupt decisions see
 * the kernel's mask as it is. Masking (DAIFSet) never makes an interrupt
 * pending, so it is local; anything that may unmask asks the host.
 *
 * Built without XNU's headers or wasm_compat.h (tools/xnu-node/boot-iter.sh).
 */
#define HOST(name) __attribute__((import_module("xnu_host"), import_name(name)))

HOST("rsr64") extern unsigned long long host_rsr64(const char *reg);
HOST("wsr64") extern int host_wsr64(const char *reg, unsigned long long value);
HOST("abstime") extern unsigned long long host_abstime(void);
HOST("wfe") extern int host_wfe(void);
HOST("intr_pending") extern int host_intr_pending(void);

extern void xnu_wasm_interrupt_check(void);

/*
 * A clock value read once and good for everything that reads the counter until it is 0 again: the kernel's return to user mode takes one
 * reading for recount_enter_user() and for kwemu's counter (port/osfmk-wasm/wasm_user.c), interrupts masked. A host call is about 100 ns.
 * (Several CPUs: set and cleared with the kernel lock held throughout, so only the CPU that set it can read it.)
 */
unsigned long long xnu_wasm_counter_latch;

/* PSTATE.DAIF (D, A, I, F masked at reset), read by the host from memory */
unsigned long long xnu_wasm_daif = 0x3c0;
/* PSTATE.PAN (set: XNU panics on a context switch without it) */
#if XNU_WASM_SMP
unsigned long long xnu_wasm_pan = 1ULL << 22;   /* the kernel lock saves and restores it per CPU (wasm_smp.c) */
#define wasm_pan xnu_wasm_pan
#else
static unsigned long long wasm_pan = 1ULL << 22;
#endif

enum { R_OTHER, R_DAIF, R_DAIFSET, R_DAIFCLR, R_PAN, R_COUNTER };

static int
reg_kind(const char *r)
{
	if (r[0] == 'D' && r[1] == 'A' && r[2] == 'I' && r[3] == 'F') {
		if (r[4] == '\0') {
			return R_DAIF;
		}
		if (r[4] == 'S' && r[5] == 'e' && r[6] == 't' && r[7] == '\0') {
			return R_DAIFSET;
		}
		if (r[4] == 'C' && r[5] == 'l' && r[6] == 'r' && r[7] == '\0') {
			return R_DAIFCLR;
		}
		return R_OTHER;
	}
	if (r[0] == 'p' && r[1] == 'a' && r[2] == 'n' && r[3] == '\0') {
		return R_PAN;
	}
	/* CNTVCT_EL0, CNTVCTSS_EL0 and their S3_4_C15_C1x aliases */
	if (r[0] == 'C' && r[1] == 'N' && r[2] == 'T' && r[3] == 'V' && r[4] == 'C' && r[5] == 'T') {
		return R_COUNTER;
	}
	if (r[0] == 'S' && r[1] == '3' && r[2] == '_' && r[3] == '4' && r[4] == '_' && r[5] == 'C' && r[6] == '1' && r[7] == '5') {
		return R_COUNTER;
	}
	return R_OTHER;
}

unsigned long long
__xnu_wasm_rsr64(const char *reg)
{
	switch (reg_kind(reg)) {
	case R_DAIF:
		return xnu_wasm_daif;
	case R_PAN:
		return wasm_pan;
	case R_COUNTER:
		if (xnu_wasm_counter_latch) {
			return xnu_wasm_counter_latch;
		}
		return host_abstime();
	default:
		return host_rsr64(reg);
	}
}

/* a write that may have unmasked something: take what is pending now */
static void
unmasked(void)
{
	if (host_intr_pending()) {
		xnu_wasm_interrupt_check();
	}
}

void
__xnu_wasm_wsr64(const char *reg, unsigned long long value)
{
	switch (reg_kind(reg)) {
	case R_DAIFSET:   /* MSR DAIFSet, #imm: the immediate is the DAIF nibble */
		xnu_wasm_daif |= (value & 0xf) << 6;
		return;
	case R_DAIFCLR:
		xnu_wasm_daif &= ~((value & 0xf) << 6);
		if ((value & 0x3) && (xnu_wasm_daif & 0xc0) != 0xc0) {
			unmasked();
		}
		return;
	case R_DAIF:
		xnu_wasm_daif = value & 0x3c0;
		if ((xnu_wasm_daif & 0xc0) != 0xc0) {
			unmasked();
		}
		return;
	case R_PAN:
		wasm_pan = value;   /* as the host kept it: MSR PAN, #imm writes 1, the register form bit 22 */
		return;
	default:
		if (host_wsr64(reg, value)) {
			xnu_wasm_interrupt_check();
		}
	}
}

#if XNU_WASM_SMP
extern void xnu_smp_spin_yield(void);
extern int xnu_smp_idle_once(void);     /* wasm_smp.c */

/* a wait for another CPU (XNU's spin loops): never an idle, so the clock does not jump; the kernel lock is handed on */
void
__xnu_wasm_wfe(void)
{
	xnu_smp_spin_yield();
	unmasked();
}

void
__xnu_wasm_wfi(void)
{
	(void)xnu_smp_idle_once();
	unmasked();
}
#else
void
__xnu_wasm_wfe(void)
{
	if (host_wfe()) {
		xnu_wasm_interrupt_check();
	}
}
#endif

/* wasm_intr.c: DAIF without taking what the write unmasks */
void
xnu_wasm_daif_write_raw(unsigned long long daif)
{
	xnu_wasm_daif = daif & 0x3c0;
}

/* any register, without taking what the write unmasks */
void
xnu_wasm_wsr64_raw(const char *reg, unsigned long long value)
{
	switch (reg_kind(reg)) {
	case R_DAIFSET:
		xnu_wasm_daif |= (value & 0xf) << 6;
		return;
	case R_DAIFCLR:
		xnu_wasm_daif &= ~((value & 0xf) << 6);
		return;
	case R_DAIF:
		xnu_wasm_daif = value & 0x3c0;
		return;
	case R_PAN:
		wasm_pan = value;   /* as the host kept it: MSR PAN, #imm writes 1, the register form bit 22 */
		return;
	default:
		(void)host_wsr64(reg, value);
	}
}
