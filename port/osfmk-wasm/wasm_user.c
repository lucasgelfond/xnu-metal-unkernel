/*
 * User mode. Threads run their AArch64 user code on kwemu, the emulator from
 * pithings/unkernel, built as its own wasm module (GPL) over the kernel's
 * linear memory: it walks the user pmap's page tables itself
 * (wasm_pmap.c, Sv48 layout) and returns to the kernel on every event.
 * This file is arm64's exception vectors and exception_return for EL0:
 *
 *   arm64_thread_exception_return() / thread_bootstrap_return(): abandon the
 *   kernel stack (the fiber restarts on a fresh one, wasm_cswitch.c) and run
 *   xnu_wasm_user_loop():
 *
 *     loop: user ASTs (ast_taken_user, as locore's check_user_asts) ->
 *           thread state -> struct kw_regs -> kw_run() -> back ->
 *           the event as an ESR for sleh_synchronous() (SVC, aborts, BRK,
 *           undefined instructions, alignment) or an interrupt
 *
 * The kernel reaches kwemu through host imports ("kwemu" module, which the
 * host binds to the kwemu instance's exports); kwemu never calls back.
 */
#include <kern/ast.h>
#include <kern/thread.h>
#include <kern/misc_protos.h>
#include <kern/sched_prim.h>
#include <kern/policy_internal.h>
#include <vm/pmap.h>
#include <vm/vm_map_xnu.h>
#include <arm/cpu_data_internal.h>
#include <arm/thread.h>
#include <arm64/proc_reg.h>
#include <mach/arm/thread_status.h>
#include <machine/machine_routines.h>
#include <pexpert/pexpert.h>

extern int proc_selfpid(void);
extern void proc_selfname(char *buf, int size);
extern int xnu_wasm_port_receiver(mach_port_name_t name, char *buf, int size, mach_port_name_t *rname);

extern void xnu_wasm_log(const char *fmt, ...) __printflike(1, 2);
extern bool xnu_wasm_prof;
extern uint64_t xnu_wasm_prof_budget(uint64_t budget);
extern void xnu_wasm_prof_run(thread_t th, uint32_t is_budget, uint32_t is_syscall, uint32_t is_fault, uint64_t pc, const uint64_t *x,
    uint64_t instructions, uint64_t ticks);
extern void xnu_wasm_fiber_user_restart(void) __dead2;
extern void xnu_wasm_daif_write_raw(unsigned long long daif);
extern void sleh_synchronous(arm_context_t *context, uint64_t esr, vm_offset_t far, bool did_initiate_panic_lockdown);
extern void sleh_irq(arm_saved_state_t *state);
extern void sleh_fiq(arm_saved_state_t *state);
extern void *xnu_wasm_user_ptr(pmap_t pmap, vm_map_offset_t va, bool write);
#if XNU_WASM_SMP
#include <vm/vm_kern_xnu.h>
extern bool xnu_wasm_user_exec_ok(pmap_t pmap, vm_map_offset_t va);
#endif
__attribute__((import_module("xnu_host"), import_name("intr_pending")))
extern int xnu_host_intr_pending(void);
__attribute__((import_module("xnu_host"), import_name("user_budget_check")))
extern uint64_t xnu_host_user_budget_check(void);

/* ---- kwemu's C ABI (unkernel include/kw_emu.h, ABI 4) ---- */

struct kw_regs {
	uint64_t x[31];
	uint64_t sp, pc;
	uint32_t nzcv, fpcr, fpsr, _pad;
	uint64_t tpidr_el0;
	uint64_t v[32][2] __attribute__((aligned(16)));
} __attribute__((aligned(16)));

struct kw_event {
	uint32_t kind, access;
	uint64_t addr, insn;
};

struct kw_cpu {
	uint64_t phys_base, pgd;
	const volatile uint32_t *irq_pending;
	uint64_t budget, icount;
	struct kw_event ev;
	uint32_t jit_busy, flush_all;
};

enum { KW_EV_BUDGET, KW_EV_SYSCALL, KW_EV_FAULT, KW_EV_ILLEGAL, KW_EV_BREAKPOINT, KW_EV_MISALIGNED, KW_EV_INTERRUPT };
enum { KW_ACCESS_READ, KW_ACCESS_WRITE, KW_ACCESS_EXEC };
/* MiB of struct kw_cpu, as kwemu was built (patches/kwemu/0018: zig build
 * -Dkwemu-mib=N; its default is 9). kw_setup panics on another size. */
#ifndef KW_CPU_MIB
#define KW_CPU_MIB 9
#endif
#define KW_CPU_SIZE (KW_CPU_MIB * 1024 * 1024)
#define KW_ABI_VERSION (KW_CPU_MIB == 9 ? 4 : KW_CPU_MIB * 256 + 4)

#define KW(name) __attribute__((import_module("kwemu"), import_name(#name)))
KW(kw_cpu_init) extern void kw_cpu_init(struct kw_cpu *cpu);
KW(kw_run) extern uint32_t kw_run(struct kw_cpu *cpu, struct kw_regs *regs);
KW(kw_set_pgd) extern void kw_set_pgd(struct kw_cpu *cpu, uint64_t pgd);
KW(kw_set_pgd_gen) extern void kw_set_pgd_gen(struct kw_cpu *cpu, uint64_t pgd, uint64_t gen);
KW(kw_bank_gen) extern uint64_t kw_bank_gen(const struct kw_cpu *cpu, uint64_t pgd);
KW(kw_set_shared_region) extern void kw_set_shared_region(struct kw_cpu *cpu, uint64_t start, uint64_t end, uint64_t root);
KW(kw_flush_tlb_all) extern void kw_flush_tlb_all(struct kw_cpu *cpu);
KW(kw_flush_tlb_range) extern void kw_flush_tlb_range(struct kw_cpu *cpu, uint64_t start, uint64_t end);
KW(kw_flush_tlb_range_gen) extern void kw_flush_tlb_range_gen(struct kw_cpu *cpu, uint64_t start, uint64_t end, uint64_t new_gen);
KW(kw_code_changed) extern void kw_code_changed(void);   /* patches/kwemu/0026: the validation epoch (docs/validation-epoch.md) */
KW(kw_shared_code_changed) extern void kw_shared_code_changed(void);
#ifdef XNU_WASM_KW_PGD_FLUSH
/* kwemu patches/kwemu/0025: a page-table change in any address space (the decoded blocks of a page that is mapped again at the same address stay valid over a switch) */
KW(kw_flush_tlb_range_pgd) extern void kw_flush_tlb_range_pgd(struct kw_cpu *cpu, uint64_t pgd, uint64_t start, uint64_t end);
#endif
KW(kw_clear_reservation) extern void kw_clear_reservation(struct kw_cpu *cpu);
KW(kw_abi_version) extern uint32_t kw_abi_version(void);
KW(kw_set_pac_keys) extern void kw_set_pac_keys(struct kw_cpu *cpu, const uint64_t keys[10]);
KW(kw_set_tpidrro) extern void kw_set_tpidrro(struct kw_cpu *cpu, uint64_t v);
KW(kw_set_counter) extern void kw_set_counter(struct kw_cpu *cpu, uint64_t v);   /* patches/kwemu/0004 */
extern uint64_t ml_get_hwclock(void);
KW(kw_isa_supported) extern uint64_t kw_isa_supported(void);
KW(kw_set_isa) extern uint64_t kw_set_isa(struct kw_cpu *cpu, uint64_t isa);
#define KW_ISA_PAUTH     (1ULL << 8)
#define KW_ISA_PAUTH_NOP (1ULL << 9)

/*
 * Pointer authentication is off for user space, as on arm64 with the user
 * JOP keys disabled: the kernel writes user pointers unsigned (shared cache
 * slide, dyld pager fixups, thread state) and kwemu's PAC* leave pointers
 * unsigned while AUT* strip and succeed (KW_ISA_PAUTH_NOP). arm64e code
 * runs unchanged; it just is not protected, which an emulator does not need.
 */
boolean_t
arm_user_jop_disabled(void)
{
	return TRUE;
}

/*
 * kwemu's own static data and stack live here: its module is linked with
 * --global-base at this address (tools/xnu-node/boot-iter.sh reads it from
 * the kernel's exports) and imports this module's memory.
 */
__attribute__((used, visibility("default"), aligned(65536)))
uint8_t xnu_wasm_emu_area[1 << 20];

static uint8_t wasm_kw_cpu_store[KW_CPU_SIZE] __attribute__((aligned(64)));
#if XNU_WASM_SMP
/* each CPU's own; only its instance touches them, also without the kernel lock (around kw_run) */
#include "../smp/xnu_smp.h"
static struct wasm_kw {
	struct kw_cpu *cpu;
	uint64_t pgd;
	uint64_t pgd_gen;
	bool ready;
	bool code_dirty;        /* the kernel wrote into an executable user page on this CPU since it last entered user mode */
	struct kw_regs regs;
} wasm_kw[XNU_SMP_MAX_CPUS];
#define wasm_kw_cpu     (wasm_kw[xnu_smp_self()].cpu)
#define wasm_kw_regs    (wasm_kw[xnu_smp_self()].regs)
#define wasm_kw_ready   (wasm_kw[xnu_smp_self()].ready)
#define wasm_kw_pgd     (wasm_kw[xnu_smp_self()].pgd)
#define wasm_kw_pgd_gen (wasm_kw[xnu_smp_self()].pgd_gen)
#define wasm_kw_dirty   (wasm_kw[xnu_smp_self()].code_dirty)
#else
static struct kw_cpu *const wasm_kw_cpu = (struct kw_cpu *)(void *)wasm_kw_cpu_store;
static struct kw_regs wasm_kw_regs;
static bool wasm_kw_ready;
static uint64_t wasm_kw_pgd;
static uint64_t wasm_kw_pgd_gen;
static bool wasm_kw_dirty;
#endif

/* wasm_pmap.c's hooks of the validation epoch. kw_code_changed() is one atomic add on kwemu's global epoch. */
void xnu_wasm_code_changed(void);
void xnu_wasm_shared_code_changed(void);
void xnu_wasm_user_code_written(void);
void
xnu_wasm_code_changed(void)
{
	kw_code_changed();
}
void
xnu_wasm_shared_code_changed(void)
{
	kw_shared_code_changed();
}

/* the kernel stores into a page that is mapped executable (xnu_wasm_user_ptr): once now, for the CPUs that run meanwhile,
 * and once more where this CPU enters user mode, when the stores are done */
void
xnu_wasm_user_code_written(void)
{
	wasm_kw_dirty = true;
	kw_code_changed();
}

/* boot-arg wasm_user_trace=1: log every user-mode event (2: every return to user, 3: events with lr/fp/sp) */
static int wasm_user_trace;
/* boot-arg wasm_user_trace_pid=N: only that process (default: all) */
static int wasm_user_trace_pid = -1;
/* boot-arg wasm_user_trace_name=NAME[,NAME...]: only processes of those names (pids vary between boots) */
static char wasm_user_trace_name[128];
static thread_t wasm_trace_syscall_thread;   /* traced syscall in flight (one CPU) */
static long long wasm_trace_syscall_nr;
static user_addr_t wasm_trace_rcv_addr;   /* wasm_user_trace=4: a traced mach_msg2's receive buffer */

/* wasm_user_trace=4: the printable strings of a user buffer (XPC dictionaries keep keys and string values in plain text) */
static void
wasm_trace_strings(const char *what, user_addr_t addr, uint32_t size)
{
	static char body[2048];
	size = size > sizeof(body) ? sizeof(body) : size;
	if (size == 0 || copyin(addr, body, size) != 0) {
		return;
	}
	kprintf("[user]   %s %u bytes; strings:", what, size);
	for (uint32_t i = 0; i < size;) {
		uint32_t j = i;
		while (j < size && body[j] >= 0x20 && body[j] < 0x7f) {
			j++;
		}
		if (j - i >= 4) {
			kprintf(" \"%.*s\"", (int)(j - i), &body[i]);
		}
		i = j + 1;
	}
	kprintf("\n");
}

static bool
wasm_user_traced(void)
{
	if (wasm_user_trace_pid >= 0 && wasm_user_trace_pid != proc_selfpid()) {
		return false;
	}
	if (wasm_user_trace_name[0] != '\0') {
		/* a comma-separated list of names */
		char name[32];
		proc_selfname(name, sizeof(name));
		size_t n = strlen(name);
		for (const char *w = wasm_user_trace_name; *w != '\0';) {
			const char *e = strchr(w, ',');
			size_t len = e ? (size_t)(e - w) : strlen(w);
			if (len == n && strncmp(w, name, n) == 0) {
				return true;
			}
			w += len + (e != NULL);
		}
		return false;
	}
	return true;
}

#if XNU_WASM_SMP
/* wasm_smp.c, before CPU `cpu` starts (it may not block where it needs this) */
extern void xnu_wasm_user_prepare_cpu(uint32_t cpu);
void
xnu_wasm_user_prepare_cpu(uint32_t cpu)
{
	vm_offset_t at = 0;
	kmem_alloc(kernel_map, &at, KW_CPU_SIZE, KMA_NOFAIL | KMA_PERMANENT | KMA_ZERO | KMA_KOBJECT, VM_KERN_MEMORY_OSFMK);
	wasm_kw[cpu].cpu = (struct kw_cpu *)at;
}
#endif

/* instructions between timer checks while user code runs */
#define USER_BUDGET 200000

static void
kw_setup(void)
{
	if (wasm_kw_ready) {
		return;
	}
	if (kw_abi_version() != KW_ABI_VERSION) {
		uint32_t theirs = kw_abi_version();
		xnu_wasm_log("xnu-wasm: this kernel and this kwemu do not belong together: the kernel was built with KW_CPU_MIB=%u (ABI %u), "
		    "kwemu is ABI %u (%u MiB). Build kwemu with zig build -Dkwemu-mib=%u, or the kernel with "
		    "XNU_EXTRA_CFLAGS=-DKW_CPU_MIB=%u.\n", KW_CPU_MIB, KW_ABI_VERSION, theirs, theirs == 4 ? 9 : theirs >> 8, KW_CPU_MIB, theirs == 4 ? 9 : theirs >> 8);
		panic("xnu-wasm: kwemu ABI %u, the port speaks %u", theirs, KW_ABI_VERSION);
	}
#if XNU_WASM_SMP
	if (xnu_smp_self() == 0) {      /* the others': xnu_wasm_user_prepare_cpu() */
		wasm_kw_cpu = (struct kw_cpu *)(void *)wasm_kw_cpu_store;
	}
#endif
	kw_cpu_init(wasm_kw_cpu);
	wasm_kw_cpu->phys_base = 0;     /* physical address == linear address */
#if XNU_WASM_SMP
	wasm_kw_cpu->irq_pending = &xnu_smp_area.cpu[xnu_smp_self()].irq;
	xnu_smp_area.cpu[xnu_smp_self()].jit_busy = (smp_u64 *)(void *)&wasm_kw_cpu->jit_busy;
#else
	wasm_kw_cpu->irq_pending = NULL;
#endif
	static const uint64_t zero_keys[10];    /* one key set for everyone, for now */
	kw_set_pac_keys(wasm_kw_cpu, zero_keys);
	if (!(kw_isa_supported() & KW_ISA_PAUTH_NOP)) {
		panic("xnu-wasm: kwemu without KW_ISA_PAUTH_NOP (patches/kwemu/0003)");
	}
	kw_set_isa(wasm_kw_cpu, kw_isa_supported() | KW_ISA_PAUTH | KW_ISA_PAUTH_NOP);
	wasm_kw_ready = true;
	PE_parse_boot_argn("wasm_user_trace", &wasm_user_trace, sizeof(wasm_user_trace));
	PE_parse_boot_argn("wasm_user_trace_pid", &wasm_user_trace_pid, sizeof(wasm_user_trace_pid));
	PE_parse_boot_argn("wasm_user_trace_name", wasm_user_trace_name, sizeof(wasm_user_trace_name));
	xnu_wasm_log("xnu-wasm: user mode on kwemu (ABI %u, cpu state %u MiB)\n", KW_ABI_VERSION, KW_CPU_SIZE >> 20);
}

/* wasm_pmap.c: TLB maintenance and address-space switches */
#if XNU_WASM_SMP
/* a shootdown's answer (wasm_smp.c), on the CPU itself, perhaps without the kernel lock */
extern void xnu_wasm_kw_flush_range_self(uint64_t start, uint64_t end);
extern void xnu_wasm_kw_flush_all_self(void);
void
xnu_wasm_kw_flush_range_self(uint64_t start, uint64_t end)
{
	if (wasm_kw_ready) {
		if (start & (1ULL << 63)) {
			kw_flush_tlb_range(wasm_kw_cpu, start & ~(1ULL << 63), end);
		} else {
			/* Private-pmap shootdown (root != 0): flush only active bank, keep other banks and shared_gen intact. */
			kw_flush_tlb_range_gen(wasm_kw_cpu, start, end, ~0ULL);
		}
	}
}

void
xnu_wasm_kw_flush_all_self(void)
{
	if (wasm_kw_ready) {
		kw_flush_tlb_all(wasm_kw_cpu);
	}
}
#endif

void
xnu_wasm_user_tlb_flush_gen(uint64_t root, uint64_t start, uint64_t end, uint64_t new_gen)
{
#if XNU_WASM_SMP
	xnu_smp_shootdown(root, start, end);    /* root 0: every CPU */
#endif
	if (wasm_kw_ready && root == wasm_kw_pgd) {
		kw_flush_tlb_range_gen(wasm_kw_cpu, start, end, new_gen);
		wasm_kw_pgd_gen = new_gen;
	}
}

void
xnu_wasm_user_tlb_flush(uint64_t root, uint64_t start, uint64_t end)
{
	xnu_wasm_user_tlb_flush_gen(root, start, end, 0);
}

bool
xnu_wasm_user_root_loaded(uint64_t root)
{
	return wasm_kw_ready && root == wasm_kw_pgd;
}

/* a nested (shared region) pmap changed: its tables are in every task's */
void
xnu_wasm_user_tlb_flush_current(uint64_t start, uint64_t end)
{
#if XNU_WASM_SMP
	xnu_smp_shootdown(0, start, end);
#endif
	if (wasm_kw_ready) {
		kw_flush_tlb_range(wasm_kw_cpu, start, end);
	}
}

#define WASM_PMAP_FL_LOG 8
struct wasm_pmap_fl {
	uint64_t s[WASM_PMAP_FL_LOG];
	uint64_t e[WASM_PMAP_FL_LOG];
};

void
xnu_wasm_user_set_root_gen(uint64_t root, uint64_t gen, const struct wasm_pmap_fl *fl,
    uint64_t sh_start, uint64_t sh_end, uint64_t sh_root)
{
	if (!wasm_kw_ready) {
		return;
	}
	kw_set_shared_region(wasm_kw_cpu, sh_start, sh_end, sh_root);
	if (root != wasm_kw_pgd || gen != wasm_kw_pgd_gen) {
#if XNU_WASM_SMP
		xnu_smp_set_root(root);
#endif
		uint64_t cached = (gen != 0 && fl != NULL) ? kw_bank_gen(wasm_kw_cpu, root) : 0;
		if (cached != 0 && (cached >> 32) == (gen >> 32) && gen > cached && (gen - cached) <= WASM_PMAP_FL_LOG) {
			/* Warm bank hit with 1..8 small missed range flushes: switch without clearing and replay them! */
			kw_set_pgd_gen(wasm_kw_cpu, root, cached);
			for (uint64_t g = cached + 1; g <= gen; g++) {
				unsigned slot = (unsigned)(g & (WASM_PMAP_FL_LOG - 1));
				kw_flush_tlb_range_gen(wasm_kw_cpu, fl->s[slot], fl->e[slot], g);
			}
		} else {
			kw_set_pgd_gen(wasm_kw_cpu, root, gen);
		}
		wasm_kw_pgd = root;
		wasm_kw_pgd_gen = gen;
	}
}

void
xnu_wasm_user_set_root(uint64_t root)
{
	xnu_wasm_user_set_root_gen(root, 0, NULL, 0, 0, 0);
}

/*
 * The host's snapshot restore (tools/xnu-node/snapshot.mjs): kwemu's cpu, for
 * kw_host_reset() (the JIT slots the saving host compiled are gone). NULL
 * before user mode first ran.
 */
struct kw_cpu *
xnu_wasm_kw_cpu_for_host(void)
{
	return wasm_kw_ready ? wasm_kw_cpu : NULL;
}

/* kern_exit.c's crash line: the user pc and lr of the current thread, the shared cache's slide */
void
xnu_wasm_user_pcs(uint64_t *pc, uint64_t *lr, uint64_t *slide)
{
	thread_t th = current_thread();
	*slide = (uint64_t)get_threadtask(th)->task_shared_region_slide;
	if (th->machine.upcb != NULL) {
		*pc = saved_state64(th->machine.upcb)->pc;
		*lr = saved_state64(th->machine.upcb)->lr;
	}
}

/* kern_exit.c's crash line: return addresses up the user frame chain (fp, lr pairs) */
void
xnu_wasm_user_backtrace_print(void)
{
	thread_t th = current_thread();
	if (th->machine.upcb == NULL) {
		return;
	}
	uint64_t fp = saved_state64(th->machine.upcb)->fp;
	printf("xnu-wasm: crash: bt");
	for (int i = 0; i < 16 && fp != 0 && (fp & 7) == 0; i++) {
		uint64_t frame[2];
		if (copyin((user_addr_t)fp, frame, sizeof(frame)) != 0 || frame[1] == 0) {
			break;
		}
		printf(" 0x%llx", frame[1] & 0x0000ffffffffffffULL);
		if (frame[0] <= fp) {
			break;
		}
		fp = frame[0];
	}
	printf("\n");
}

/* ---- thread state <-> kw_regs ---- */

static void
state_to_kw(thread_t th, struct kw_regs *r)
{
	arm_saved_state64_t *ss = saved_state64(th->machine.upcb);
	arm_neon_saved_state64_t *ns = &th->machine.uNeon->ns_64;

	for (int i = 0; i < 29; i++) {
		r->x[i] = ss->x[i];
	}
	r->x[29] = ss->fp;
	r->x[30] = ss->lr;
	r->sp = ss->sp;
	r->pc = ss->pc;
	r->nzcv = ss->cpsr & 0xf0000000u;
	r->fpcr = ns->fpcr;
	r->fpsr = ns->fpsr;
	r->tpidr_el0 = getCpuDatap()->cpu_tpidr_el0;
	memcpy(r->v, ns->v.q, sizeof(r->v));
}

static void
kw_to_state(const struct kw_regs *r, thread_t th)
{
	arm_saved_state64_t *ss = saved_state64(th->machine.upcb);
	arm_neon_saved_state64_t *ns = &th->machine.uNeon->ns_64;

	for (int i = 0; i < 29; i++) {
		ss->x[i] = r->x[i];
	}
	ss->fp = r->x[29];
	ss->lr = r->x[30];
	ss->sp = r->sp;
	ss->pc = r->pc;
	ss->cpsr = (ss->cpsr & ~0xf0000000u) | (r->nzcv & 0xf0000000u);
	ns->fpcr = r->fpcr;
	ns->fpsr = r->fpsr;
	memcpy(ns->v.q, r->v, sizeof(r->v));
}

/* ---- events -> exceptions ---- */

static uint64_t
abort_esr(uint32_t ec, thread_t th, uint64_t va, bool write)
{
	/* translation fault if nothing is mapped there, else a permission fault */
	uint64_t fsc = xnu_wasm_user_ptr(th->map->pmap, va, false) ? FSC_PERMISSION_FAULT_L3 : FSC_TRANSLATION_FAULT_L3;
	return ((uint64_t)ec << ESR_EC_SHIFT) | ESR_IL | (write ? ISS_DA_WNR : 0) | fsc;
}

/* An interrupt while user code ran (the budget ran out or a line was raised). */
static void
user_interrupts(thread_t th)
{
	int kind;
	cpu_data_t *cdp = getCpuDatap();

	/* EL0 runs with IRQ and FIQ unmasked: what would have been taken meanwhile? */
	xnu_wasm_daif_write_raw(0);
	kind = xnu_host_intr_pending();
	xnu_wasm_daif_write_raw(DAIF_STANDARD_DISABLE | DAIF_DEBUGF);
	if (kind == 0) {
		return;
	}
	cdp->cpu_int_state = th->machine.upcb;
	if (kind == 2) {
		sleh_fiq(th->machine.upcb);
	} else {
		sleh_irq(th->machine.upcb);
	}
	cdp->cpu_int_state = NULL;
}

/*
 * The crossings, as arm64 locore.s makes them: return_to_user resets the thread's I/O tier override, masks interrupts and takes the user
 * ASTs, but not while the user's pc is in the commpage's preemption-free zone and the kernel was entered by an interrupt (it sets x15 so
 * that the code leaves the zone and comes back), then recount_enter_user(); entering, fleh_dispatch64 calls recount_leave_user().
 * Not here: the debug registers (arm_debug_set; kwemu has none), x18 (user register, kept), kernel integrity, MTE.
 */
extern uint32_t commpage_is_in_pfz64(addr64_t addr);
extern unsigned long long xnu_wasm_counter_latch;       /* port/raw/wasm_sysreg.c */
extern void recount_enter_user(void);
extern void recount_leave_user(void);

__dead2 void
xnu_wasm_user_loop(void)
{
#if !XNU_WASM_SMP
	kw_setup();
#endif
	bool pfz = false;       /* the kernel was entered by an interrupt: check the preemption-free zone before taking ASTs (locore's x28) */
	for (;;) {
#if XNU_WASM_SMP
		extern void xnu_wasm_snap_park(void);
		if (__improbable(xnu_smp_area.snap_req != 0)) {
			xnu_wasm_snap_park();   /* a snapshot: this CPU stops here (the thread's state is all in memory) */
		}
#endif
		thread_t th = current_thread();

		th->iotier_override = THROTTLE_LEVEL_NONE;
		/* exception_return to EL0: interrupts masked, then the user ASTs */
		(void)ml_set_interrupts_enabled(FALSE);
		if (wasm_user_trace == 2) {
			kprintf("[user] return to user: thread %p task %p pid %d pc 0x%llx asts 0x%x thread ast 0x%x\n", th, get_threadtask(th),
			    proc_selfpid(), saved_state64(th->machine.upcb)->pc, getCpuDatap()->cpu_pending_ast, th->ast);
		}
		while (getCpuDatap()->cpu_pending_ast & AST_ALL) {
			if (pfz) {
				pfz = false;
				arm_saved_state64_t *ss = saved_state64(th->machine.upcb);
				if (commpage_is_in_pfz64(ss->pc)) {
					ss->x[15] = 1;  /* user space comes back for the ASTs */
					break;
				}
			}
			ast_taken_user();
			(void)ml_set_interrupts_enabled(FALSE);
		}
		pfz = false;
		th = current_thread();
		if (wasm_trace_syscall_thread == th) {
			/* the traced syscall's result (BSD: carry set = error, x0 = errno; Mach
			 * traps, x16 < 0: x0 is a kern_return_t); syscalls leave through
			 * thread_exception_return, not back here */
			arm_saved_state64_t *ss = saved_state64(th->machine.upcb);
			kprintf("[user]   -> %s 0x%llx\n", wasm_trace_syscall_nr >= 0 && (ss->cpsr & PSR64_C) ? "error" : "x0", ss->x[0]);
			if (wasm_trace_syscall_nr == -47 && wasm_trace_rcv_addr != 0 && ss->x[0] == 0) {
				mach_msg_header_t h;
				if (copyin(wasm_trace_rcv_addr, &h, sizeof(h)) == 0) {
					kprintf("[user]   received at 0x%llx: bits 0x%x size %u remote 0x%x local 0x%x id 0x%x\n", (unsigned long long)wasm_trace_rcv_addr,
					    h.msgh_bits, h.msgh_size, h.msgh_remote_port, h.msgh_local_port, h.msgh_id);
					wasm_trace_strings("received", wasm_trace_rcv_addr, h.msgh_size);
				}
			}
			wasm_trace_rcv_addr = 0;
			wasm_trace_syscall_thread = NULL;
		}

#if XNU_WASM_SMP
		kw_setup();     /* this CPU's: interrupts are masked, so the thread stays on it */
#endif
		{
			pmap_t pm = th->map->pmap;
			uint64_t sh_start = 0, sh_end = 0, sh_root = 0;
			if (pm->nested_pmap != PMAP_NULL && pm->reserved3 > (uint64_t)pm->nested_region_addr) {
				sh_start = (uint64_t)pm->nested_region_addr;
				sh_end = pm->reserved3;
				sh_root = (uint64_t)pm->nested_pmap->ttep;
			}
			xnu_wasm_user_set_root_gen((uint64_t)pm->ttep, pm->reserved2, (const struct wasm_pmap_fl *)pm->reserved0,
			    sh_start, sh_end, sh_root);
		}
		kw_set_tpidrro(wasm_kw_cpu, th->machine.cthread_self);
		/* MRS CNTVCT_EL0 in user mode (mach_absolute_time): the host's counter
		 * as of this run, not kwemu's retired-instruction count (user time ran
		 * at the CPU's speed: 2 s busy read 4.7 s, a 2 s sleep read 0) */
		/* one reading for both: the time user mode starts for recount, and the counter it sees. The work between it and
		 * kw_run() (the registers copied in, about 0.1 us) counts as user time, and user space sees a clock that much old */
		xnu_wasm_counter_latch = ml_get_hwclock();
		kw_set_counter(wasm_kw_cpu, xnu_wasm_counter_latch);
		recount_enter_user();
		xnu_wasm_counter_latch = 0;
		kw_clear_reservation(wasm_kw_cpu);
		if (__improbable(wasm_kw_dirty)) {
			wasm_kw_dirty = false;
			kw_code_changed();
		}
		state_to_kw(th, &wasm_kw_regs);
#if XNU_WASM_SMP
		wasm_kw_cpu->budget = xnu_smp_fuzz_budget(USER_BUDGET);
#else
		wasm_kw_cpu->budget = USER_BUDGET;
#endif

		uint64_t prof_budget = 0, prof_t0 = 0;
		if (__improbable(xnu_wasm_prof)) {      /* wasm_prof.c */
			wasm_kw_cpu->budget = prof_budget = xnu_wasm_prof_budget(USER_BUDGET);
			prof_t0 = ml_get_hwclock();
		}

#if XNU_WASM_SMP
		/* user code runs without the kernel lock; a shootdown, a kick or a host call for CPU 0 that interrupts it
		 * is answered without the lock too, and a budget exit with no timer/IRQ pending refreshes the counter and
		 * continues lock-free without copying register state or taking xnu_smp_lock */
		if (xnu_smp_user_enter() != 0) {
			recount_leave_user();
			user_interrupts(th);
			pfz = true;
			continue;
		}
		uint32_t kind;
		for (;;) {
			kind = kw_run(wasm_kw_cpu, &wasm_kw_regs);
			if (xnu_smp_user_exit() != 0) {
				break;
			}
			if (kind == KW_EV_BUDGET && __probable(!xnu_wasm_prof && xnu_smp_area.snap_req == 0)) {
				uint64_t now = ml_get_hwclock();
				if (!xnu_smp_timer_due(now)) {
					kw_set_counter(wasm_kw_cpu, now);
					wasm_kw_cpu->budget = xnu_smp_fuzz_budget(USER_BUDGET);
					if (xnu_smp_user_reenter() != 0) {
						break;
					}
					continue;
				}
			}
			if (kind != KW_EV_INTERRUPT || xnu_smp_user_reenter() != 0) {
				break;
			}
		}
		xnu_smp_lock();
#else
		uint32_t kind;
		for (;;) {
			kind = kw_run(wasm_kw_cpu, &wasm_kw_regs);
			if (kind == KW_EV_BUDGET && __probable(!xnu_wasm_prof)) {
				uint64_t t = xnu_host_user_budget_check();
				if (t != ~0ULL) {
					kw_set_counter(wasm_kw_cpu, t);
					wasm_kw_cpu->budget = USER_BUDGET;
					continue;
				}
			}
			break;
		}
#endif
		recount_leave_user();

		if (__improbable(xnu_wasm_prof)) {
			xnu_wasm_prof_run(th, kind == KW_EV_BUDGET, kind == KW_EV_SYSCALL, kind == KW_EV_FAULT, wasm_kw_regs.pc, wasm_kw_regs.x,
			    prof_budget - wasm_kw_cpu->budget, ml_get_hwclock() - prof_t0);
		}
		kw_to_state(&wasm_kw_regs, th);
		const struct kw_event *ev = &wasm_kw_cpu->ev;
		if (wasm_user_trace && kind != KW_EV_BUDGET && wasm_user_traced()) {
			kprintf("[user] pid %d tid %p: event %u pc 0x%llx x16 %lld x0 0x%llx addr 0x%llx access %u insn 0x%llx\n",
			    proc_selfpid(), th, kind, wasm_kw_regs.pc, (long long)wasm_kw_regs.x[16], wasm_kw_regs.x[0],
			    ev->addr, ev->access, ev->insn);
			if (kind == KW_EV_SYSCALL) {
				/* path arguments: open, access, execve, stat64, lstat64, openat, faccessat, fstatat64 */
				long long nr = (long long)wasm_kw_regs.x[16];
				int arg = (nr == 5 || nr == 33 || nr == 59 || nr == 338 || nr == 340) ? 0 :
				    (nr == 463 || nr == 466 || nr == 470) ? 1 : -1;
				if (arg >= 0) {
					char path[160];
					size_t got = 0;
					if (copyinstr((user_addr_t)wasm_kw_regs.x[arg], path, sizeof(path), &got) == 0 || got > 0) {
						path[sizeof(path) - 1] = '\0';
						kprintf("[user]   path \"%s\"\n", path);
					}
				}
			}
			if (kind == KW_EV_SYSCALL && (long long)wasm_kw_regs.x[16] == -47 && (wasm_kw_regs.x[1] & 1)) {
				/* mach_msg2 with MACH_SEND_MSG: x3 low = remote name, x4 high = msgh_id */
				char who[32];
				mach_port_name_t rname;
				int rpid = xnu_wasm_port_receiver((mach_port_name_t)wasm_kw_regs.x[3], who, sizeof(who), &rname);
				kprintf("[user]   mach_msg2 send to 0x%x (receiver pid %d %s, its name 0x%x) id 0x%x options 0x%llx\n",
				    (unsigned)wasm_kw_regs.x[3], rpid, who, rname, (unsigned)(wasm_kw_regs.x[4] >> 32), wasm_kw_regs.x[1]);
				if (wasm_user_trace >= 4) {
					/* =4: the strings in the message sent, and (on the way back) in the one received */
					uint32_t size = (uint32_t)(wasm_kw_regs.x[2] >> 32);
					user_addr_t data = (user_addr_t)wasm_kw_regs.x[0], rcv = data;
					if (wasm_kw_regs.x[1] & MACH64_MSG_VECTOR) {
						mach_msg_vector_t v;   /* x0 points at a vector: the message is at msgv_data */
						if (copyin(data, &v, sizeof(v)) != 0) {
							size = 0;
							rcv = 0;
						} else {
							data = (user_addr_t)v.msgv_data;   /* x2's size field is the vector count here */
							size = v.msgv_send_size;
							rcv = v.msgv_rcv_addr ? (user_addr_t)v.msgv_rcv_addr : data;
						}
					}
					wasm_trace_strings("sent", data, size);
					wasm_trace_rcv_addr = (wasm_kw_regs.x[1] & MACH_RCV_MSG) ? rcv : 0;
				}
			}
			if (wasm_user_trace >= 3) {   /* =3: also lr, fp, sp (user backtraces) */
				kprintf("[user]   lr 0x%llx fp 0x%llx sp 0x%llx x1 0x%llx x2 0x%llx x3 0x%llx x4 0x%llx x5 0x%llx\n", wasm_kw_regs.x[30],
				    wasm_kw_regs.x[29], wasm_kw_regs.sp, wasm_kw_regs.x[1], wasm_kw_regs.x[2],
				    wasm_kw_regs.x[3], wasm_kw_regs.x[4], wasm_kw_regs.x[5]);
			}
		}
		if (kind == KW_EV_ILLEGAL || kind == KW_EV_BREAKPOINT) {   /* rare and always worth knowing: an instruction kwemu lacks, a program's brk (assertion) */
			char name[32];
			proc_selfname(name, sizeof(name));
			kprintf("xnu-wasm: pid %d (%s): %s 0x%08llx at pc 0x%llx lr 0x%llx\n", proc_selfpid(), name,
			    kind == KW_EV_ILLEGAL ? "illegal instruction" : "breakpoint", ev->insn, wasm_kw_regs.pc, wasm_kw_regs.x[30]);
		}
		uint64_t esr = 0, far = 0;

		switch (kind) {
		case KW_EV_BUDGET:
		case KW_EV_INTERRUPT:
			user_interrupts(th);
			pfz = true;
			continue;
		case KW_EV_SYSCALL:
			/* SVC #0x80 (Darwin); pc is already past it, as ELR_EL1 would be */
			esr = ((uint64_t)ESR_EC_SVC_64 << ESR_EC_SHIFT) | ESR_IL | 0x80;
			break;
		case KW_EV_FAULT:
			far = ev->addr;
#if XNU_WASM_SMP
			/* a page was moving, or another CPU has handled it: the access is allowed now */
			if (ev->access == KW_ACCESS_EXEC ? xnu_wasm_user_exec_ok(th->map->pmap, far) :
			    xnu_wasm_user_ptr(th->map->pmap, far, ev->access == KW_ACCESS_WRITE) != NULL) {
				continue;
			}
#endif
			if (ev->access == KW_ACCESS_EXEC) {
				esr = abort_esr(ESR_EC_IABORT_EL0, th, far, false);
			} else {
				esr = abort_esr(ESR_EC_DABORT_EL0, th, far, ev->access == KW_ACCESS_WRITE);
			}
			break;
		case KW_EV_BREAKPOINT:
			esr = ((uint64_t)ESR_EC_BRK_AARCH64 << ESR_EC_SHIFT) | ESR_IL | ((ev->insn >> 5) & ISS_BRK_COMMENT_MASK);
			break;
		case KW_EV_MISALIGNED:
			far = ev->addr;
			if (ev->addr == wasm_kw_regs.pc) {
				esr = ((uint64_t)ESR_EC_PC_ALIGN << ESR_EC_SHIFT) | ESR_IL;
			} else {
				esr = ((uint64_t)ESR_EC_DABORT_EL0 << ESR_EC_SHIFT) | ESR_IL | FSC_ALIGNMENT_FAULT;
			}
			break;
		case KW_EV_ILLEGAL:
		default:
			esr = ((uint64_t)ESR_EC_UNCATEGORIZED << ESR_EC_SHIFT) | ESR_IL;
			break;
		}
		saved_state64(th->machine.upcb)->esr = esr;
		saved_state64(th->machine.upcb)->far = far;
		if (wasm_user_trace && kind == KW_EV_SYSCALL && wasm_user_traced()) {
			wasm_trace_syscall_thread = th;   /* its result is printed on the way back to user */
			wasm_trace_syscall_nr = (long long)wasm_kw_regs.x[16];
		}
		sleh_synchronous(th->machine.contextData, esr, far, false);
		/* handled (a page fault, a signal set up, ...): back to user */
	}
}

/* arm64 locore: the return to user mode of every exception (sleh.c's
 * thread_exception_return()) and of a thread's first run */
__dead2 void
arm64_thread_exception_return(void)
{
	xnu_wasm_fiber_user_restart();
}

__dead2 void
thread_bootstrap_return(void)
{
	xnu_wasm_fiber_user_restart();
}
