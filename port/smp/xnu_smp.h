/*
 * xnu-wasm, several CPUs: the kernel lock, interrupt words, user-mode windows and TLB shootdowns (docs/smp-plan-2.md).
 * NOT part of the one-CPU build: boot-iter.sh compiles port/raw, port/osfmk-wasm, ..., not this directory.
 *
 * Model. Each CPU is a host Worker with its own instance of the kernel module and of kwemu over one shared memory.
 * Kernel code runs only with the kernel lock held, so it needs no atomics: a CPU drops it to run user code
 * (xnu_smp_user_enter/exit around kw_run), to idle (xnu_smp_idle), and where the kernel waits for another CPU (WFE:
 * xnu_smp_spin_yield). The few words several CPUs touch without the lock are in this file, with real wasm atomics
 * (compiled with -matomics; the rest of the kernel need not be).
 *
 * "One CPU" state the kernel keeps in memory (current thread, PSTATE.DAIF, PSTATE.PAN, ...) belongs to the lock's
 * holder: xnu_smp_ctx_add() names the words, they are saved per CPU when the lock is dropped and put back when that CPU
 * takes it again. So current_thread() needs no change.
 */
#ifndef XNU_SMP_H
#define XNU_SMP_H

typedef unsigned int smp_u32;
typedef unsigned long long smp_u64;

#define XNU_SMP_MAX_CPUS  16
#define XNU_SMP_CTX_WORDS 8
#define XNU_SMP_RING      16

/* bits of a CPU's pending word; kwemu leaves user code when it is not 0 (struct kw_cpu.irq_pending points at it) */
#define XNU_SMP_IPI       0x01u   /* XNU's IPI (sendIPI): taken by the kernel, under the lock */
#define XNU_SMP_IPI_DEFER 0x02u   /* its deferred IPI */
#define XNU_SMP_DEVICE    0x04u   /* a device interrupt (CPU 0 only) */
#define XNU_SMP_FLUSH     0x08u   /* a TLB shootdown waits for this CPU: answered without the lock */
#define XNU_SMP_KICK      0x10u   /* try the kernel lock again; carries nothing */
#define XNU_SMP_RPC       0x20u   /* a CPU that holds the lock wants a host call made here (CPU 0 only): without the lock */
#define XNU_SMP_STOP      0x40u   /* the machine ends: leave */
#define XNU_SMP_FOR_KERNEL (XNU_SMP_IPI | XNU_SMP_IPI_DEFER | XNU_SMP_DEVICE | XNU_SMP_STOP)

/* The host reads and writes some of these from JavaScript (host/smp/layout.mjs has the offsets; both check them). */
struct xnu_smp_cpu {
	/* the pending word and what others read: one cache line */
	smp_u32 irq;            /*   0  XNU_SMP_* */
	smp_u32 in_user;        /*   4  1 while kw_run may use a translation */
	smp_u32 flush_req;      /*   8  shootdowns asked of this CPU */
	smp_u32 flush_ack;      /*  12  shootdowns it has done */
	smp_u32 want_lock;      /*  16  blocked for the kernel lock */
	smp_u32 idle;           /*  20  in xnu_smp_idle (set under the lock, cleared by itself) */
	smp_u32 online;         /*  24 */
	smp_u32 pad0;
	smp_u64 deadline;       /*  32  its timer, in counter ticks; ~0: none (written under the lock) */
	smp_u64 root;           /*  40  the page table it has loaded (written under the lock) */
	smp_u64 *jit_busy;      /*  48  kwemu's {u32 jit_busy, u32 flush_all} pair, or 0 */
	smp_u64 pad1;
	smp_u64 t_hold;         /*  64  counter ticks holding the kernel lock (XNU_SMP_HOLD builds; 0 otherwise) */
	smp_u64 t_acq;          /*  72  when it took it last */
	smp_u64 n_handoff;      /*  80  takes that waited for another CPU (XNU_SMP_HOLD) */
	smp_u64 t_gap;          /*  88  ticks from that release to this take, summed */
	smp_u64 ctx[XNU_SMP_CTX_WORDS];     /*  96  its values of the context words while another CPU holds the lock */
	smp_u64 n_lock, n_lock_wait, n_yield, n_flush_sent, n_flush_wait, n_flush_done, n_idle;  /* 160 counters */
	smp_u64 fuzz_state;     /* 216 */
	smp_u64 n_flush_all;    /* 224 */
	smp_u64 t_lock;         /* 232  counter ticks waiting for the kernel lock (slow path), and idle; t_user: the host, ns in kw_run */
	smp_u64 t_idle;         /* 240 */
	smp_u64 t_user;         /* 248 */
	/* 256: the ranges of the last shootdowns asked for, by request number; more than these since the last answer: everything */
	struct { smp_u64 start, end; } ring[XNU_SMP_RING];
} __attribute__((aligned(256)));

struct xnu_smp {
	smp_u32 lock;           /*   0  0 free, 1 + cpu: held */
	smp_u32 lock_gen;       /*   4  times it was taken */
	smp_u32 waiters;        /*   8  CPUs with want_lock */
	smp_u32 ncpus;          /*  12 */
	smp_u32 rpc_state;      /*  16  0 none, 1 asked, 2 answered (host/smp/cpus.mjs) */
	smp_u32 unchecked;      /*  20  1: no owner checks (tests of what goes wrong) */
	smp_u64 skew;           /*  24  ticks the virtual clock has jumped (atomic) */
	smp_u64 ctx_addr[XNU_SMP_CTX_WORDS];        /*  32 */
	smp_u32 ctx_count;      /*  96 */
	smp_u32 last_owner;     /* 100  1 + the CPU that had the lock last */
	smp_u32 in_a_row;       /* 104  times it took it while others wanted it */
	smp_u32 fuzz;           /* 108  not 0: random delays, lock drops and raises (the host sets it: XNU_SMP_FUZZ) */
	smp_u32 fault;          /* 112  a fault put in to see that the tests find it (XNU_SMP_FAULT): 1 no shootdown, 2 not waited for, 3 no flush on entry */
	smp_u32 pad[34];
	smp_u32 snap_req;       /* 252  not 0: a snapshot is being taken, every CPU parks at its next safe point (host/smp/smp.mjs; wasm_cswitch.c xnu_wasm_snap_park) */
	struct xnu_smp_cpu cpu[XNU_SMP_MAX_CPUS];   /* 256 */
};

extern struct xnu_smp xnu_smp_area;

/* set-up */
void xnu_smp_init(smp_u32 ncpus);               /* CPU 0, once, before any other instance runs */
void xnu_smp_attach(smp_u32 cpu);               /* every CPU, in its own instance */
smp_u32 xnu_smp_self(void);
void xnu_smp_pte_fence(void);
void xnu_smp_ctx_add(smp_u64 *word);            /* before the first other CPU is attached */

/* the kernel lock */
void xnu_smp_lock(void);
void xnu_smp_unlock(void);
void xnu_smp_spin_yield(void);                  /* WFE and cpu_pause() loops: let another CPU run kernel code */

/* interrupts */
void xnu_smp_raise(smp_u32 cpu, smp_u32 bits);
smp_u32 xnu_smp_take(smp_u32 bits);             /* this CPU's pending ones of `bits`, cleared */

/*
 * WFI with the lock held and nothing to do: drop it, wait for a bit of the pending word or `timeout_ns` (< 0: none), take
 * it again. Returns the pending word. xnu_smp_all_idle(): (under the lock, about to idle) nobody else can run: only then
 * may the virtual clock jump, to xnu_smp_min_deadline().
 */
smp_u32 xnu_smp_idle(long long timeout_ns);
smp_u32 xnu_smp_all_idle(smp_u64 now);
smp_u64 xnu_smp_min_deadline(void);
void xnu_smp_clock_jump(smp_u64 ticks);         /* under the lock: adds to skew and wakes whose deadline may have passed */

/*
 * User code. enter: called with the lock held; drops it and opens the window, or returns the pending bits that the kernel
 * must handle first (lock still held). exit: closes the window WITHOUT taking the lock, answers shootdowns, RPCs and
 * kicks; returns the bits only the kernel can handle (0: if kw_run left only for those, reenter may go back to user
 * code without the lock).
 */
smp_u32 xnu_smp_user_enter(void);
smp_u32 xnu_smp_user_exit(void);
smp_u32 xnu_smp_timer_due(smp_u64 now);          /* this CPU's timer deadline is at or before `now` (counter ticks): no lock needed */
smp_u32 xnu_smp_user_reenter(void);             /* after exit returned 0: open the window again; as enter, without the lock */

/*
 * After taking access away or moving a page (page-table entries already invalid), under the lock: no other CPU uses a
 * translation of [start, end) any more when this returns. root: only CPUs that have that page table loaded; 0: all (the
 * shared region's tables are in everyone's). The caller flushes its own TLB.
 */
void xnu_smp_shootdown(smp_u64 root, smp_u64 start, smp_u64 end);
void xnu_smp_set_root(smp_u64 root);            /* under the lock: this CPU's page table; kw_set_pgd, which drops its TLB, follows */

smp_u32 xnu_smp_fuzz_budget(smp_u32 normal);    /* instructions until the next timer look: few, with fuzz */

/* provided by the port (wasm_smp.c), or by the tests */
void xnu_smp_flush_range(smp_u64 start, smp_u64 end);   /* kw_flush_tlb_range on this CPU */
void xnu_smp_flush_all(void);                           /* kw_flush_tlb_all on this CPU */
void xnu_smp_rpc_serve(void);                           /* host: make the call CPU k asked for (CPU 0) */
void xnu_smp_stopped(void) __attribute__((noreturn));   /* XNU_SMP_STOP: the machine has ended on another CPU */
smp_u64 xnu_smp_now(void);                              /* the counter (24 MHz) */
void xnu_smp_fail(const char *what, smp_u64 a, smp_u64 b) __attribute__((noreturn));

#endif
