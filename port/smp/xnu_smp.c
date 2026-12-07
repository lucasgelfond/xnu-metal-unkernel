/*
 * xnu-wasm, several CPUs: see xnu_smp.h. Built without XNU's headers, with -matomics -mbulk-memory
 * (tools/xnu-link/build-smp.sh); tests/smp runs it in Workers.
 *
 * Memory order: everything here is seq_cst (wasm atomics are). The kernel lock's release and acquire order all plain
 * kernel accesses of one holder before the next one's.
 */
#include "xnu_smp.h"

#define EXPORT __attribute__((used, visibility("default")))
#if XNU_SMP_KERNEL
#define IMPORT(n)       /* the kernel's own functions (port/osfmk-wasm/wasm_smp.c) */
#else
#define IMPORT(n) __attribute__((import_module("xnu_smp"), import_name(n)))
#endif

#if XNU_SMP_KERNEL
IMPORT("flush_range_pgd") void xnu_smp_flush_range_pgd(smp_u64 root, smp_u64 start, smp_u64 end);
#endif
IMPORT("flush_range") void xnu_smp_flush_range(smp_u64 start, smp_u64 end);
IMPORT("flush_all") void xnu_smp_flush_all(void);
IMPORT("rpc_serve") void xnu_smp_rpc_serve(void);
IMPORT("stopped") void xnu_smp_stopped(void) __attribute__((noreturn));
IMPORT("now") smp_u64 xnu_smp_now(void);
IMPORT("fail") void xnu_smp_fail(const char *what, smp_u64 a, smp_u64 b);

EXPORT struct xnu_smp xnu_smp_area;

/*
 * Per-CPU cached ASID roots (written in xnu_smp_set_root and read in xnu_smp_shootdown, both under the kernel lock).
 * Superset of kwemu's 16-slot ASID table so inactive cached ASIDs on other CPUs always receive deferred shootdowns.
 */
#define XNU_SMP_CACHED_ROOTS 16
static struct {
	smp_u64 roots[XNU_SMP_CACHED_ROOTS];
	smp_u32 count;  /* 0..16, or >16 meaning overflow (conservatively matches any root) */
} cached_roots[XNU_SMP_MAX_CPUS];
static smp_u64 ring_root[XNU_SMP_MAX_CPUS][XNU_SMP_RING];

static int
cpu_has_cached_root(smp_u32 c, smp_u64 root)
{
	smp_u32 n = cached_roots[c].count;
	if (n > XNU_SMP_CACHED_ROOTS) {
		return 1;
	}
	for (smp_u32 i = 0; i < n; i++) {
		if (cached_roots[c].roots[i] == root) {
			return 1;
		}
	}
	return 0;
}

/*
 * This CPU's number, in a wasm global: one per instance, so one per CPU. (In assembly: LLVM 18 takes
 * __attribute__((address_space(1))) variables, but emits some of their uses as memory accesses on wasm64.)
 */
__asm__(".globaltype xnu_smp_self_cpu, i32\n.globl xnu_smp_self_cpu\nxnu_smp_self_cpu:\n");

static inline smp_u32
get_self(void)
{
	smp_u32 v;
	__asm__ volatile ("global.get xnu_smp_self_cpu\n\tlocal.set %0" : "=r"(v));
	return v;
}

#define self get_self()

#define S       (&xnu_smp_area)
#define CPU(n)  (&xnu_smp_area.cpu[n])
#define ME      CPU(self)

#define load(p)          __atomic_load_n((p), __ATOMIC_SEQ_CST)
#define store(p, v)      __atomic_store_n((p), (v), __ATOMIC_SEQ_CST)
#define or_(p, v)        __atomic_fetch_or((p), (v), __ATOMIC_SEQ_CST)
#define and_(p, v)       __atomic_fetch_and((p), (v), __ATOMIC_SEQ_CST)
#define add(p, v)        __atomic_fetch_add((p), (v), __ATOMIC_SEQ_CST)
#define fence()          __atomic_thread_fence(__ATOMIC_SEQ_CST)
#define wait32(p, v, ns) __builtin_wasm_memory_atomic_wait32((int *)(p), (int)(v), (ns))
#define notify(p)        ((void)__builtin_wasm_memory_atomic_notify((int *)(p), 1))
#define notify_all(p)    ((void)__builtin_wasm_memory_atomic_notify((int *)(p), -1))

EXPORT void
xnu_smp_init(smp_u32 ncpus)
{
	if (ncpus == 0 || ncpus > XNU_SMP_MAX_CPUS) {
		xnu_smp_fail("xnu_smp_init: CPUs", ncpus, XNU_SMP_MAX_CPUS);
	}
	S->ncpus = ncpus;
	for (smp_u32 i = 0; i < ncpus; i++) {
		CPU(i)->deadline = ~0ULL;
	}
}

EXPORT void
xnu_smp_attach(smp_u32 cpu)
{
	if (cpu >= S->ncpus) {
		xnu_smp_fail("xnu_smp_attach: no such CPU", cpu, S->ncpus);
	}
	__asm__ volatile ("local.get %0\n\tglobal.set xnu_smp_self_cpu" : : "r"(cpu));
	store(&ME->online, 1);
}

EXPORT smp_u32
xnu_smp_self(void)
{
	return self;
}

/* before a page-table entry becomes valid (wasm_pmap.c sv_make): the bytes it leads to first, as every CPU sees them */
void
xnu_smp_pte_fence(void)
{
	fence();
}

EXPORT void
xnu_smp_ctx_add(smp_u64 *word)
{
	if (S->ctx_count == XNU_SMP_CTX_WORDS) {
		xnu_smp_fail("xnu_smp_ctx_add: no room", S->ctx_count, 0);
	}
	smp_u32 i = S->ctx_count++;
	S->ctx_addr[i] = (smp_u64)(unsigned long)word;
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		CPU(c)->ctx[i] = *word;         /* what a CPU finds the first time it takes the lock */
	}
}

/* ---- fuzz ------------------------------------------------------------------ */

/* XNU_SMP_FUZZ: the scheduling of CPUs at random, from a seed. Only delays and wake-ups that may happen anyway. */
static smp_u32
fuzz_rnd(void)
{
	smp_u64 x = ME->fuzz_state;
	if (x == 0) {
		x = ((smp_u64)S->fuzz << 32 | 0x9e3779b9u) * (2 * self + 1);
	}
	x ^= x << 13;
	x ^= x >> 7;
	x ^= x << 17;
	ME->fuzz_state = x;
	return (smp_u32)(x >> 32);
}

static void
fuzz_point(void)
{
	smp_u32 r;

	if (S->fuzz == 0) {
		return;
	}
	r = fuzz_rnd();
	for (volatile smp_u32 i = 0; i < (r & 3 ? r % 64 : r % 8192); i++) {
	}
	if ((r >> 8 & 15) == 0) {
		or_(&CPU((r >> 16) % S->ncpus)->irq, XNU_SMP_KICK);     /* carries nothing: kw_run or a wait ends early */
		notify(&CPU((r >> 16) % S->ncpus)->irq);
	}
}

EXPORT smp_u32
xnu_smp_fuzz_budget(smp_u32 normal)
{
	return S->fuzz == 0 ? normal : 1 + fuzz_rnd() % 2000;
}

/* ---- interrupts ------------------------------------------------------------ */

EXPORT void
xnu_smp_raise(smp_u32 cpu, smp_u32 bits)
{
	or_(&CPU(cpu)->irq, bits);
	notify(&CPU(cpu)->irq);
}

EXPORT smp_u32
xnu_smp_take(smp_u32 bits)
{
	return and_(&ME->irq, ~bits) & bits;
}

/* what can and must be answered without the kernel lock; the CPU uses no translation now (in_user 0) */
static void
answer_unlocked(smp_u32 pending)
{
	if (pending & XNU_SMP_KICK) {
		and_(&ME->irq, ~XNU_SMP_KICK);
	}
	if (pending & XNU_SMP_RPC) {
		and_(&ME->irq, ~XNU_SMP_RPC);
		xnu_smp_rpc_serve();
	}
}

/* ---- the kernel lock -------------------------------------------------------- */

/*
 * A CPU that does not get the lock blocks on its own pending word (so it still answers an RPC: the holder may be waiting
 * for CPU 0's host), and a release kicks one blocked CPU, round robin from the releaser. The lock may be taken out of
 * turn: the kicked CPU then loses, and the next release kicks again. No time-outs: either the waiter's try sees the
 * lock free, or the release comes after the waiter's want_lock store (seq_cst) and kicks, which changes the word
 * that the waiter is about to compare.
 */
static int
try_lock(void)
{
	smp_u32 zero = 0;
	return __atomic_compare_exchange_n(&S->lock, &zero, 1 + self, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
}

static void
locked(int waited)
{
#if XNU_SMP_HOLD
	/* the time of each take; a take that had to wait for another CPU: the gap from its release to this take */
	ME->t_acq = xnu_smp_now();
	if (waited && S->last_owner != 1 + self && (S->pad[0] | S->pad[1])) {
		ME->n_handoff++;
		ME->t_gap += ME->t_acq - ((smp_u64)S->pad[0] | (smp_u64)S->pad[1] << 32);
	}
#else
	(void)waited;
#endif
	int same = (S->last_owner == 1 + self);
	store(&S->lock_gen, S->lock_gen + 1);
	if (load(&S->pad[2])) {
		notify_all(&S->lock_gen);
	}
	if (same && load(&S->waiters)) {
		S->in_a_row++;
	} else {
		S->last_owner = 1 + self;
		S->in_a_row = 0;
	}
	ME->n_lock++;
	if (!same) {
		for (smp_u32 i = 0; i < S->ctx_count; i++) {
			*(smp_u64 *)(unsigned long)S->ctx_addr[i] = ME->ctx[i];
		}
	}
}

#ifdef XNU_SMP_LOCK_SPINS
#define LOCK_SPINS XNU_SMP_LOCK_SPINS
#else
#define LOCK_SPINS 4000          /* about 10 us: most holds are shorter, and blocking costs a wake-up (5-10 us) and its kick */
#endif
/*
 * A kicked CPU needs microseconds to wake, so one that takes and drops the lock all the time would keep it: after this
 * many times in a row it waits (bounded) until someone else has had it. (Measured in tests/smp: without it a CPU that moved
 * pages in a loop took the lock about 100 times for each time the others got it.)
 */
#define LOCK_IN_A_ROW 4

EXPORT void
xnu_smp_lock(void)
{
	if (!S->unchecked && load(&S->lock) == 1 + self) {
		xnu_smp_fail("xnu_smp_lock: held by this CPU", self, 0);
	}
	fuzz_point();
	if (load(&S->waiters) && load(&S->last_owner) == 1 + self && load(&S->in_a_row) >= LOCK_IN_A_ROW) {
		smp_u32 gen = load(&S->lock_gen);
		add(&S->pad[2], 1);
		for (smp_u32 i = 0; i < 5 && load(&S->waiters) && load(&S->lock_gen) == gen; i++) {
			smp_u32 seen = load(&ME->irq);
			if (seen & (XNU_SMP_KICK | XNU_SMP_RPC)) {
				answer_unlocked(seen);
			}
			if (load(&S->lock_gen) != gen) {
				break;
			}
			wait32(&S->lock_gen, gen, 20000);
		}
		add(&S->pad[2], -1);
	}
	for (smp_u32 i = 0; i < 20; i++) {
		if (load(&S->lock) == 0 && try_lock()) {
			locked(0);
			return;
		}
	}
	smp_u64 t0 = xnu_smp_now();
	for (smp_u32 i = 0; i < LOCK_SPINS; i++) {
		if (load(&S->lock) == 0 && try_lock()) {
			locked(1);
			ME->t_lock += xnu_smp_now() - t0;
			return;
		}
		if ((i & 31) == 0) {
			smp_u32 seen = load(&ME->irq);
			if (seen & XNU_SMP_RPC) {
				answer_unlocked(seen);
			} else if (seen & XNU_SMP_STOP) {
				xnu_smp_stopped();
			}
		}
	}
	add(&S->waiters, 1);
	store(&ME->want_lock, 1);
	for (;;) {
		smp_u32 seen = load(&ME->irq);
		if (seen & (XNU_SMP_KICK | XNU_SMP_RPC)) {
			answer_unlocked(seen);
			continue;
		}
		if (seen & XNU_SMP_STOP) {
			xnu_smp_stopped();
		}
		if (try_lock()) {
			break;
		}
		wait32(&ME->irq, seen, -1);
	}
	store(&ME->want_lock, 0);
	add(&S->waiters, -1);
	ME->n_lock_wait++;
	locked(1);
	ME->t_lock += xnu_smp_now() - t0;
}

static void
unlock_raw(void)
{
#if XNU_SMP_HOLD
	smp_u64 t = xnu_smp_now();
	ME->t_hold += t - ME->t_acq;
	S->pad[0] = (smp_u32)t; S->pad[1] = (smp_u32)(t >> 32);
#endif
	store(&S->lock, 0);
	if (load(&S->waiters) == 0) {
		return;
	}
	for (smp_u32 i = 1; i < S->ncpus; i++) {
		smp_u32 c = (self + i) % S->ncpus;
		if (load(&CPU(c)->want_lock)) {
			xnu_smp_raise(c, XNU_SMP_KICK);
			return;
		}
	}
}

EXPORT void
xnu_smp_unlock(void)
{
	if (!S->unchecked && load(&S->lock) != 1 + self) {
		xnu_smp_fail("xnu_smp_unlock: not the holder", self, load(&S->lock));
	}
	for (smp_u32 i = 0; i < S->ctx_count; i++) {
		ME->ctx[i] = *(smp_u64 *)(unsigned long)S->ctx_addr[i];
	}
	fuzz_point();
	unlock_raw();
}

/*
 * The kernel spins for another CPU (a lock holder that yielded, an IPI's answer). If someone wants the lock, hand it
 * over and wait until it has been taken; else give the others a moment to come (a CPU in user code that was sent an IPI).
 */
EXPORT void
xnu_smp_spin_yield(void)
{
	smp_u32 gen = S->lock_gen;

	ME->n_yield++;
	if (S->ncpus <= 1) {
		return;
	}
	xnu_smp_unlock();
	if (load(&S->waiters)) {
		add(&S->pad[2], 1);
		for (smp_u32 i = 0; i < 20 && load(&S->lock_gen) == gen; i++) {
			wait32(&S->lock_gen, gen, 20000);
		}
		add(&S->pad[2], -1);
	} else {
		wait32(&S->waiters, 0, 20000);
	}
	xnu_smp_lock();
}

/* ---- idle ---------------------------------------------------------------------- */

EXPORT smp_u32
xnu_smp_idle(long long timeout_ns)
{
	smp_u32 seen = load(&ME->irq) & ~XNU_SMP_KICK;

	if (seen & XNU_SMP_FOR_KERNEL) {
		return seen;
	}
	ME->n_idle++;
	smp_u64 t0 = xnu_smp_now();
	store(&ME->idle, 1);
	xnu_smp_unlock();
	for (;;) {
		seen = load(&ME->irq);
		if (seen & (XNU_SMP_KICK | XNU_SMP_RPC)) {
			answer_unlocked(seen);
			continue;
		}
		if (seen & XNU_SMP_STOP) {
			xnu_smp_stopped();
		}
		if (seen & XNU_SMP_FOR_KERNEL) {
			break;
		}
		if (load(&ME->deadline) == 0) {
			break;                          /* the clock was jumped past it (xnu_smp_clock_jump) */
		}
		/* FLUSH: this CPU is not in user code, so nobody waits for it; it flushes before it goes back there */
		if (wait32(&ME->irq, seen, timeout_ns) == 2) {
			break;                          /* the timer */
		}
	}
	store(&ME->idle, 0);
	ME->t_idle += xnu_smp_now() - t0;
	xnu_smp_lock();
	return load(&ME->irq) & ~XNU_SMP_KICK;
}

/*
 * Under the lock, so nobody can become runnable meanwhile: idle CPUs are woken by a holder of the lock (an IPI), by the
 * host (a device bit) or by their timer.
 */
EXPORT smp_u32
xnu_smp_all_idle(smp_u64 now)
{
	if (load(&ME->irq) & XNU_SMP_FOR_KERNEL) {
		return 0;
	}
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		struct xnu_smp_cpu *p = CPU(c);
		if (c == self || !load(&p->online)) {
			continue;
		}
		if (!load(&p->idle) || (load(&p->irq) & XNU_SMP_FOR_KERNEL) || load(&p->deadline) <= now) {
			return 0;
		}
	}
	return 1;
}

EXPORT smp_u64
xnu_smp_min_deadline(void)
{
	smp_u64 m = ~0ULL;
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		smp_u64 d = load(&CPU(c)->deadline);
		if (load(&CPU(c)->online) && d < m) {
			m = d;
		}
	}
	return m;
}

EXPORT void
xnu_smp_clock_jump(smp_u64 ticks)
{
	smp_u64 m = xnu_smp_min_deadline();

	add(&S->skew, ticks);
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		struct xnu_smp_cpu *p = CPU(c);
		if (c != self && load(&p->online) && load(&p->deadline) == m && m != ~0ULL) {
			store(&p->deadline, 0);         /* "past": it looks at its timer again under the lock */
			or_(&p->irq, XNU_SMP_KICK);
			notify(&p->irq);
		}
	}
}

/* ---- user code and shootdowns ---------------------------------------------------- */

/*
 * The window. in_user is 1 from before the first translation kw_run may use until it has returned. A shootdown writes
 * flush_req, then reads in_user; a CPU that opens its window writes in_user, then reads flush_req (all seq_cst): so
 * either the shootdown sees the window and waits, or the window's opener sees the request and flushes first.
 */
/*
 * The shootdowns asked of this CPU since it last answered: their ranges, or everything when there were more than the ring
 * holds. A requester writes its range before it counts its request; a slot is written again only XNU_SMP_RING requests
 * later, so if the count has not gone that far after the ranges were read, they were whole.
 */
static void
answer_flush(void)
{
	smp_u32 req = load(&ME->flush_req), ack = ME->flush_ack;

	and_(&ME->irq, ~XNU_SMP_FLUSH);
	if (req == ack) {
		return;
	}
	if (req - ack <= XNU_SMP_RING) {
		for (smp_u32 r = ack + 1; r != req + 1; r++) {
#if XNU_SMP_KERNEL
			xnu_smp_flush_range_pgd(ring_root[self][r % XNU_SMP_RING],
			    ME->ring[r % XNU_SMP_RING].start, ME->ring[r % XNU_SMP_RING].end);
#else
			xnu_smp_flush_range(ME->ring[r % XNU_SMP_RING].start, ME->ring[r % XNU_SMP_RING].end);
#endif
		}
	}
	if (load(&ME->flush_req) - ack > XNU_SMP_RING) {
		xnu_smp_flush_all();
		ME->n_flush_all++;
	}
	ME->n_flush_done++;
	store(&ME->flush_ack, req);
	if (load(&ME->pad0)) {
		notify(&ME->flush_ack);
	}
}

static smp_u32
open_window(void)
{
	smp_u32 seen;

	if (load(&ME->irq) & XNU_SMP_STOP) {
		xnu_smp_stopped();
	}
	store(&ME->in_user, 1);
	fuzz_point();
	if (load(&ME->flush_req) != ME->flush_ack && S->fault != 3) {
		answer_flush();
	}
	seen = load(&ME->irq);
	if (seen & XNU_SMP_FOR_KERNEL) {
		store(&ME->in_user, 0);
		return seen & XNU_SMP_FOR_KERNEL;
	}
	return 0;
}

EXPORT smp_u32
xnu_smp_user_enter(void)
{
	smp_u32 k = load(&ME->irq) & XNU_SMP_FOR_KERNEL;

	if (k) {
		return k;
	}
	xnu_smp_unlock();
	k = open_window();
	if (k) {
		xnu_smp_lock();
	}
	return k;
}

EXPORT smp_u32
xnu_smp_user_exit(void)
{
	smp_u32 seen = load(&ME->irq);

	if (load(&ME->flush_req) != ME->flush_ack || (seen & XNU_SMP_FLUSH)) {
		answer_flush();
	}
	store(&ME->in_user, 0);
	if (seen & (XNU_SMP_KICK | XNU_SMP_RPC)) {
		answer_unlocked(seen);
	}
	return load(&ME->irq) & XNU_SMP_FOR_KERNEL;
}

EXPORT smp_u32
xnu_smp_user_reenter(void)
{
	return open_window();
}

EXPORT void
xnu_smp_set_root(smp_u64 root)
{
	/* With ASID-tagged TLBs, kw_set_pgd keeps cached translations: drain any pending shootdowns first. */
	if (load(&ME->flush_req) != ME->flush_ack) {
		answer_flush();
	}
	if (root != 0 && cached_roots[self].count <= XNU_SMP_CACHED_ROOTS) {
		int found = 0;
		for (smp_u32 i = 0; i < cached_roots[self].count; i++) {
			if (cached_roots[self].roots[i] == root) {
				found = 1;
				break;
			}
		}
		if (!found) {
			if (cached_roots[self].count < XNU_SMP_CACHED_ROOTS) {
				cached_roots[self].roots[cached_roots[self].count++] = root;
			} else {
				cached_roots[self].count = XNU_SMP_CACHED_ROOTS + 1;
			}
		}
	}
	store(&ME->root, root);
}

EXPORT void
xnu_smp_shootdown(smp_u64 root, smp_u64 start, smp_u64 end)
{
	smp_u32 asked = 0, mine[XNU_SMP_MAX_CPUS];

	if (!S->unchecked && load(&S->lock) != 1 + self) {
		xnu_smp_fail("xnu_smp_shootdown: without the kernel lock", self, load(&S->lock));
	}
	if (S->fault == 1) {
		return;
	}
	fuzz_point();
	fence();        /* the page-table stores before this, as everyone sees them */
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		struct xnu_smp_cpu *p = CPU(c);
		if (c == self || !load(&p->online)) {
			continue;
		}
		int active = (root == 0 || load(&p->root) == root);
		if (!active && !cpu_has_cached_root(c, root)) {
			continue;
		}
		/* the only requester is this CPU (the lock), so req moves only here */
		mine[c] = p->flush_req + 1;
		ring_root[c][mine[c] % XNU_SMP_RING] = root;
		p->ring[mine[c] % XNU_SMP_RING].start = start;
		p->ring[mine[c] % XNU_SMP_RING].end = end;
		store(&p->flush_req, mine[c]);
		if (active) {
			asked |= 1u << c;
			if (load(&p->in_user)) {
				or_(&p->irq, XNU_SMP_FLUSH);    /* kwemu polls the word; nobody blocks on it in user code */
			}
		}
		ME->n_flush_sent++;
	}
	for (smp_u32 c = 0; c < S->ncpus; c++) {
		struct xnu_smp_cpu *p = CPU(c);
		if (!(asked & (1u << c)) || S->fault == 2) {
			continue;
		}
		for (smp_u32 n = 0; load(&p->in_user) && load(&p->flush_ack) != mine[c]; n++) {
			smp_u32 *busy = (smp_u32 *)load(&p->jit_busy);
			if (n == 0) {
				ME->n_flush_wait++;
				or_(&p->irq, XNU_SMP_FLUSH);    /* it opened its window after the look above */
			}
			if (busy != 0 && load(&busy[0])) {
				/* it compiles (kw_emu.h): no guest code until it has flushed everything */
				store(&busy[1], 1);
				if (load(&busy[0])) {
					break;
				}
			}
			if (load(&ME->irq) & XNU_SMP_STOP) {
				xnu_smp_stopped();
			}
			if (n > 2000) {
				store(&p->pad0, 1);
				if (load(&p->in_user) && load(&p->flush_ack) != mine[c]) {
					wait32(&p->flush_ack, mine[c] - 1, 50000);
				}
				store(&p->pad0, 0);
			}
		}
	}
}
