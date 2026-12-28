/*
 * xnu-wasm machine layer: the physical map.
 *
 * Memory model (docs/machine-layer.md, "Memory"):
 *
 *  - A physical address is a wasm linear-memory address. DRAM is
 *    [gPhysBase, avail_end); every page there has a vm_page.
 *  - The kernel has no MMU. Below wasm_kva_base (image, DRAM) a kernel
 *    address is its own physical address. Above it lies the kernel map's
 *    dynamic range: wasm memory too, but what XNU maps there are DRAM pages.
 *    Since the kernel can only reach a page's bytes at one address, a page
 *    mapped into the kernel *moves*: pmap_enter() copies it from wherever it
 *    lives (its "home") to the kernel VA, and pmap_remove() copies it back.
 *    phystokv() follows the home, so physical access (bcopy_phys, copypv,
 *    the VM's zero/copy page) always sees the live bytes.
 *  - User address spaces are page tables in the CPU emulator's format
 *    (kwemu: RISC-V Sv48 layout, 4 KiB granule, see unkernel's kw_emu.h);
 *    a 16 KiB XNU page is 4 PTEs. PTEs hold the page's home, so a page that
 *    is mapped by the kernel and a process at once is the same bytes for
 *    both; when a home moves, the page's user PTEs are rewritten (pv list).
 *
 *  - The shared region (dyld shared cache) is a nested pmap whose level-1
 *    tables (1 GiB each) the tasks' level-2 entries point at (pmap_nest);
 *    see "nesting" below.
 *
 *  - A kernel access never faults. Kernel VA whose pages were not entered is
 *    plain linear memory that no object knows of; whoever maps memory in the
 *    kernel lazily takes the faults itself (patches/xnu 0020, 0109).
 *
 * Limits for now: a page cannot be mapped at two kernel VAs at once (panics;
 * refused where IOKit maps a task's memory, xnu_wasm_kernel_alias_fails()),
 * ref/mod bits are conservative (mapped = referenced, writable mapping =
 * modified).
 */
#include <kern/kern_types.h>
#include <kern/ledger.h>
#include <kern/locks.h>
#include <kern/misc_protos.h>
#include <kern/simple_lock.h>
#include <kern/thread.h>
#include <kern/zalloc.h>
#include <kern/zalloc_internal.h>
#include <mach/vm_param.h>
#include <vm/pmap.h>
#include <vm/vm_kern.h>
#include <vm/vm_map.h>
#include <vm/vm_object_internal.h>
#include <vm/vm_page_internal.h>
#include <arm/cpu_data_internal.h>
#include <arm/pmap.h>
#include <arm/pmap_public.h>
#include <arm64/proc_reg.h>
#include <machine/cpu_capabilities.h>
#include <kern/task.h>
#include <string.h>
#include <ptrauth.h>

/* Variables arm/pmap/pmap.c defines (this file replaces it); without them
 * the stub linker's zero-filled defaults would stand in (nx_enabled = 0). */
int nx_enabled = 1;             /* enable no-execute protection */
int allow_data_exec = 0;        /* no apps may execute data */
int allow_stack_exec = 0;       /* no apps may execute from the stack */
const unsigned int arm_hardware_page_size = ARM_PGBYTES;

extern void xnu_wasm_log(const char *fmt, ...) __printflike(1, 2);
#if defined(XNU_WASM_BASE_121)
extern struct ledger_template task_ledger_template;   /* xnu-12377.121: a static template */
#else
extern ledger_template_t task_ledger_template;
#endif

/* the CPU emulator's TLB and address space (wasm_user.c: kw_flush_tlb_range_gen / kw_set_pgd_gen / kw_bank_gen) */
#define WASM_PMAP_FL_LOG 8
struct wasm_pmap_fl {
	uint64_t s[WASM_PMAP_FL_LOG];
	uint64_t e[WASM_PMAP_FL_LOG];
};
extern void xnu_wasm_user_tlb_flush_gen(uint64_t root, uint64_t start, uint64_t end, uint64_t new_gen);
extern void xnu_wasm_user_set_root_gen(uint64_t root, uint64_t gen, const struct wasm_pmap_fl *fl,
    uint64_t sh_start, uint64_t sh_end, uint64_t sh_root);
/*
 * The validation epoch's kernel half (docs/validation-epoch.md; wasm_user.c; kwemu's kw_code_changed). kwemu trusts
 * a translated function again, without comparing its words, while nothing that can change code has happened; its own
 * flushes reach only the CPUs whose loaded address space is the pmap's, so the pmap says so itself, AFTER it wrote
 * the page table, whenever an executable user mapping goes away or changes: removed, made non-executable, replaced
 * by another page, moved, nested or unnested; and when the kernel writes into a page mapped executable
 * (xnu_wasm_user_ptr). Data mappings do not call it: that is what keeps it rare.
 */
extern void xnu_wasm_code_changed(void);
extern void xnu_wasm_shared_code_changed(void);
extern void xnu_wasm_user_code_written(void);
static inline void
pmap_code_changed(pmap_t pmap)
{
	if (pmap->type == PMAP_TYPE_NESTED) {
		xnu_wasm_shared_code_changed();
	} else {
		xnu_wasm_code_changed();
	}
}

/* Unique per-pmap 32-bit ID in upper 32 bits of pmap->reserved2, monotonic flush sequence in lower 32 bits.
 * Two distinct pmaps (even reusing the same physical root page) never share the upper 32 bits. */
static uint32_t wasm_pmap_id_alloc = 0;
static inline uint64_t
pmap_new_id_gen(void)
{
	uint64_t id = __atomic_add_fetch(&wasm_pmap_id_alloc, 1, __ATOMIC_RELAXED);
	return (id << 32) | 1ULL;
}

/* ---- globals the machine-independent VM and arm code expect ------------- */

pmap_paddr_t avail_start;
pmap_paddr_t avail_end;
pmap_paddr_t vm_first_phys;
pmap_paddr_t vm_last_phys;
ppnum_t      pmap_first_pnum;

struct pmap         kernel_pmap_store;
const pmap_t        kernel_pmap = &kernel_pmap_store;
struct vm_object    pmap_object_store;          /* kdp walks it; holds nothing here */

uint64_t pmap_query_page_info_retries;
uint32_t pmap_asid_flushes, pmap_asid_hits, pmap_asid_misses;
uint64_t pmap_speculation_restrictions;

/* ---- layout ------------------------------------------------------------- */

static vm_offset_t wasm_kva_base;       /* start of the kernel map's dynamic range */
static vm_offset_t wasm_kva_boot_end;   /* end of what was mapped there before kmem_init */
static bool        wasm_kmem_up;
static uint32_t   *wasm_kmap;           /* KVA page -> ppnum (0: none) */
/* kern.wasm_wired */
static uint64_t wasm_n_pt, wasm_n_pt_free, wasm_n_pv, wasm_n_kmap, wasm_n_domap, wasm_n_domap_peak;
#define PG_DOMAP     0x80000000u        /* wasm_pgmeta.refmod: entered by IOGeneralMemoryDescriptor::doMap's wiring */
#define PG_EXEC_EVER 0x40000000u        /* wasm_pgmeta.refmod: frame was mapped executable; notify kwemu before overwriting */
static unsigned    wasm_kmap_pages;

struct wasm_pv {
	struct wasm_pv *next;
	pmap_t          pmap;
	vm_map_offset_t va;
};

struct wasm_pgmeta {
	vm_offset_t     home;   /* where the bytes are; 0: at the page's own address */
	vm_offset_t     kva;    /* kernel mapping in the dynamic range, or 0 */
	struct wasm_pv *pv;     /* user mappings */
	uint32_t        refmod;
	uint32_t        cacheattr;
};

static struct wasm_pgmeta *wasm_pg;    /* indexed by pn - wasm_pg_first */
static ppnum_t wasm_pg_first, wasm_pg_count;

static ZONE_DEFINE_TYPE(wasm_pv_zone, "pmap pv", struct wasm_pv, ZC_NOENCRYPT);
static ZONE_DEFINE_TYPE(wasm_pmap_zone, "pmap", struct pmap, ZC_ZFREE_CLEARMEM);
static ZONE_DEFINE_TYPE(wasm_fl_zone, "pmap fl", struct wasm_pmap_fl, ZC_ZFREE_CLEARMEM);

static SIMPLE_LOCK_DECLARE(wasm_pmap_lock, 0);
#define PMAP_LOCK()   simple_lock(&wasm_pmap_lock, LCK_GRP_NULL)
#define PMAP_UNLOCK() simple_unlock(&wasm_pmap_lock)

static inline struct wasm_pgmeta *
pgmeta(ppnum_t pn)
{
	if (pn - wasm_pg_first < wasm_pg_count) {
		return &wasm_pg[pn - wasm_pg_first];
	}
	return NULL;
}

static inline vm_offset_t
page_home(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	return (m && m->home) ? m->home : (vm_offset_t)ptoa(pn);
}

/*
 * A physical page whose bytes may have been validated by kwemu's AOT/JIT
 * validation epoch (PG_EXEC_EVER) is about to be modified or mapped writable:
 * bump kwemu's global validation epoch once and clear PG_EXEC_EVER.
 */
static inline void
pg_note_write(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m && (m->refmod & PG_EXEC_EVER)) {
		m->refmod &= ~PG_EXEC_EVER;
		xnu_wasm_code_changed();
	}
}

void xnu_wasm_pmap_note_write_pn(ppnum_t pn);
void
xnu_wasm_pmap_note_write_pn(ppnum_t pn)
{
	pg_note_write(pn);
}

/* Grow linear memory so [0, end) exists (the kernel map is sparse). */
static void
wasm_memory_cover(vm_offset_t end)
{
	vm_offset_t have = (vm_offset_t)__builtin_wasm_memory_size(0) << 16;
	if (end <= have) {
		return;
	}
	vm_offset_t want = (end + (64ULL << 20) - 1) & ~((64ULL << 20) - 1);   /* 64 MiB steps */
	if (want > (vm_offset_t)VM_MAX_KERNEL_ADDRESS + 1) {
		want = (vm_offset_t)VM_MAX_KERNEL_ADDRESS + 1;
	}
	if ((long)__builtin_wasm_memory_grow(0, (want - have) >> 16) < 0) {
		panic("xnu-wasm: pmap: cannot grow linear memory to 0x%lx", want);
	}
}

/* ---- bootstrap ---------------------------------------------------------- */

static vm_offset_t
boot_alloc(vm_offset_t *cursor, vm_size_t size)
{
	vm_offset_t p = round_page(*cursor);
	*cursor = p + round_page(size);
	bzero((void *)p, round_page(size));
	return p;
}

void
wasm_pmap_bootstrap(vm_offset_t free_start, vm_offset_t phys_end)
{
	vm_offset_t cursor = free_start;

	simple_lock_init(&wasm_pmap_lock, 0);

	/*
	 * All of the kernel's VA exists from here on (untouched it costs nothing). Kernel memory that no page
	 * was entered at is used too (pageable buffers only the kernel touches): past the end of linear
	 * memory that was a wasm trap, whenever nothing near the top had been mapped yet.
	 */
	wasm_memory_cover((vm_offset_t)VM_MAX_KERNEL_ADDRESS + 1);

	wasm_kva_base = (phys_end + (64ULL << 20) - 1) & ~((64ULL << 20) - 1);
	wasm_kmap_pages = (unsigned)(((vm_offset_t)VM_MAX_KERNEL_ADDRESS + 1 - wasm_kva_base) >> PAGE_SHIFT);
	wasm_kmap = (uint32_t *)boot_alloc(&cursor, wasm_kmap_pages * sizeof(uint32_t));

	wasm_pg_first = (ppnum_t)atop(gPhysBase);
	wasm_pg_count = (ppnum_t)atop(phys_end - gPhysBase);
	wasm_pg = (struct wasm_pgmeta *)boot_alloc(&cursor, wasm_pg_count * sizeof(struct wasm_pgmeta));

	avail_start = round_page(cursor);
	avail_end = trunc_page(phys_end);
	vm_first_phys = gPhysBase;
	vm_last_phys = avail_end;
	pmap_first_pnum = (ppnum_t)atop(gPhysBase);

	kernel_pmap_store.tte = NULL;
	kernel_pmap_store.ttep = 0;
	kernel_pmap_store.min = VM_MIN_KERNEL_ADDRESS;
	kernel_pmap_store.max = VM_MAX_KERNEL_ADDRESS;
	os_atomic_init(&kernel_pmap_store.ref_count, 1);
	kernel_pmap_store.nested_pmap = NULL;
	kernel_pmap_store.hw_asid = 0;
	kernel_pmap_store.sw_asid = 0;
	kernel_pmap_store.type = PMAP_TYPE_KERNEL;

	xnu_wasm_log("xnu-wasm: pmap: %u managed pages, free [0x%llx, 0x%llx), kernel map dynamic range from 0x%lx\n",
	    wasm_pg_count, (unsigned long long)avail_start, (unsigned long long)avail_end, wasm_kva_base);
}

void
pmap_virtual_space(vm_offset_t *startp, vm_offset_t *endp)
{
	*startp = wasm_kva_base;
	*endp = trunc_page((vm_offset_t)VM_MAX_KERNEL_ADDRESS);
}

/* Regions kmem_init() must reserve: the image + DRAM, and boot-time steals. */
boolean_t
pmap_virtual_region(unsigned int region_select, vm_map_offset_t *startp, vm_map_size_t *size)
{
	wasm_kmem_up = true;
	switch (region_select) {
	case 0:
		*startp = VM_MIN_KERNEL_ADDRESS;
		*size = wasm_kva_base - VM_MIN_KERNEL_ADDRESS;
		return TRUE;
	case 1:
		if (wasm_kva_boot_end > wasm_kva_base) {
			*startp = wasm_kva_base;
			*size = round_page(wasm_kva_boot_end) - wasm_kva_base;
			return TRUE;
		}
		return FALSE;
	default:
		return FALSE;
	}
}

boolean_t
pmap_next_page(ppnum_t *pnum)
{
	if (avail_start < avail_end) {
		*pnum = (ppnum_t)atop(avail_start);
		avail_start += PAGE_SIZE;
		return TRUE;
	}
	return FALSE;
}

boolean_t
pmap_next_page_hi(ppnum_t *pnum, __unused boolean_t might_free)
{
	return pmap_next_page(pnum);
}

uint_t
pmap_free_pages(void)
{
	return (uint_t)atop(avail_end - avail_start);
}

uint_t
pmap_free_pages_span(void)
{
	return (uint_t)atop(avail_end - gPhysBase);
}

boolean_t
pmap_valid_page(ppnum_t pn)
{
	return pgmeta(pn) != NULL;
}

boolean_t
pmap_valid_address(pmap_paddr_t addr)
{
	return pgmeta((ppnum_t)atop(addr)) != NULL;
}

boolean_t
pmap_has_managed_page(ppnum_t first, ppnum_t last)
{
	return pgmeta(first) != NULL || pgmeta(last) != NULL ||
	       (first < wasm_pg_first && last >= wasm_pg_first + wasm_pg_count);
}

boolean_t
pmap_bootloader_page(__unused ppnum_t pn)
{
	return FALSE;
}

uint64_t
pmap_release_pages_fast(void)
{
	return 0;
}

void
pmap_init(void)
{
	xnu_wasm_log("xnu-wasm: pmap_init\n");
}

void
pmap_cpu_data_init(void)
{
}

void
pmap_map_globals(void)
{
}

/* ---- physical <-> kernel virtual ------------------------------------------ */

vm_map_address_t
phystokv(pmap_paddr_t pa)
{
	return page_home((ppnum_t)atop(pa)) | (pa & PAGE_MASK);
}

vm_map_address_t
phystokv_range(pmap_paddr_t pa, vm_size_t *max_len)
{
	vm_size_t in_page = PAGE_SIZE - (pa & PAGE_MASK);
	if (*max_len > in_page) {
		*max_len = in_page;
	}
	return phystokv(pa);
}

pmap_paddr_t
kvtophys(vm_offset_t va)
{
	if (va >= wasm_kva_base && va <= VM_MAX_KERNEL_ADDRESS) {
		ppnum_t pn = wasm_kmap[(va - wasm_kva_base) >> PAGE_SHIFT];
		return pn ? (ptoa(pn) | (va & PAGE_MASK)) : 0;
	}
	return va;
}

pmap_paddr_t
kvtophys_nofail(vm_offset_t va)
{
	pmap_paddr_t pa = kvtophys(va);
	if (pa == 0) {
		panic("kvtophys_nofail(0x%lx): not mapped", va);
	}
	return pa;
}

vm_offset_t
ml_static_vtop(vm_offset_t va)
{
	return va;
}

/* ---- user page tables (kwemu: Sv48 layout, 4 KiB granule) ------------------ */

#define SV_V   0x01ULL
#define SV_R   0x02ULL
#define SV_W   0x04ULL
#define SV_X   0x08ULL
#define SV_U   0x10ULL
#define SV_G   0x20ULL
#define SV_A   0x40ULL
#define SV_D   0x80ULL
#define SV_PPN_SHIFT   10
#define SV_SUBPAGES    (PAGE_SIZE >> 12)

static inline uint64_t *
sv_next(uint64_t pte)
{
	return (uint64_t *)(uintptr_t)((pte >> SV_PPN_SHIFT) << 12);
}

#if XNU_WASM_SMP
extern void xnu_smp_pte_fence(void);
#endif

/*
 * Every entry that points somewhere (a leaf or a table) is made here, just before it is stored. With several CPUs a fence
 * comes first: another CPU's kwemu walks the tables without the kernel lock, and wasm's plain stores (ARM's on the host)
 * may become visible out of order, so it could see the entry before the page's bytes or the new table's zeros. With the
 * fence, everything this CPU wrote before (and everything it saw under the lock) is visible before the entry; the reader
 * needs no fence of its own because its data address comes from the entry it loaded (an address dependency).
 */
static inline uint64_t
sv_make_raw(uint64_t addr, uint64_t bits)
{
	return ((addr >> 12) << SV_PPN_SHIFT) | bits;
}

static inline uint64_t
sv_make(uint64_t addr, uint64_t bits)
{
#if XNU_WASM_SMP
	xnu_smp_pte_fence();
#endif
	return sv_make_raw(addr, bits);
}

/* 4 KiB page-table pages, carved from 16 KiB vm_pages that the pmap keeps */
static uint64_t *wasm_pt_free;

static void
pt_put(uint64_t *t)
{
	*t = (uint64_t)(uintptr_t)wasm_pt_free;
	wasm_pt_free = t;
	wasm_n_pt_free++;
}

static uint64_t *
pt_alloc(void)
{
	if (wasm_pt_free == NULL) {
		vm_page_t m;
		while ((m = vm_page_grab()) == VM_PAGE_NULL) {
			VM_PAGE_WAIT();
		}
		vm_page_lockspin_queues();
		vm_page_wire(m, VM_KERN_MEMORY_PTE, TRUE);
		vm_page_unlock_queues();
		uint8_t *p = (uint8_t *)phystokv(ptoa(VM_PAGE_GET_PHYS_PAGE(m)));
		for (unsigned i = 0; i < SV_SUBPAGES; i++) {
			pt_put((uint64_t *)(void *)(p + (i << 12)));
		}
		wasm_n_pt++;
	}
	uint64_t *t = wasm_pt_free;
	wasm_pt_free = (uint64_t *)(uintptr_t)*t;
	wasm_n_pt_free--;
	bzero(t, 4096);
	return t;
}

/* Leaf PTE for user va, allocating tables on the way if `alloc`. */
static uint64_t *
sv_walk(pmap_t pmap, vm_map_offset_t va, bool alloc)
{
	uint64_t *t = (uint64_t *)pmap->tte;
	for (int level = 3; level > 0; level--) {
		uint64_t *e = &t[(va >> (12 + 9 * level)) & 511];
		if (!(*e & SV_V)) {
			if (!alloc) {
				return NULL;
			}
			PMAP_UNLOCK();
			uint64_t *n = pt_alloc();
			PMAP_LOCK();
			if (!(*e & SV_V)) {
				*e = sv_make((uint64_t)(uintptr_t)n, SV_V);
			} else {
				pt_put(n);   /* lost a race: give it back */
			}
		}
		t = sv_next(*e);
	}
	return &t[(va >> 12) & 511];
}

/*
 * First address >= va that can have a user mapping: va itself when its leaf
 * table exists, else the end of the absent subtree. Range loops (remove,
 * protect, resident count) use it so that pmap_destroy's pmap_remove of the
 * whole map (47 bits of user VA with XNU_PLATFORM_MacOSX) costs per table,
 * not per page.
 */
static vm_map_offset_t
sv_next_mapped(pmap_t pmap, vm_map_offset_t va)
{
	uint64_t *t = (uint64_t *)pmap->tte;
	for (int level = 3; level > 0; level--) {
		uint64_t e = t[(va >> (12 + 9 * level)) & 511];
		if (!(e & SV_V)) {
			vm_map_offset_t span = 1ULL << (12 + 9 * level);
			return (va & ~(span - 1)) + span;
		}
		t = sv_next(e);
	}
	return va;
}

extern void xnu_wasm_user_tlb_flush_current(uint64_t start, uint64_t end);

/* kern.wasm_flush: flushes by where they come from: calls, and those where no valid translation changed */
enum { FL_ENTER, FL_ENTER_X, FL_REMOVE, FL_PROTECT, FL_PAGE_REMOVE, FL_PAGE_PROTECT, FL_REFMOD, FL_RETARGET, FL_NEST, FL_UNNEST, FL_SITES };
uint64_t xnu_wasm_fl_calls[FL_SITES], xnu_wasm_fl_unchanged[FL_SITES], xnu_wasm_fl_loaded[FL_SITES], xnu_wasm_fl_pages[FL_SITES];
extern bool xnu_wasm_user_root_loaded(uint64_t root);
static void
fl_count(unsigned site, pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e, bool changed)
{
	xnu_wasm_fl_calls[site]++;
	xnu_wasm_fl_unchanged[site] += !changed;
	xnu_wasm_fl_loaded[site] += pmap->type == PMAP_TYPE_NESTED || xnu_wasm_user_root_loaded((uint64_t)pmap->ttep);
	xnu_wasm_fl_pages[site] += (e - s) >> PAGE_SHIFT;
}

static void
user_flush(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e)
{
	if (pmap->type == PMAP_TYPE_NESTED) {
		/* its tables are part of whichever task runs: flush all banks on all CPUs */
		xnu_wasm_user_tlb_flush_current(s, e);
		return;
	}
	uint64_t cur = pmap->reserved2;
	uint32_t seq = (uint32_t)cur;
	struct wasm_pmap_fl *fl = (struct wasm_pmap_fl *)pmap->reserved0;
	uint64_t gen;
	if (fl != NULL && e > s && (e - s) <= (256ULL * 1024) && seq < 0xfffffff0u) {
		seq += 1;
		fl->s[seq & (WASM_PMAP_FL_LOG - 1)] = s;
		fl->e[seq & (WASM_PMAP_FL_LOG - 1)] = e;
		gen = (cur & 0xffffffff00000000ULL) | (uint64_t)seq;
	} else if (seq < 0xffffff00u) {
		/* Large range or no log: jump past WASM_PMAP_FL_LOG so inactive banks clear cleanly on switch-back. */
		gen = (cur & 0xffffffff00000000ULL) | (uint64_t)(seq + WASM_PMAP_FL_LOG + 1);
	} else {
		gen = pmap_new_id_gen();
	}
	pmap->reserved2 = gen;
	xnu_wasm_user_tlb_flush_gen((uint64_t)pmap->ttep, s, e, gen);
}

static uint64_t
sv_prot_bits(vm_prot_t prot)
{
	uint64_t b = SV_V | SV_U | SV_A;
	if (prot & VM_PROT_READ) {
		b |= SV_R;
	}
	if (prot & VM_PROT_WRITE) {
		b |= SV_R | SV_W | SV_D;
	}
	if (prot & VM_PROT_EXECUTE) {
		b |= SV_X;
	}
	return b;
}

/*
 * A 16 KiB XNU page is always 4 contiguous 4 KiB entries (pte[0..3]) in one
 * Sv48 leaf table (512 entries = 128 XNU pages): walk once and issue one SMP fence.
 */
static void
user_write_ptes_at(uint64_t *pte, vm_offset_t home, uint64_t bits)
{
#if XNU_WASM_SMP
	xnu_smp_pte_fence();
#endif
	for (unsigned i = 0; i < SV_SUBPAGES; i++) {
		pte[i] = sv_make_raw(home + (i << 12), bits);
	}
}

#if XNU_WASM_SMP
#define SV_MOVING 0x100ULL      /* (a software bit) invalid while its page moves */

/*
 * Break before make: before a page's bytes move, no CPU may have a translation to the old place. The entries go invalid
 * and every CPU that could use them has flushed when this returns (a CPU that faults meanwhile waits for the kernel lock).
 * pv_retarget() makes them valid again.
 */
static void
pv_break(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	for (struct wasm_pv *pv = m->pv; pv; pv = pv->next) {
		bool was_x = false;
		uint64_t *pte = sv_walk(pv->pmap, pv->va, false);
		if (pte) {
			for (unsigned i = 0; i < SV_SUBPAGES; i++) {
				uint64_t e = pte[i];
				if (e & SV_V) {
					was_x |= (e & SV_X) != 0;
					pte[i] = (e & ~SV_V) | SV_MOVING;
				}
			}
		}
		if (was_x) {
			pmap_code_changed(pv->pmap);   /* the page's bytes move once this returns */
		}
		user_flush(pv->pmap, pv->va, pv->va + PAGE_SIZE);
	}
}
#endif

/* Point every user mapping of pn at its current home. */
static void
pv_retarget(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	vm_offset_t home = page_home(pn);
	for (struct wasm_pv *pv = m->pv; pv; pv = pv->next) {
		bool was = false;
#if !XNU_WASM_SMP
		bool was_x = false;
#endif
		uint64_t *pte = sv_walk(pv->pmap, pv->va, false);
		if (pte) {
#if XNU_WASM_SMP
			xnu_smp_pte_fence();
			for (unsigned i = 0; i < SV_SUBPAGES; i++) {
				uint64_t e = pte[i];
				if (e & (SV_V | SV_MOVING)) {
					pte[i] = sv_make_raw(home + (i << 12), (e & 0x3ff & ~SV_MOVING) | SV_V);
					was = true;
				}
			}
#else
			for (unsigned i = 0; i < SV_SUBPAGES; i++) {
				uint64_t e = pte[i];
				if (e & SV_V) {
					uint64_t to = sv_make_raw(home + (i << 12), e & 0x3ff);
					if (e != to) {
						was = true;
						was_x |= (e & SV_X) != 0;
						pte[i] = to;
					}
				}
			}
#endif
		}
		fl_count(FL_RETARGET, pv->pmap, pv->va, pv->va + PAGE_SIZE, was);
#if !XNU_WASM_SMP       /* pv_break() has flushed, and an invalid entry is not cached */
		if (was_x) {
			pmap_code_changed(pv->pmap);
		}
		if (was) {
			user_flush(pv->pmap, pv->va, pv->va + PAGE_SIZE);
		}
#endif
	}
}

static void
pv_add(ppnum_t pn, pmap_t pmap, vm_map_offset_t va)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m == NULL) {
		return;
	}
	PMAP_UNLOCK();
	struct wasm_pv *pv = zalloc_flags(wasm_pv_zone, Z_WAITOK | Z_NOFAIL);
	PMAP_LOCK();
	pv->pmap = pmap;
	pv->va = va;
	pv->next = m->pv;
	m->pv = pv;
	wasm_n_pv++;
}

static void
pv_remove(ppnum_t pn, pmap_t pmap, vm_map_offset_t va)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m == NULL) {
		return;
	}
	for (struct wasm_pv **pp = &m->pv; *pp; pp = &(*pp)->next) {
		if ((*pp)->pmap == pmap && (*pp)->va == va) {
			struct wasm_pv *pv = *pp;
			*pp = pv->next;
			wasm_n_pv--;
			PMAP_UNLOCK();
			zfree(wasm_pv_zone, pv);
			PMAP_LOCK();
			return;
		}
	}
}

/* physical page behind a linear address that a user PTE holds */
static ppnum_t
home_to_pn(vm_offset_t addr)
{
	return (ppnum_t)atop(kvtophys(addr));
}

/* returns 0 if unmapped, 1 if data-only removed, 2 if an executable subpage was removed */
static int
user_remove_page_ex(pmap_t pmap, vm_map_offset_t va)
{
	uint64_t *pte = sv_walk(pmap, va, false);
	if (pte == NULL || !(*pte & SV_V)) {
		return 0;
	}
	ppnum_t pn = home_to_pn((vm_offset_t)((*pte >> SV_PPN_SHIFT) << 12));
	bool had_x = false;
	for (unsigned i = 0; i < SV_SUBPAGES; i++) {
		had_x |= (pte[i] & (SV_V | SV_X)) == (SV_V | SV_X);
		pte[i] = 0;
	}
	if (had_x) {
		if (pmap->type == PMAP_TYPE_USER && pmap->nested_pmap != PMAP_NULL &&
		    va >= pmap->nested_region_addr && va < pmap->reserved3) {
			pmap->reserved3 = va;
			xnu_wasm_shared_code_changed();
		}
		pmap_code_changed(pmap);   /* before pv_remove(): the page may be freed and mapped again as soon as the lock is let go */
	}
	pv_remove(pn, pmap, va);
	return had_x ? 2 : 1;
}

static bool
user_remove_page(pmap_t pmap, vm_map_offset_t va)
{
	return user_remove_page_ex(pmap, va) != 0;
}

/* ---- kernel mappings ------------------------------------------------------ */

static void
kernel_unmap_page(vm_offset_t va)
{
	uint32_t *slot = &wasm_kmap[(va - wasm_kva_base) >> PAGE_SHIFT];
	ppnum_t pn = *slot;
	if (pn == 0) {
		return;
	}
	*slot = 0;
	wasm_n_kmap--;
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m && m->kva == va) {
		if (m->refmod & PG_DOMAP) {
			m->refmod &= ~PG_DOMAP;
			wasm_n_domap--;
		}
		/* the page goes home: its bytes back to its own address */
#if XNU_WASM_SMP
		pv_break(pn);
#endif
		memmove((void *)ptoa(pn), (void *)va, PAGE_SIZE);
		m->home = 0;
		m->kva = 0;
		pv_retarget(pn);
	}
}

/*
 * IOKit maps a user task's memory in the kernel (IOGeneralMemoryDescriptor::
 * doMap): a page of it can be the kernel's already (a user mapping of a
 * kernel buffer). That is refused, by this thread, rather than a panic.
 */
static thread_t wasm_alias_fails_thread;
extern void xnu_wasm_kernel_alias_fails(bool on);
extern void xnu_wasm_kva_zero(vm_offset_t va, vm_size_t size);

void
xnu_wasm_kernel_alias_fails(bool on)
{
	wasm_alias_fails_thread = on ? current_thread() : THREAD_NULL;
}

/* kernel addresses without a page behind them: zeros */
void
xnu_wasm_kva_zero(vm_offset_t va, vm_size_t size)
{
	wasm_memory_cover(va + size);
	memset((void *)va, 0, size);
}

static kern_return_t
kernel_enter(vm_offset_t va, ppnum_t pn)
{
	if (va < wasm_kva_base) {
		/* static memory: a kernel address is its own physical address */
		if (ptoa(pn) != va) {
			panic("xnu-wasm: pmap_enter(kernel, 0x%lx, pn 0x%x): below the dynamic range, va != pa",
			    va, pn);
		}
		return KERN_SUCCESS;
	}
	if (va > VM_MAX_KERNEL_ADDRESS) {
		return KERN_INVALID_ADDRESS;
	}
	wasm_memory_cover(va + PAGE_SIZE);
	if (!wasm_kmem_up && va + PAGE_SIZE > wasm_kva_boot_end) {
		wasm_kva_boot_end = va + PAGE_SIZE;
	}

	uint32_t *slot = &wasm_kmap[(va - wasm_kva_base) >> PAGE_SHIFT];
	if (*slot == pn) {
		return KERN_SUCCESS;
	}
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m && m->kva && wasm_alias_fails_thread == current_thread()) {
		return KERN_NOT_SUPPORTED;
	}
	kernel_unmap_page(va);

	if (m == NULL) {
		panic("xnu-wasm: pmap_enter(kernel, 0x%lx, pn 0x%x): unmanaged page in the dynamic range",
		    va, pn);
	}
	if (m->kva) {
		panic("xnu-wasm: pn 0x%x mapped at two kernel addresses (0x%lx, 0x%lx): no MMU to alias them",
		    pn, m->kva, va);
	}
#if XNU_WASM_SMP
	pv_break(pn);
#endif
	memmove((void *)va, (void *)page_home(pn), PAGE_SIZE);
	m->home = va;
	m->kva = va;
	*slot = pn;
	wasm_n_kmap++;
	if (wasm_alias_fails_thread == current_thread()) {
		m->refmod |= PG_DOMAP;
		if (++wasm_n_domap > wasm_n_domap_peak) {
			wasm_n_domap_peak = wasm_n_domap;
		}
	}
	pv_retarget(pn);
	return KERN_SUCCESS;
}

/* ---- pmap objects ---------------------------------------------------------- */

pmap_t
pmap_create_options(ledger_t ledger, __unused vm_map_size_t size, unsigned int flags)
{
	pmap_t p = zalloc_flags(wasm_pmap_zone, Z_WAITOK | Z_ZERO | Z_NOFAIL);
	PMAP_LOCK();
	uint64_t *root = NULL;
	PMAP_UNLOCK();
	root = pt_alloc();
	p->tte = (tt_entry_t *)root;
	p->ttep = (pmap_paddr_t)(uintptr_t)root;
	p->min = MACH_VM_MIN_ADDRESS;
	p->is_64bit = (flags & PMAP_CREATE_64BIT) != 0;      /* vm_map_fork() makes the child's as this one */
	p->max = p->is_64bit ? MACH_VM_MAX_ADDRESS : VM_MAX_ADDRESS;
	p->ledger = ledger;
	if (ledger) {
		ledger_reference(ledger);
	}
	os_atomic_init(&p->ref_count, 1);
	p->type = (flags & PMAP_CREATE_NESTED) ? PMAP_TYPE_NESTED : PMAP_TYPE_USER;
	p->reserved0 = (p->type == PMAP_TYPE_USER) ? zalloc_flags(wasm_fl_zone, Z_WAITOK | Z_ZERO | Z_NOFAIL) : NULL;
	p->reserved2 = pmap_new_id_gen();
	return p;
}

void
pmap_reference(pmap_t pmap)
{
	if (pmap != PMAP_NULL && pmap != kernel_pmap) {
		os_atomic_inc(&pmap->ref_count, relaxed);
	}
}

static void
pt_free_tree(uint64_t *t, int level)
{
	if (level > 0) {
		for (int i = 0; i < 512; i++) {
			if (t[i] & SV_V) {
				pt_free_tree(sv_next(t[i]), level - 1);
			}
		}
	}
	pt_put(t);
}

void
pmap_destroy(pmap_t pmap)
{
	if (pmap == PMAP_NULL || pmap == kernel_pmap) {
		return;
	}
	if (os_atomic_dec(&pmap->ref_count, relaxed) > 0) {
		return;
	}
	if (pmap->nested_pmap) {
		/* drop the shared tables first: removing or freeing them is the subordinate's business */
		pmap_unnest(pmap, pmap->nested_region_addr, pmap->nested_region_size);
	}
	/* all of it, whatever pmap->max says: the commpage is past the end of a map made without PMAP_CREATE_64BIT */
	pmap_remove(pmap, MACH_VM_MIN_ADDRESS, MACH_VM_MAX_ADDRESS);
	pmap->reserved2 = pmap_new_id_gen();
	if (pmap->reserved0 != NULL) {
		zfree(wasm_fl_zone, pmap->reserved0);
		pmap->reserved0 = NULL;
	}
	PMAP_LOCK();
	pt_free_tree((uint64_t *)pmap->tte, 3);
	PMAP_UNLOCK();
	if (pmap->ledger) {
		ledger_dereference(pmap->ledger);
	}
	zfree(wasm_pmap_zone, pmap);
}

void
pmap_require(__unused pmap_t pmap)
{
}

static inline void
pmap_set_root_for(pmap_t pmap)
{
	uint64_t sh_start = 0, sh_end = 0, sh_root = 0;
	if (pmap->nested_pmap != PMAP_NULL && pmap->reserved3 > (uint64_t)pmap->nested_region_addr) {
		sh_start = (uint64_t)pmap->nested_region_addr;
		sh_end = pmap->reserved3;
		sh_root = (uint64_t)pmap->nested_pmap->ttep;
	}
	xnu_wasm_user_set_root_gen((uint64_t)pmap->ttep, pmap->reserved2, (const struct wasm_pmap_fl *)pmap->reserved0,
	    sh_start, sh_end, sh_root);
}

/* machine_switch_context(): the CPU now runs a thread of another address space */
void
pmap_switch(pmap_t pmap, __unused thread_t thread)
{
	if (pmap != kernel_pmap) {
		pmap_set_root_for(pmap);
	}
}

/* vm_map_switch(), swap_task_map(): the thread now uses `map` */
void
pmap_switch_user(thread_t th, vm_map_t map)
{
	pmap_t pmap = map->pmap;
	th->map = map;
	if (pmap != kernel_pmap) {
		pmap_set_root_for(pmap);
	}
}

/* ---- enter / remove / protect ------------------------------------------- */

kern_return_t
pmap_enter_options_addr(pmap_t pmap, vm_map_offset_t v, pmap_paddr_t pa, vm_prot_t prot,
    __unused vm_prot_t fault_type, unsigned int flags, __unused boolean_t wired,
    __unused unsigned int options, __unused void *arg, __unused pmap_mapping_type_t mapping_type)
{
	ppnum_t pn = (ppnum_t)atop(pa);
	kern_return_t kr = KERN_SUCCESS;

	v = trunc_page(v);
	PMAP_LOCK();
	if (pmap == kernel_pmap) {
		kr = kernel_enter((vm_offset_t)v, pn);
		/*
		 * No MMU tracks the kernel's accesses: a page it maps writable counts
		 * as modified. (Without this, a page the kernel alone wrote, such as
		 * the shared region's fd==-1 page that dyld's dynamic config is
		 * copied into, looked clean to the pageout daemon, which freed it
		 * under memory pressure: dyld "mapped cache does not contain dynamic
		 * config data", malloc traps in several daemons at once, launchd's
		 * exit panic in multi-user.)
		 */
		struct wasm_pgmeta *km = (kr == KERN_SUCCESS) ? pgmeta(pn) : NULL;
		if (km) {
			if (prot & VM_PROT_WRITE) {
				pg_note_write(pn);
			}
			km->refmod |= VM_MEM_REFERENCED | ((prot & VM_PROT_WRITE) ? VM_MEM_MODIFIED : 0);
		}
	} else {
		uint64_t *pte = sv_walk(pmap, v, true);
		ppnum_t old = (*pte & SV_V) ? home_to_pn((vm_offset_t)((*pte >> SV_PPN_SHIFT) << 12)) : 0;
		bool had_x = (prot & VM_PROT_EXECUTE) != 0;
		if (old != pn) {
			if (old) {
				had_x |= user_remove_page_ex(pmap, v) == 2;
			}
			pv_add(pn, pmap, v);
			pte = sv_walk(pmap, v, true);
		}
		vm_offset_t home = page_home(pn);
		uint64_t bits = sv_prot_bits(prot);
		bool fl_changed = false, x_lost = false;
		for (unsigned i = 0; i < SV_SUBPAGES; i++) {
			uint64_t cur = pte[i];
			uint64_t want = sv_make_raw(home + (i << 12), bits);
			if ((cur & SV_V) && cur != want) {
				fl_changed = true;
				had_x |= (cur & SV_X) != 0;
			}
			x_lost |= (cur & SV_V) && (cur & SV_X) && !(prot & VM_PROT_EXECUTE);   /* (a replaced page: user_remove_page() above said so) */
		}
		user_write_ptes_at(pte, home, bits);
		if (pmap->type == PMAP_TYPE_USER && pmap->nested_pmap != PMAP_NULL &&
		    v >= pmap->nested_region_addr && v < pmap->reserved3 &&
		    ((prot & VM_PROT_EXECUTE) || x_lost)) {
			pmap->reserved3 = v;
			xnu_wasm_shared_code_changed();
		}
		if (x_lost) {
			pmap_code_changed(pmap);
		}
		struct wasm_pgmeta *m = pgmeta(pn);
		if (m) {
			if (prot & VM_PROT_WRITE) {
				pg_note_write(pn);
			}
			m->refmod |= VM_MEM_REFERENCED | ((prot & VM_PROT_WRITE) ? VM_MEM_MODIFIED : 0)
			    | ((prot & VM_PROT_EXECUTE) ? PG_EXEC_EVER : 0);
		}
		fl_count((prot & VM_PROT_EXECUTE) ? FL_ENTER_X : FL_ENTER, pmap, v, v + PAGE_SIZE, fl_changed);
		/* an entry that was invalid is in no CPU's TLB (kwemu keeps no negative ones); executable: decoded code may be trusted */
		if (fl_changed || (old != 0 && old != pn) || (prot & VM_PROT_EXECUTE)) {
			user_flush(pmap, v, v + PAGE_SIZE);
		}
		(void)had_x;
	}
	(void)flags;
	PMAP_UNLOCK();
	return kr;
}

kern_return_t
pmap_enter_options(pmap_t pmap, vm_map_offset_t v, ppnum_t pn, vm_prot_t prot, vm_prot_t fault_type,
    unsigned int flags, boolean_t wired, unsigned int options, void *arg, pmap_mapping_type_t mapping_type)
{
	return pmap_enter_options_addr(pmap, v, ptoa(pn), prot, fault_type, flags, wired, options, arg, mapping_type);
}

kern_return_t
pmap_enter(pmap_t pmap, vm_map_offset_t v, ppnum_t pn, vm_prot_t prot, vm_prot_t fault_type,
    unsigned int flags, boolean_t wired, pmap_mapping_type_t mapping_type)
{
	return pmap_enter_options_addr(pmap, v, ptoa(pn), prot, fault_type, flags, wired, 0, NULL, mapping_type);
}

void
pmap_remove_options(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e, __unused int options)
{
	s = trunc_page(s);
	PMAP_LOCK();
	if (pmap == kernel_pmap) {
		if (s < wasm_kva_base) {
			s = wasm_kva_base;
		}
		if (e > (vm_map_offset_t)VM_MAX_KERNEL_ADDRESS + 1) {
			e = (vm_map_offset_t)VM_MAX_KERNEL_ADDRESS + 1;
		}
		for (vm_map_offset_t va = s; va < e; va += PAGE_SIZE) {
			kernel_unmap_page((vm_offset_t)va);
		}
	} else {
		int rem = 0;
		for (vm_map_offset_t va = s; va < e;) {
			vm_map_offset_t n = sv_next_mapped(pmap, va);
			if (n != va) {
				va = trunc_page(n);   /* table spans are page multiples */
				continue;
			}
			int r = user_remove_page_ex(pmap, va);
			if (r > rem) {
				rem = r;
			}
			va += PAGE_SIZE;
		}
		fl_count(FL_REMOVE, pmap, s, e, rem != 0);
		if (rem != 0) {
			user_flush(pmap, s, e);
		}
	}
	PMAP_UNLOCK();
}

void
pmap_remove(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e)
{
	pmap_remove_options(pmap, s, e, 0);
}

void
pmap_protect_options(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e, vm_prot_t prot,
    __unused unsigned int options, __unused void *arg)
{
	if ((prot & (VM_PROT_READ | VM_PROT_EXECUTE)) == 0) {
		/* as arm's pmap: no access = removal, the kernel's mappings too */
		pmap_remove(pmap, s, e);
		return;
	}
	if (pmap == kernel_pmap) {
		return;   /* no kernel protection without an MMU */
	}
	bool fl_changed = false, x_dropped = false;
	PMAP_LOCK();
	for (vm_map_offset_t va = trunc_page(s); va < e;) {
		vm_map_offset_t n = sv_next_mapped(pmap, va);
		if (n != va) {
			va = n;
			continue;
		}
		uint64_t *pte = sv_walk(pmap, va, false);
		unsigned sub = (va + PAGE_SIZE <= e && (va & PAGE_MASK) == 0) ? SV_SUBPAGES : 1;
		if (pte) {
			for (unsigned i = 0; i < sub; i++) {
				uint64_t cur = pte[i];
				if (cur & SV_V) {
					uint64_t keep = cur & ~(SV_W | SV_X | SV_D);
					if ((prot & VM_PROT_WRITE) && (cur & SV_W)) {
						keep |= SV_W | SV_D;
					}
					if ((prot & VM_PROT_EXECUTE) && (cur & SV_X)) {
						keep |= SV_X;
					}
					if (cur != keep) {
						fl_changed = true;
						if ((cur & SV_X) && !(keep & SV_X)) {
							x_dropped = true;
						}
						pte[i] = keep;
					}
				}
			}
		}
		va += (vm_map_offset_t)sub << 12;
	}
	if (x_dropped) {
		if (pmap->type == PMAP_TYPE_USER && pmap->nested_pmap != PMAP_NULL &&
		    s < pmap->reserved3 && e > pmap->nested_region_addr) {
			pmap->reserved3 = (s > pmap->nested_region_addr) ? s : pmap->nested_region_addr;
			xnu_wasm_shared_code_changed();
		}
		pmap_code_changed(pmap);
	}
	fl_count(FL_PROTECT, pmap, s, e, fl_changed);
	if (fl_changed) {
		user_flush(pmap, s, e);
	}
	PMAP_UNLOCK();
}

void
pmap_protect(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e, vm_prot_t prot)
{
	pmap_protect_options(pmap, s, e, prot, 0, NULL);
}

void
pmap_page_protect_options(ppnum_t pn, vm_prot_t prot, __unused unsigned int options, __unused void *arg)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m == NULL) {
		return;
	}
	PMAP_LOCK();
	if ((prot & (VM_PROT_READ | VM_PROT_EXECUTE)) == 0) {
		while (m->pv) {
			pmap_t p = m->pv->pmap;
			vm_map_offset_t va = m->pv->va;
			int rem = user_remove_page_ex(p, va);
			fl_count(FL_PAGE_REMOVE, p, va, va + PAGE_SIZE, rem != 0);
			if (rem != 0) {
				user_flush(p, va, va + PAGE_SIZE);
			}
		}
		if (m->kva) {
			kernel_unmap_page(m->kva);
		}
	} else if ((prot & VM_PROT_WRITE) == 0) {
		for (struct wasm_pv *pv = m->pv; pv; pv = pv->next) {
			bool was = false;
			uint64_t *pte = sv_walk(pv->pmap, pv->va, false);
			if (pte) {
				for (unsigned i = 0; i < SV_SUBPAGES; i++) {
					if ((pte[i] & SV_V) && (pte[i] & (SV_W | SV_D))) {
						was = true;
						pte[i] &= ~(SV_W | SV_D);
					}
				}
			}
			fl_count(FL_PAGE_PROTECT, pv->pmap, pv->va, pv->va + PAGE_SIZE, was);
			if (was) {
				user_flush(pv->pmap, pv->va, pv->va + PAGE_SIZE);
			}
		}
	}
	PMAP_UNLOCK();
}

void
pmap_page_protect(ppnum_t pn, vm_prot_t prot)
{
	pmap_page_protect_options(pn, prot, 0, NULL);
}

unsigned int
pmap_disconnect_options(ppnum_t pn, unsigned int options, void *arg)
{
	pmap_page_protect_options(pn, VM_PROT_NONE, options, arg);
	return pmap_get_refmod(pn);
}

unsigned int
pmap_disconnect(ppnum_t pn)
{
	return pmap_disconnect_options(pn, 0, NULL);
}

ppnum_t
pmap_find_phys(pmap_t pmap, addr64_t va)
{
	if (pmap == kernel_pmap) {
		return (ppnum_t)atop(kvtophys((vm_offset_t)va));
	}
	uint64_t *pte = sv_walk(pmap, va, false);
	if (pte == NULL || !(*pte & SV_V)) {
		return 0;
	}
	return home_to_pn((vm_offset_t)((*pte >> SV_PPN_SHIFT) << 12));
}

/*
 * wasm_copyio.c: the linear-memory address behind user va (within its 4 KiB
 * granule) if the mapping allows the access, else NULL (the caller faults it
 * in with vm_fault() and retries).
 */
void *
xnu_wasm_user_ptr(pmap_t pmap, vm_map_offset_t va, bool write)
{
	uint64_t *pte = sv_walk(pmap, va, false);
	if (pte == NULL) {
		return NULL;
	}
	uint64_t e = *pte;
	if (!(e & SV_V) || !(e & SV_U) || !(e & (write ? SV_W : SV_R))) {
		return NULL;
	}
	if (write && (e & SV_X)) {
		if (pmap->type == PMAP_TYPE_NESTED || (pmap->nested_pmap != PMAP_NULL && va >= pmap->nested_region_addr && va < pmap->reserved3)) {
			xnu_wasm_shared_code_changed();
		}
		xnu_wasm_user_code_written();   /* the caller stores after this: noted again where user mode is entered */
	}
	return (void *)(uintptr_t)(((e >> SV_PPN_SHIFT) << 12) | (va & 0xfff));
}

#if XNU_WASM_SMP
bool xnu_wasm_user_exec_ok(pmap_t pmap, vm_map_offset_t va);
bool
xnu_wasm_user_exec_ok(pmap_t pmap, vm_map_offset_t va)
{
	uint64_t *pte = sv_walk(pmap, va, false);
	return pte != NULL && (*pte & (SV_V | SV_U | SV_X)) == (SV_V | SV_U | SV_X);
}
#endif

ppnum_t
pmap_find_phys_nofault(pmap_t pmap, addr64_t va)
{
	return pmap_find_phys(pmap, va);
}

void
pmap_change_wiring(__unused pmap_t pmap, __unused vm_map_offset_t va, __unused boolean_t wired)
{
}

mach_vm_size_t
pmap_query_resident(pmap_t pmap, vm_map_offset_t s, vm_map_offset_t e, mach_vm_size_t *compressed_bytes_p)
{
	mach_vm_size_t n = 0;
	if (compressed_bytes_p) {
		*compressed_bytes_p = 0;
	}
	for (vm_map_offset_t va = trunc_page(s); va < e; va += PAGE_SIZE) {
		if (pmap != kernel_pmap) {
			vm_map_offset_t n = sv_next_mapped(pmap, va);
			if (n != va) {
				va = n - PAGE_SIZE;
				continue;
			}
		}
		if (pmap_find_phys(pmap, va)) {
			n += PAGE_SIZE;
		}
	}
	return n;
}

kern_return_t
pmap_query_page_info(pmap_t pmap, vm_map_offset_t va, int *disp)
{
	*disp = pmap_find_phys(pmap, va) ? PMAP_QUERY_PAGE_PRESENT : 0;
	return KERN_SUCCESS;
}

/* ---- physical page contents and attributes --------------------------------- */

void
pmap_zero_page(ppnum_t pn)
{
	pg_note_write(pn);
	bzero((void *)phystokv(ptoa(pn)), PAGE_SIZE);
}

void
pmap_zero_page_with_options(ppnum_t pn, __unused int options)
{
	pmap_zero_page(pn);
}

void
pmap_zero_part_page(ppnum_t pn, vm_offset_t offset, vm_size_t len)
{
	pg_note_write(pn);
	bzero((void *)(phystokv(ptoa(pn)) + offset), len);
}

void
pmap_copy_page(ppnum_t src, ppnum_t dst, __unused int options)
{
	pg_note_write(dst);
	memmove((void *)phystokv(ptoa(dst)), (void *)phystokv(ptoa(src)), PAGE_SIZE);
}

void
pmap_copy_part_page(ppnum_t src, vm_offset_t src_offset, ppnum_t dst, vm_offset_t dst_offset, vm_size_t len)
{
	pg_note_write(dst);
	memmove((void *)(phystokv(ptoa(dst)) + dst_offset), (void *)(phystokv(ptoa(src)) + src_offset), len);
}

unsigned int
pmap_get_refmod(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	return m ? (m->refmod & (VM_MEM_REFERENCED | VM_MEM_MODIFIED)) : 0;
}

void
pmap_clear_refmod_options(ppnum_t pn, unsigned int mask, __unused unsigned int options, __unused void *arg)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m) {
		PMAP_LOCK();
		m->refmod &= ~mask;
		/* still mapped writable in the kernel: a write may come without a fault */
		if ((mask & VM_MEM_MODIFIED) && m->kva) {
			m->refmod |= VM_MEM_MODIFIED;
		}
		/*
		 * kwemu does not set dirty bits: write-protect the user mappings, as
		 * arm's pmap does, so the next write faults and pmap_enter marks the
		 * page modified again (else that write is lost if the page is then
		 * paged out as clean).
		 */
		if (mask & VM_MEM_MODIFIED) {
			for (struct wasm_pv *pv = m->pv; pv; pv = pv->next) {
				bool hit = false;
				uint64_t *pte = sv_walk(pv->pmap, pv->va, false);
				if (pte) {
					for (unsigned i = 0; i < SV_SUBPAGES; i++) {
						if ((pte[i] & SV_V) && (pte[i] & SV_W)) {
							pte[i] &= ~(SV_W | SV_D);
							hit = true;
						}
					}
				}
				if (hit) {
					fl_count(FL_REFMOD, pv->pmap, pv->va, pv->va + PAGE_SIZE, true);
					user_flush(pv->pmap, pv->va, pv->va + PAGE_SIZE);
				}
			}
		}
		PMAP_UNLOCK();
	}
}

void
pmap_clear_refmod(ppnum_t pn, unsigned int mask)
{
	pmap_clear_refmod_options(pn, mask, 0, NULL);
}

bool
pmap_clear_refmod_range_options(__unused pmap_t pmap, __unused vm_map_address_t start, __unused vm_map_address_t end,
    __unused unsigned int mask, __unused unsigned int options)
{
	return false;   /* caller falls back to per-page clears */
}

/* memdev (ramdisk) writes through physical addresses and says so here */
void
mapping_set_mod(ppnum_t pn)
{
	pg_note_write(pn);
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m) {
		m->refmod |= VM_MEM_MODIFIED;
	}
}

void
pmap_clear_modify(ppnum_t pn)
{
	pmap_clear_refmod(pn, VM_MEM_MODIFIED);
}

void
pmap_clear_reference(ppnum_t pn)
{
	pmap_clear_refmod(pn, VM_MEM_REFERENCED);
}

boolean_t
pmap_is_modified(ppnum_t pn)
{
	return (pmap_get_refmod(pn) & VM_MEM_MODIFIED) != 0;
}

boolean_t
pmap_is_referenced(ppnum_t pn)
{
	return (pmap_get_refmod(pn) & VM_MEM_REFERENCED) != 0;
}

void
pmap_set_noencrypt(__unused ppnum_t pn)
{
}

void
pmap_clear_noencrypt(__unused ppnum_t pn)
{
}

boolean_t
pmap_is_noencrypt(__unused ppnum_t pn)
{
	return FALSE;
}

void
pmap_lock_phys_page(__unused ppnum_t pn)
{
	PMAP_LOCK();
}

void
pmap_unlock_phys_page(__unused ppnum_t pn)
{
	PMAP_UNLOCK();
}

unsigned int
pmap_cache_attributes(ppnum_t pn)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	return m ? (m->cacheattr ? m->cacheattr : VM_WIMG_DEFAULT) : VM_WIMG_IO;
}

void
pmap_set_cache_attributes(ppnum_t pn, unsigned int cacheattr)
{
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m) {
		m->cacheattr = cacheattr;
	}
}

void
pmap_batch_set_cache_attributes(__unused const unified_page_list_t *list, __unused unsigned int cacheattr)
{
}

kern_return_t
pmap_attribute_cache_sync(__unused ppnum_t pn, __unused vm_size_t size,
    __unused vm_machine_attribute_t attribute, __unused vm_machine_attribute_val_t *value)
{
	return KERN_SUCCESS;
}

void
pmap_sync_page_data_phys(__unused ppnum_t pn)
{
}

void
pmap_sync_page_attributes_phys(__unused ppnum_t pn)
{
}

/*
 * A page going back to the free list (vm_page_free_prepare_object): arm's
 * pmap panics if it is still mapped. Here a kernel mapping left behind would
 * make the page's next kernel_enter() at another address a "two kernel
 * addresses" panic: drop it (once logged, with a backtrace, to find the path).
 */
__attribute__((import_module("xnu_host"), import_name("backtrace")))
extern void xnu_host_backtrace(void);
void
pmap_recycle_page(ppnum_t pn)
{
	pg_note_write(pn);
	struct wasm_pgmeta *m = pgmeta(pn);
	if (m == NULL || m->kva == 0) {
		return;
	}
	static int reported;
	if (reported++ < 3) {
		xnu_wasm_log("xnu-wasm: pmap: pn 0x%x freed while mapped at kernel 0x%lx\n", pn, m->kva);
		xnu_host_backtrace();
	}
	PMAP_LOCK();
	vm_offset_t va = m->kva;
	if (wasm_kmap[(va - wasm_kva_base) >> PAGE_SHIFT] == pn) {
		kernel_unmap_page(va);
	} else {
		if (m->refmod & PG_DOMAP) {
			m->refmod &= ~PG_DOMAP;
			wasm_n_domap--;
		}
		m->home = 0;
		m->kva = 0;
	}
	PMAP_UNLOCK();
}

/* kern.wasm_wired: page-table pages (16 KiB) and free 4 KiB tables in them, pv entries, pages in the kernel map's dynamic
 * range, of those the ones IOGeneralMemoryDescriptor::doMap() wired (now, at most) */
extern void xnu_wasm_pmap_counts(uint64_t out[6]);
void
xnu_wasm_pmap_counts(uint64_t out[6])
{
	out[0] = wasm_n_pt;
	out[1] = wasm_n_pt_free;
	out[2] = wasm_n_pv;
	out[3] = wasm_n_kmap;
	out[4] = wasm_n_domap;
	out[5] = wasm_n_domap_peak;
}

bool
pmap_is_page_restricted(__unused ppnum_t pn)
{
	return false;
}

/* the compressor works on pages through their kernel address */
void *
pmap_map_compressor_page(ppnum_t pn)
{
	return (void *)phystokv(ptoa(pn));
}

void
pmap_unmap_compressor_page(__unused ppnum_t pn, __unused void *kva)
{
}

/* ---- kernel block mappings (device memory, boot-time ranges) ---------------- */

vm_map_address_t
pmap_map(vm_map_address_t va, vm_offset_t sa, vm_offset_t ea, vm_prot_t prot, __unused unsigned int flags)
{
	for (vm_offset_t pa = sa; pa < ea; pa += PAGE_SIZE, va += PAGE_SIZE) {
		pmap_enter(kernel_pmap, va, (ppnum_t)atop(pa), prot, VM_PROT_NONE, 0, TRUE, PMAP_MAPPING_TYPE_INFER);
	}
	return va;
}

vm_map_address_t
pmap_map_bd_with_options(__unused vm_map_address_t va, vm_offset_t sa, __unused vm_offset_t ea,
    __unused vm_prot_t prot, __unused int32_t options)
{
	/* "device" memory has no MMIO behind it here: hand back the physical address */
	return sa;
}

vm_map_address_t
pmap_map_bd(vm_map_address_t va, vm_offset_t sa, vm_offset_t ea, vm_prot_t prot)
{
	return pmap_map_bd_with_options(va, sa, ea, prot, 0);
}

vm_map_address_t
pmap_map_high_window_bd(vm_offset_t pa, __unused vm_size_t len, __unused vm_prot_t prot)
{
	return pa;
}

kern_return_t
pmap_map_block_addr(pmap_t pmap, addr64_t va, pmap_paddr_t pa, uint32_t size, vm_prot_t prot,
    __unused int attr, __unused unsigned int flags)
{
	for (uint32_t i = 0; i < size; i++) {
		kern_return_t kr = pmap_enter_options_addr(pmap, va + ptoa(i), pa + ptoa(i), prot, VM_PROT_NONE,
		    0, TRUE, 0, NULL, PMAP_MAPPING_TYPE_INFER);
		if (kr != KERN_SUCCESS) {
			return kr;
		}
	}
	return KERN_SUCCESS;
}

kern_return_t
pmap_map_block(pmap_t pmap, addr64_t va, ppnum_t pa, uint32_t size, vm_prot_t prot, int attr, unsigned int flags)
{
	return pmap_map_block_addr(pmap, va, ptoa(pa), size, prot, attr, flags);
}

/* ---- address-space policy ------------------------------------------------- */

vm_map_offset_t
pmap_max_offset(boolean_t is64, __unused unsigned int option)
{
	return is64 ? (vm_map_offset_t)MACH_VM_MAX_ADDRESS : (vm_map_offset_t)VM_MAX_ADDRESS;
}

uint32_t
pmap_user_va_bits(__unused pmap_t pmap)
{
	return 48;   /* kwemu: user virtual addresses below 2^48 */
}

uint32_t
pmap_kernel_va_bits(void)
{
	return VM_KERNEL_POINTER_SIGNIFICANT_BITS;
}

uint64_t
pmap_shared_region_size_min(__unused pmap_t pmap)
{
	return 0x0000000002000000ULL;   /* arm64's twig size; the shared region is aligned to it */
}

boolean_t
pmap_adjust_unnest_parameters(__unused pmap_t p, __unused vm_map_offset_t *s, __unused vm_map_offset_t *e)
{
	return FALSE;
}

void
pmap_advise_pagezero_range(__unused pmap_t p, __unused uint64_t a)
{
}

/*
 * Nesting (the shared region). Sv48 level-2 entries span 1 GiB and macOS's
 * shared region (SHARED_REGION_BASE_ARM64 0x180000000, 1 GiB-aligned) is
 * whole GiBs, so pmap_nest points the task's level-2 entries at the nested
 * pmap's level-1 tables: what vm_fault enters into the nested pmap (the
 * submap's) shows up in every task at once. XNU unnests in twigs (32 MiB,
 * pmap_shared_region_size_min) when part of the region becomes private:
 * the task then gets its own level-1 table for that GiB, whose entries
 * outside the unnested range still point at the nested pmap's leaf tables
 * (all 512 preallocated, so none appears later that the copy would miss).
 * An entry of the task is shared exactly when it equals the nested pmap's.
 */
#define SV_GIB (1ULL << 30)
#define SV_LEAF_SPAN (1ULL << 21)

/* the table that va's level-`level` entry is in, allocating the tables above */
static uint64_t *
sv_table(pmap_t pmap, vm_map_offset_t va, int level)
{
	uint64_t *t = (uint64_t *)pmap->tte;
	for (int l = 3; l > level; l--) {
		uint64_t *e = &t[(va >> (12 + 9 * l)) & 511];
		if (!(*e & SV_V)) {
			PMAP_UNLOCK();
			uint64_t *n = pt_alloc();
			PMAP_LOCK();
			if (!(*e & SV_V)) {
				*e = sv_make((uint64_t)(uintptr_t)n, SV_V);
			} else {
				pt_put(n);
			}
		}
		t = sv_next(*e);
	}
	return t;
}

#define SV_IDX(va, level) (((va) >> (12 + 9 * (level))) & 511)

/* *e points at a table: allocate one when it does not yet (PMAP_LOCK held) */
static uint64_t *
sv_ensure(uint64_t *e)
{
	if (!(*e & SV_V)) {
		PMAP_UNLOCK();
		uint64_t *n = pt_alloc();
		PMAP_LOCK();
		if (!(*e & SV_V)) {
			*e = sv_make((uint64_t)(uintptr_t)n, SV_V);
		} else {
			pt_put(n);
		}
	}
	return sv_next(*e);
}

/*
 * Whole GiBs share the nested pmap's level-1 table; a partial GiB (vm_map_fork
 * nests what is still nested after earlier unnests, in 32 MiB twigs) gets a
 * private level-1 table pointing at the nested pmap's leaf tables, all of
 * which exist for that GiB (so none can appear later that the copy misses).
 */
kern_return_t
pmap_nest(pmap_t grand, pmap_t subord, addr64_t vstart, uint64_t size)
{
	if ((vstart | size) & (SV_LEAF_SPAN - 1)) {
		panic("xnu-wasm: pmap_nest(0x%llx, 0x%llx): not 2 MiB-aligned", (unsigned long long)vstart, (unsigned long long)size);
	}
	if (grand->nested_pmap && grand->nested_pmap != subord) {
		panic("xnu-wasm: pmap_nest: %p already nests %p", grand, grand->nested_pmap);
	}
	addr64_t end = vstart + size;
	PMAP_LOCK();
	for (addr64_t gib = vstart & ~(SV_GIB - 1); gib < end; gib += SV_GIB) {
		addr64_t cs = MAX(vstart, gib), ce = MIN(end, gib + SV_GIB);
		uint64_t *se = &sv_table(subord, gib, 2)[SV_IDX(gib, 2)];
		uint64_t *sl1 = sv_ensure(se);
		uint64_t *ge = &sv_table(grand, gib, 2)[SV_IDX(gib, 2)];
		if (cs == gib && ce == gib + SV_GIB && (!(*ge & SV_V) || *ge == *se)) {
			*ge = *se;    /* the whole GiB */
			continue;
		}
		for (unsigned i = 0; i < 512; i++) {
			sv_ensure(&sl1[i]);   /* every leaf table of a split GiB */
		}
		if (*ge == *se) {
			continue;     /* already shared whole */
		}
		uint64_t *gl1 = sv_ensure(ge);
		for (addr64_t va = cs; va < ce; va += SV_LEAF_SPAN) {
			unsigned i = SV_IDX(va, 1);
			if ((gl1[i] & SV_V) && gl1[i] != sl1[i]) {
				panic("xnu-wasm: pmap_nest: task %p has its own mappings at 0x%llx", grand, (unsigned long long)va);
			}
			gl1[i] = sl1[i];
		}
	}
	if (!grand->nested_pmap) {
		grand->nested_pmap = subord;
		grand->nested_region_addr = vstart;
		grand->nested_region_size = size;
		grand->reserved3 = end;
	} else {
		if (vstart == grand->reserved3) {
			grand->reserved3 = end;
		}
		addr64_t s0 = MIN(grand->nested_region_addr, vstart);
		addr64_t e0 = MAX(grand->nested_region_addr + grand->nested_region_size, end);
		grand->nested_region_addr = s0;
		grand->nested_region_size = e0 - s0;
	}
	PMAP_UNLOCK();
	fl_count(FL_NEST, grand, vstart, end, true);
	xnu_wasm_code_changed();
	user_flush(grand, vstart, end);
	return KERN_SUCCESS;
}

kern_return_t
pmap_unnest_options(pmap_t grand, addr64_t vaddr, uint64_t size, __unused unsigned int option)
{
	pmap_t subord = grand->nested_pmap;
	if (subord == PMAP_NULL || size == 0) {
		return KERN_SUCCESS;
	}
	addr64_t s = MAX(vaddr, grand->nested_region_addr);
	addr64_t e = MIN(vaddr + size, grand->nested_region_addr + grand->nested_region_size);
	PMAP_LOCK();
	for (addr64_t gib = s & ~(SV_GIB - 1); gib < e; gib += SV_GIB) {
		uint64_t *st = sv_table(subord, gib, 2), *gt = sv_table(grand, gib, 2);
		uint64_t *se = &st[SV_IDX(gib, 2)], *ge = &gt[SV_IDX(gib, 2)];
		addr64_t cs = MAX(s, gib), ce = MIN(e, gib + SV_GIB);
		if (!(*se & SV_V) || !(*ge & SV_V)) {
			continue;
		}
		if (cs == gib && ce == gib + SV_GIB) {
			if (*ge == *se) {
				if (cs < grand->reserved3) {
					grand->reserved3 = cs;
				}
				*ge = 0;      /* the whole GiB was shared */
				continue;
			}
		} else if (*ge == *se) {
			/* split: a private level-1 table sharing the nested leaf tables */
			uint64_t *sl1 = sv_next(*se);
			for (unsigned i = 0; i < 512; i++) {
				if (!(sl1[i] & SV_V)) {
					PMAP_UNLOCK();
					uint64_t *n = pt_alloc();
					PMAP_LOCK();
					if (!(sl1[i] & SV_V)) {
						sl1[i] = sv_make((uint64_t)(uintptr_t)n, SV_V);
					} else {
						pt_put(n);
					}
				}
			}
			PMAP_UNLOCK();
			uint64_t *gl1 = pt_alloc();
			PMAP_LOCK();
			memcpy(gl1, sl1, 4096);
			*ge = sv_make((uint64_t)(uintptr_t)gl1, SV_V);
		}
		/* a private level-1 table: drop its entries that are the nested pmap's */
		uint64_t *sl1 = sv_next(*se), *gl1 = sv_next(*ge);
		for (addr64_t va = cs & ~(SV_LEAF_SPAN - 1); va < ce; va += SV_LEAF_SPAN) {
			unsigned i = SV_IDX(va, 1);
			if (gl1[i] == sl1[i]) {
				if (va < grand->reserved3 && (sl1[i] & SV_V)) {
					uint64_t *leaf = sv_next(sl1[i]);
					for (unsigned j = 0; j < 512; j++) {
						if ((leaf[j] & (SV_V | SV_X)) == (SV_V | SV_X)) {
							grand->reserved3 = va;
							break;
						}
					}
				}
				gl1[i] = 0;
			}
		}
	}
	if (vaddr <= grand->nested_region_addr &&
	    vaddr + size >= grand->nested_region_addr + grand->nested_region_size) {
		grand->nested_pmap = PMAP_NULL;   /* fully unnested */
	}
	PMAP_UNLOCK();
	fl_count(FL_UNNEST, grand, s, e, true);
	xnu_wasm_code_changed();
	user_flush(grand, s, e);
	return KERN_SUCCESS;
}

kern_return_t
pmap_unnest(pmap_t grand, addr64_t vaddr, uint64_t size)
{
	return pmap_unnest_options(grand, vaddr, size, 0);
}

kern_return_t
pmap_fork_nest(__unused pmap_t old_pmap, __unused pmap_t new_pmap)
{
	return KERN_SUCCESS;
}

/* User pointer signing: off (wasm_user.c arm_user_jop_disabled), so the
 * pointer stays as it is, which is what kwemu's AUT* accept (KW_ISA_PAUTH_NOP). */
void *
pmap_sign_user_ptr(void *value, __unused ptrauth_key key, __unused uint64_t discriminator, __unused uint64_t jop_key)
{
	return value;
}

void *
pmap_auth_user_ptr(void *value, __unused ptrauth_key key, __unused uint64_t discriminator, __unused uint64_t jop_key)
{
	return value;
}

void
pmap_set_nested(pmap_t pmap)
{
	pmap->type = PMAP_TYPE_NESTED;
}

void
pmap_set_shared_region(__unused pmap_t grand, __unused pmap_t subord, __unused addr64_t vstart, __unused uint64_t size)
{
}

void
pmap_trim(__unused pmap_t grand, __unused pmap_t subord, __unused addr64_t vstart, __unused uint64_t size)
{
}

void
pmap_disable_NX(__unused pmap_t pmap)
{
}

boolean_t
pmap_enforces_execute_only(__unused pmap_t pmap)
{
	return FALSE;
}

bool
pmap_has_prot_policy(__unused pmap_t pmap, __unused bool translated_allow_execute, __unused vm_prot_t prot)
{
	return false;
}

bool
pmap_is_exotic(__unused pmap_t pmap)
{
	return false;
}

void
pmap_set_process(__unused pmap_t pmap, __unused int pid, __unused char *procname)
{
}

void
pmap_set_jit_entitled(__unused pmap_t pmap)
{
}

bool
pmap_get_jit_entitled(__unused pmap_t pmap)
{
	return false;
}

void
pmap_set_tpro(__unused pmap_t pmap)
{
}

bool
pmap_get_tpro(__unused pmap_t pmap)
{
	return false;
}

void
pmap_set_vm_map_cs_enforced(pmap_t pmap, bool new_value)
{
	pmap->pmap_vm_map_cs_enforced = new_value;
}

bool
pmap_get_vm_map_cs_enforced(pmap_t pmap)
{
	return pmap->pmap_vm_map_cs_enforced;
}

bool
pmap_in_ppl(void)
{
	return false;
}

void
pmap_footprint_suspend(__unused vm_map_t map, __unused boolean_t suspend)
{
}

void
pmap_flush_context_init(pmap_flush_context *pfc)
{
	bzero(pfc, sizeof(*pfc));
}

void
pmap_flush(__unused pmap_flush_context *pfc)
{
}

kern_return_t
pmap_dump_page_tables(__unused pmap_t pmap, __unused void *bufp, __unused void *buf_end,
    __unused unsigned int level_mask, __unused size_t *bytes_copied)
{
	return KERN_NOT_SUPPORTED;
}

kern_return_t
pmap_test_text_corruption(__unused pmap_paddr_t pa)
{
	return KERN_NOT_SUPPORTED;
}

/* ---- ledgers: XNU's own, no PPL copy ---------------------------------------- */

ledger_t
pmap_ledger_alloc(void)
{
#if defined(XNU_WASM_BASE_121)
	return ledger_instantiate(&task_ledger_template);
#else
	return ledger_instantiate(task_ledger_template, LEDGER_CREATE_ACTIVE_ENTRIES);
#endif
}

void
pmap_ledger_free(ledger_t ledger)
{
	ledger_dereference(ledger);
}

void
pmap_ledger_verify_size(__unused size_t size)
{
}

/* ---- read-only zones: no MMU to make them read-only, so plain memory ---------- */

void
pmap_ro_zone_memcpy(__unused zone_id_t zid, vm_offset_t va, vm_offset_t offset, vm_offset_t new_data, vm_size_t new_data_size)
{
	memcpy((void *)(va + offset), (const void *)new_data, new_data_size);
}

void
pmap_ro_zone_bzero(__unused zone_id_t zid, vm_offset_t va, vm_offset_t offset, vm_size_t size)
{
	bzero((void *)(va + offset), size);
}

uint64_t
pmap_ro_zone_atomic_op(__unused zone_id_t zid, vm_offset_t va, vm_offset_t offset, uint32_t op, uint64_t value)
{
	return __zalloc_ro_mut_atomic(va + offset, (zro_atomic_op_t)op, value);
}

/* ---- commpages: kernel pages that each process maps --------------------------- */

static vm_offset_t wasm_commpage_data, wasm_commpage_text, wasm_commpage_ro;
/* arm64 picks a random page next to the others; one fixed slot between them */
#define WASM_COMMPAGE_TEXT_USER  0x0000000FFFFF8000ULL

void
pmap_create_commpages(vm_map_address_t *kernel_data_addr, vm_map_address_t *kernel_text_addr,
    vm_map_address_t *kernel_ro_data_addr, vm_map_address_t *user_text_addr)
{
	kmem_alloc(kernel_map, &wasm_commpage_data, PAGE_SIZE, KMA_NOFAIL | KMA_KOBJECT | KMA_ZERO | KMA_PERMANENT, VM_KERN_MEMORY_OSFMK);
	kmem_alloc(kernel_map, &wasm_commpage_text, PAGE_SIZE, KMA_NOFAIL | KMA_KOBJECT | KMA_ZERO | KMA_PERMANENT, VM_KERN_MEMORY_OSFMK);
	kmem_alloc(kernel_map, &wasm_commpage_ro, PAGE_SIZE, KMA_NOFAIL | KMA_KOBJECT | KMA_ZERO | KMA_PERMANENT, VM_KERN_MEMORY_OSFMK);
	*kernel_data_addr = wasm_commpage_data;
	*kernel_text_addr = wasm_commpage_text;
	*kernel_ro_data_addr = wasm_commpage_ro;
	*user_text_addr = WASM_COMMPAGE_TEXT_USER;
}

void
pmap_insert_commpage(pmap_t pmap)
{
	/* the user PTEs point at the kernel copy: the kernel's updates are seen at once */
	pmap_enter(pmap, _COMM_PAGE64_BASE_ADDRESS, (ppnum_t)atop(kvtophys(wasm_commpage_data)),
	    VM_PROT_READ, VM_PROT_NONE, 0, TRUE, PMAP_MAPPING_TYPE_INFER);
	pmap_enter(pmap, _COMM_PAGE64_RO_ADDRESS, (ppnum_t)atop(kvtophys(wasm_commpage_ro)),
	    VM_PROT_READ, VM_PROT_NONE, 0, TRUE, PMAP_MAPPING_TYPE_INFER);
	pmap_enter(pmap, WASM_COMMPAGE_TEXT_USER, (ppnum_t)atop(kvtophys(wasm_commpage_text)),
	    VM_PROT_READ | VM_PROT_EXECUTE, VM_PROT_NONE, 0, TRUE, PMAP_MAPPING_TYPE_INFER);
}

/* ---- I/O ranges (none) ------------------------------------------------------- */

struct pmap_io_range *
pmap_find_io_attr(__unused pmap_paddr_t pa)
{
	return NULL;
}

unsigned int
pmap_wcrt_on_non_dram_count_get(void)
{
	return 0;
}
