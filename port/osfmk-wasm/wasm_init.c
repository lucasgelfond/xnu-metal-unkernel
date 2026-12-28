/*
 * xnu-wasm machine layer: boot entry (the wasm arm_init()).
 *
 * xnu_wasm_start() follows osfmk/arm/arm_init.c's arm_init() step for step,
 * on top of the reused arm/arm64 C (port/reuse.txt), with the bootloader's
 * part played here: boot_args and a device tree (wasm_dt.c), DRAM carved
 * from linear memory. Steps not ported yet are marked TODO; boot-iter.sh
 * shows how far it gets.
 */
#include <kern/thread.h>
#include <kern/startup.h>
#include <kern/misc_protos.h>
#include <kern/processor.h>
#include <kern/timer_call.h>
#include <machine/machine_routines.h>
#include <arm/cpu_data_internal.h>
#include <arm/cpu_internal.h>
#include <arm/misc_protos.h>
#include <pexpert/pexpert.h>
#include <pexpert/arm64/boot.h>
#include <pexpert/device_tree.h>
#include <stdarg.h>
#include <console/serial_protos.h>

extern int vsnprintf(char *, size_t, const char *, va_list) __printflike(3, 0);
extern void *xnu_wasm_dt_build(uint64_t dram_base, uint64_t dram_size, uint64_t rd_base, uint64_t rd_size,
    uint32_t *len_out);

/* the host's RAM disk (a root image: with mockfs, the Mach-O run as /sbin/launchd) */
__attribute__((import_module("xnu_host"), import_name("ramdisk_size")))
extern uint64_t xnu_host_ramdisk_size(void);
__attribute__((import_module("xnu_host"), import_name("disk_size")))
extern uint64_t xnu_host_disk_size(void);
__attribute__((import_module("xnu_host"), import_name("ramdisk_read")))
extern void xnu_host_ramdisk_read(void *dst, uint64_t off, uint64_t len);
extern void kernel_startup_bootstrap(void);
extern void cpu_bootstrap(void);
extern void rtclock_early_init(void);
extern boot_args *BootArgs;
extern unsigned int serialmode;
extern unsigned long __stack_chk_guard;
extern void cpu_machine_idle_init(boolean_t from_boot);
extern void cpu_timebase_init(boolean_t from_boot);
extern bool serial_console_enabled;
extern void PE_init_cpu(void);
extern void fiq_context_init(boolean_t enable_fiq);
extern boot_args const_boot_args;

__attribute__((import_module("xnu_host"), import_name("console_write")))
extern void xnu_host_console_write(const char *buf, unsigned long len);
extern void xnu_wasm_console_flush(void);

extern thread_t __xnu_wasm_current_thread;

/* ---- early log (before kprintf is up) -------------------------------- */

__printflike(1, 2)
void
xnu_wasm_log(const char *fmt, ...)
{
	char buf[512];
	va_list ap;
	int n;

	xnu_wasm_console_flush();
	va_start(ap, fmt);
	n = vsnprintf(buf, sizeof(buf), fmt, ap);
	va_end(ap);
	if (n > 0) {
		xnu_host_console_write(buf, n < (int)sizeof(buf) ? (unsigned long)n : sizeof(buf) - 1);
	}
}

/* ---- current thread -------------------------------------------------- */

void
machine_set_current_thread(thread_t thread)
{
	__xnu_wasm_current_thread = thread;
}

/* ---- stacks ----------------------------------------------------------- */

/*
 * wasm code runs on one linear-memory stack (the shadow stack wasm-ld puts
 * below __heap_base); there is no separate interrupt or exception stack to
 * switch to. These exist so cpu_data's bookkeeping has real ranges.
 */
static uint8_t wasm_intstack[INTSTACK_SIZE] __attribute__((aligned(PAGE_MAX_SIZE)));
static uint8_t wasm_excepstack[EXCEPSTACK_SIZE] __attribute__((aligned(PAGE_MAX_SIZE)));

vm_offset_t
exception_stack_pointer(void)
{
	return getCpuDatap()->excepstack_top;
}

/* ---- memory ----------------------------------------------------------- */

/*
 * Linear memory: [0, __heap_base) is the kernel image (data, bss, stack);
 * DRAM follows, 16 KiB aligned. "Physical" addresses are linear-memory
 * addresses (docs/machine-layer.md, "Memory").
 */
extern unsigned char __heap_base;

/*
 * arm_init.c's: the kernel and its "kexts" are one statically linked image,
 * so KC-wide metadata (kalloc_type views, ...) comes from the linker sets.
 */
bool static_kernelcache = true;

/* the host may set these before xnu_wasm_start() */
__attribute__((used, visibility("default")))
uint64_t xnu_wasm_dram_size = 512ULL << 20;

__attribute__((used, visibility("default")))
/*
 * vm_compression_limit: the compressor's pool of kernel VA, in pages (macOS
 * reserves 16x DRAM: too much of our 8 GiB); 65536 = 1 GiB. All compressed
 * data, swapped-out segments included, must fit in it: at 512 MiB (half the
 * default DRAM) the pool filled before macOS's swap thresholds were reached
 * and the pageout threads livelocked (memprobe past RAM hung at 100 % CPU).
 * A pool reaching past 4 GiB of KVA panicked at boot (vm_page_insert).
 * kern.compressor_pool_multiplier: how many input pages it may hold per pool
 * page (macOS: 1 at this RAM size). With LZ4 compressing several-fold, 4
 * lets the pool hold 2 GiB of input; at 1 it refused anything past 256 MiB
 * ("vm-compressor-space-shortage" at any compression ratio).
 * validation_disables=0x10 (KF_STACKSHOT_OVRD): a stackshot traps into the
 * debugger, which the host has not; XNU then answers KERN_NOT_SUPPORTED. A
 * multi-user shutdown took one (by which process is not known); the trap ended it.
 */
char xnu_wasm_boot_args[BOOT_LINE_LENGTH] = "-v -noprogress debug=0x8 -enable_kprintf_spam vm_compression_limit=65536 kern.compressor_pool_multiplier=4 wasm_init_console=1 validation_disables=0x10";

static uint64_t
wasm_dram_setup(uint64_t *base_out)
{
	uint64_t base = ((uint64_t)(uintptr_t)&__heap_base + PAGE_MAX_SIZE - 1) & ~(uint64_t)(PAGE_MAX_SIZE - 1);
	const uint64_t most = ((uint64_t)VM_MAX_KERNEL_ADDRESS + 1) / 2;
	if (xnu_wasm_dram_size > most) {
		xnu_wasm_log("xnu-wasm: %llu MiB of RAM asked for, %llu MiB is the most a kernel of %llu MiB of address space has room for\n",
		    xnu_wasm_dram_size >> 20, most >> 20, most >> 19);
		xnu_wasm_dram_size = most;
	}
	uint64_t end = base + xnu_wasm_dram_size;
	uint64_t have = (uint64_t)__builtin_wasm_memory_size(0) * 65536;

	if (end > have) {
		if ((long)__builtin_wasm_memory_grow(0, (end - have + 65535) / 65536) < 0) {
			panic("xnu-wasm: cannot grow linear memory to %llu MiB", end >> 20);
		}
	}
	*base_out = base;
	return xnu_wasm_dram_size;
}

/* ---- boot ---------------------------------------------------------------- */

__attribute__((used, visibility("default")))
int
xnu_wasm_start(void)
{
	boot_args *args = &const_boot_args;
	thread_t thread;
	uint64_t dram_base, dram_size;
	extern void xnu_wasm_macho_init(void);

	xnu_wasm_macho_init();
	uint32_t dt_len;
#if XNU_WASM_SMP
	extern void xnu_wasm_smp_init(void);
	xnu_wasm_smp_init();            /* the kernel lock: this CPU has it from here on */
#endif

	xnu_wasm_log("xnu-wasm: arm_init\n");

	/* the bootloader's part: memory, device tree, boot_args */
	dram_size = wasm_dram_setup(&dram_base);
	bzero(args, sizeof(*args));
	args->Revision = kBootArgsRevision2;
	args->Version = kBootArgsVersion2;
	args->virtBase = dram_base;
	args->physBase = dram_base;
	args->memSize = dram_size;
	args->memSizeActual = dram_size;
	/* like iBoot: the RAM disk sits at the start of DRAM, below the kernel's free memory */
	uint64_t rd_size = xnu_host_ramdisk_size(), rd_base = dram_base;
	if (rd_size) {
		xnu_host_ramdisk_read((void *)(uintptr_t)rd_base, 0, rd_size);
		rd_size = (rd_size + PAGE_MAX_SIZE - 1) & ~(uint64_t)(PAGE_MAX_SIZE - 1);
	}
	args->topOfKernelData = dram_base + rd_size;
	args->deviceTreeP = xnu_wasm_dt_build(dram_base, dram_size, rd_base, rd_size, &dt_len);
	args->deviceTreeLength = dt_len;
	strlcpy(args->CommandLine, xnu_wasm_boot_args, sizeof(args->CommandLine));
	if (xnu_host_disk_size()) {      /* root on the host disk (port/bsd-wasm/wasm_disk.c) */
		strlcat(args->CommandLine, " rd=wd0", sizeof(args->CommandLine));
	} else if (rd_size) {
		strlcat(args->CommandLine, " rd=md0", sizeof(args->CommandLine));
		xnu_wasm_log("xnu-wasm: RAM disk %llu KiB at 0x%llx\n", rd_size >> 10, rd_base);
	}
	BootArgs = args;
	xnu_wasm_log("xnu-wasm: DRAM %llu MiB at 0x%llx, device tree %u bytes, boot-args \"%s\"\n",
	    dram_size >> 20, dram_base, dt_len, args->CommandLine);

	PE_init_platform(FALSE, args);          /* device tree, pe_identify_machine */
	int selftest;
	if (PE_parse_boot_argn("wasm_dt_selftest", &selftest, sizeof(selftest))) {
		extern void xnu_wasm_dt_selftest(void);
		xnu_wasm_dt_selftest();
	}
	cpu_data_init(&BootCpuData);
	ml_parse_cpu_topology();
#if defined(XNU_WASM_BASE_121)
#define master_cpu boot_cpu_id   /* renamed in xnu-12377.121 */
#endif
	master_cpu = ml_get_boot_cpu_number();
	BootCpuData.cpu_number = (unsigned short)master_cpu;
	BootCpuData.intstack_top = (vm_offset_t)&wasm_intstack[INTSTACK_SIZE];
	BootCpuData.istackptr = (void *)&wasm_intstack[INTSTACK_SIZE];
	BootCpuData.excepstack_top = (vm_offset_t)&wasm_excepstack[EXCEPSTACK_SIZE];
	BootCpuData.excepstackptr = (void *)&wasm_excepstack[EXCEPSTACK_SIZE];
	CpuDataEntries[master_cpu].cpu_data_vaddr = &BootCpuData;
	CpuDataEntries[master_cpu].cpu_data_paddr = (void *)&BootCpuData;

	thread = thread_bootstrap();
	thread->machine.CpuDatap = &BootCpuData;
	thread->machine.pcpu_data_base_and_cpu_number =
	    ml_make_pcpu_base_and_cpu_number(0, BootCpuData.cpu_number);
	machine_set_current_thread(thread);
	thread->machine.preemption_count = 0;
	xnu_wasm_log("xnu-wasm: bootstrap thread %p, cpu %d\n", thread, master_cpu);

	cpu_bootstrap();
	rtclock_early_init();
	kernel_startup_bootstrap();
	xnu_wasm_log("xnu-wasm: tunables, timeouts, locks up\n");
	timer_call_init();
	cpu_init();
	processor_bootstrap();

	{
		extern void wasm_vm_init(uint64_t memory_limit, boot_args *args);
		unsigned int maxmem;
		uint64_t xmaxmem = PE_parse_boot_argn("maxmem", &maxmem, sizeof(maxmem)) ? (uint64_t)maxmem << 20 : 0;
		wasm_vm_init(xmaxmem, args);            /* arm_vm_init(): globals + pmap bootstrap */
	}

	const unsigned int serial_exists = serial_init();
	kernel_startup_initialize_upto(STARTUP_SUB_KPRINTF);
	kprintf("kprintf initialized\n");

	/* the host console is a serial line: on without a "serial" boot-arg
	 * (launchd mirrors its whole log to the console when it sees one) */
	serialmode = SERIALMODE_OUTPUT | SERIALMODE_INPUT;
	if (PE_parse_boot_argn("serial", &serialmode, sizeof(serialmode))) {
		kprintf("Serial mode specified: %08X\n", serialmode);
	}
	if ((serialmode & SERIALMODE_OUTPUT) && serial_exists) {
		serial_console_enabled = true;
	}
	PE_create_console();
	PE_init_printf(FALSE);

	cpu_machine_idle_init(TRUE);
	PE_init_platform(TRUE, &BootCpuData);
	cpu_timebase_init(TRUE);
	PE_init_cpu();
	fiq_context_init(TRUE);

	/* also seeds the early DRBG (early_random_init) */
	__stack_chk_guard = (unsigned long)early_random();
	__stack_chk_guard &= ~(0xFFULL << 8);

	xnu_wasm_log("xnu-wasm: machine_startup\n");
	{
		/* corecrypto's job on Apple builds */
		extern void xnu_wasm_crypto_register(void);
		extern int xnu_wasm_crypto_selftest(void);
		extern void xnu_wasm_prng_register(void);
		xnu_wasm_crypto_register();
		xnu_wasm_log("xnu-wasm: crypto: md5 sha1 sha256 sha384 sha512 aes, %d known-answer failures\n",
		    xnu_wasm_crypto_selftest());
		xnu_wasm_prng_register();
	}
	{
		extern void xnu_wasm_pthread_register(void);
		xnu_wasm_pthread_register();    /* the pthread kext's job */
		extern void xnu_wasm_amfi_register(void);
		xnu_wasm_amfi_register();       /* AMFI's (entitlement queries) */
	}
	machine_startup(args);
	/* NOTREACHED: kernel_bootstrap() switches to the first thread */
	return 0;
}
