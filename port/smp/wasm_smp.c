/*
 * xnu-wasm machine layer, several CPUs (docs/smp-plan-2.md, S1): the kernel's side of xnu_smp.c. Compiled with XNU's
 * headers, only for XNU_SMP=1 (boot-iter.sh).
 *
 * CPU 0 calls xnu_wasm_smp_init() first thing (so it holds the kernel lock from then on). Another CPU's Worker waits in
 * its host until xnu_host.cpu_start(cpu), then calls xnu_wasm_secondary_start(cpu) in its own instance.
 */
#if XNU_WASM_SMP
#include <kern/thread.h>
#include <kern/startup.h>
#include <kern/processor.h>
#include <kern/misc_protos.h>
#include <kern/timer_call.h>
#include <machine/machine_routines.h>
#include <arm/cpu_data_internal.h>
#include <arm/cpu_internal.h>
#include <arm/misc_protos.h>
#include <pexpert/pexpert.h>
#include <vm/vm_kern_xnu.h>
#include "xnu_smp.h"

extern char xnu_wasm_boot_args[BOOT_LINE_LENGTH];
extern void xnu_wasm_log(const char *fmt, ...) __printflike(1, 2);
extern void machine_set_current_thread(thread_t thread);
extern void cpu_machine_idle_init(boolean_t from_boot);
extern void cpu_timebase_init(boolean_t from_boot);
extern void PE_init_cpu(void);
extern void fiq_context_init(boolean_t enable_fiq);
extern void timer_resync_deadlines(void);
extern void secondary_cpu_main(void *machine_param);
extern void xnu_wasm_daif_write_raw(unsigned long long daif);
extern void xnu_wasm_wsr64_raw(const char *reg, unsigned long long value);
extern thread_t __xnu_wasm_current_thread;
extern unsigned long long xnu_wasm_daif, xnu_wasm_pan;
extern uint64_t xnu_wasm_in_interrupt;

__attribute__((import_module("xnu_host"), import_name("cpu_start")))
extern void xnu_host_cpu_start(uint32_t cpu);
__attribute__((import_module("xnu_host"), import_name("rpc_serve")))
extern void xnu_host_rpc_serve(void);
/* how long this CPU may idle, ns (< 0: until something is raised; 0: do not); all_idle: nobody else can run, so virtual
 * time may jump (the host decides: real time while the session is interactive) */
__attribute__((import_module("xnu_host"), import_name("idle_timeout")))
extern int64_t xnu_host_idle_timeout(int all_idle);
__attribute__((import_module("xnu_host"), import_name("abstime")))
extern uint64_t xnu_host_abstime(void);

/* the host sets it before xnu_wasm_start() (?cpus=N); wasm_dt.c makes the CPU nodes from it */
__attribute__((used, visibility("default")))
uint32_t xnu_wasm_ncpus = 1;

/*
 * No kernel preemption: a thread in the kernel keeps its CPU until it blocks or returns to user mode (where the AST is taken).
 * boot-arg wasm_smp_preempt=1 turns it on. Why: pages move (wasm_pmap.c), and XNU holds phystokv() addresses across points
 * where arm64 may preempt; IPIs make that common.
 */
int xnu_wasm_no_kernel_preemption = 1;

/* kwemu's stack for each further CPU (its module is linked with one, in the emu area) */
#define KWEMU_STACK  (256 * 1024)
static vm_offset_t wasm_kwemu_stack[XNU_SMP_MAX_CPUS];

void xnu_wasm_smp_init(void);
int xnu_smp_idle_once(void);
void xnu_wasm_cpu_start(uint32_t cpu);
uint64_t xnu_wasm_kwemu_stack_top(uint32_t cpu);
void xnu_wasm_secondary_start(uint32_t cpu);

/* ---- xnu_smp.c's hooks ---- */

extern void xnu_wasm_kw_flush_range_self(uint64_t start, uint64_t end);         /* wasm_user.c */
extern void xnu_wasm_kw_flush_range_pgd_self(uint64_t root, uint64_t start, uint64_t end);
extern void xnu_wasm_kw_flush_all_self(void);

void
xnu_smp_flush_range(smp_u64 start, smp_u64 end)
{
	xnu_wasm_kw_flush_range_self(start, end);
}

void
xnu_smp_flush_range_pgd(smp_u64 root, smp_u64 start, smp_u64 end)
{
	xnu_wasm_kw_flush_range_pgd_self(root, start, end);
}

void
xnu_smp_flush_all(void)
{
	xnu_wasm_kw_flush_all_self();
}

void
xnu_smp_rpc_serve(void)
{
	xnu_host_rpc_serve();
}

__attribute__((import_module("xnu_host"), import_name("cpu_stop")))
extern void xnu_host_cpu_stop(void) __dead2;

/* real time, 24 MHz ticks: for the counters (the guest's clock may jump) */
__attribute__((import_module("xnu_host"), import_name("now_ticks")))
extern uint64_t xnu_host_now_ticks(void);

smp_u64
xnu_smp_now(void)
{
	return xnu_host_now_ticks();
}

void
xnu_smp_stopped(void)
{
	xnu_host_cpu_stop();
}

void
xnu_smp_fail(const char *what, smp_u64 a, smp_u64 b)
{
	panic("xnu-wasm: %s (%llu, %llu)", what, a, b);
}

/* ---- boot ---- */

void
xnu_wasm_smp_init(void)
{
	xnu_smp_init(xnu_wasm_ncpus);
	xnu_smp_ctx_add((smp_u64 *)(void *)&__xnu_wasm_current_thread);
	xnu_smp_ctx_add((smp_u64 *)&xnu_wasm_daif);
	xnu_smp_ctx_add((smp_u64 *)&xnu_wasm_pan);
	xnu_smp_ctx_add((smp_u64 *)&xnu_wasm_in_interrupt);
	xnu_smp_attach(0);
	xnu_smp_lock();
	if (strnstr(xnu_wasm_boot_args, "wasm_smp_preempt=1", sizeof(xnu_wasm_boot_args)) != NULL) {
		xnu_wasm_no_kernel_preemption = 0;
	}
}

/* XNUWasmPMGR::enableCPUCore(): everything the CPU needs is in CpuDataEntries (cpu_start()) */
void
xnu_wasm_cpu_start(uint32_t cpu)
{
	if (cpu == 0 || cpu >= xnu_wasm_ncpus) {
		panic("xnu-wasm: asked to start CPU %u of %u", cpu, xnu_wasm_ncpus);
	}
	kmem_alloc(kernel_map, &wasm_kwemu_stack[cpu], KWEMU_STACK,
	    KMA_NOFAIL | KMA_PERMANENT | KMA_ZERO | KMA_KOBJECT, VM_KERN_MEMORY_STACK);
	extern void xnu_wasm_user_prepare_cpu(uint32_t cpu);
	xnu_wasm_user_prepare_cpu(cpu);
	xnu_host_cpu_start(cpu);
}

__attribute__((used, visibility("default")))
uint64_t
xnu_wasm_kwemu_stack_top(uint32_t cpu)
{
	return wasm_kwemu_stack[cpu] + KWEMU_STACK;
}

/*
 * arm_init_cpu(): the host calls it in the CPU's instance, with __stack_pointer at the top of its interrupt stack
 * (xnu_wasm_boot_stack_top). It leaves through machine_load_context() (xnu_host.fiber_restart).
 */
__attribute__((used, visibility("default")))
uint64_t
xnu_wasm_boot_stack_top(uint32_t cpu)
{
	return ((cpu_data_t *)CpuDataEntries[cpu].cpu_data_vaddr)->intstack_top;
}

__attribute__((used, visibility("default")))
void
xnu_wasm_secondary_start(uint32_t cpu)
{
	xnu_smp_attach(cpu);
	xnu_smp_lock();

	cpu_data_t *cdp = (cpu_data_t *)CpuDataEntries[cpu].cpu_data_vaddr;

	/* the context words: reset state, as arm64's; the thread cpu_start() chose */
	xnu_wasm_daif_write_raw(0x3c0);
	xnu_wasm_pan = 1ULL << 22;
	xnu_wasm_in_interrupt = 0;
	__builtin_arm_wsr64("TPIDR_EL0", 0);
	os_atomic_andnot(&cdp->cpu_flags, SleepState, relaxed);
	machine_set_current_thread(cdp->cpu_active_thread);

	/* (no wfe_timeout_init(): the event stream is for WFE without an event; ours returns) */
	cpu_machine_idle_init(FALSE);
	cpu_init();
	cpu_timebase_init(FALSE);
	PE_init_cpu();
	fiq_context_init(TRUE);
	cdp->rtcPop = EndOfAllTime;
	timer_resync_deadlines();
	kprintf("xnu-wasm: cpu %u online (thread %p)\n", cpu, cdp->cpu_active_thread);
	secondary_cpu_main(NULL);
	panic("xnu-wasm: cpu %u: secondary_cpu_main returned", cpu);
}

/* ---- WFI ---- */

int
xnu_smp_idle_once(void)
{
	if (xnu_smp_area.cpu[xnu_smp_self()].irq & XNU_SMP_FOR_KERNEL) {
		return 1;       /* xnu_smp_idle() looks again, atomically */
	}
	int64_t ns = xnu_host_idle_timeout((int)xnu_smp_all_idle(xnu_host_abstime()));
	if (ns == 0) {
		return 1;       /* the timer fires, or the clock was jumped to it */
	}
	return (xnu_smp_idle(ns) & XNU_SMP_FOR_KERNEL) != 0;
}
#endif /* XNU_WASM_SMP */
