/*
 * The machine stops: host import halt(reason), which ends the run on the
 * host's side (host/kernel.mjs), nothing to come back to. Shutdown and
 * restart (XNUWasmPlatform::haltRestart) and a CPU sleep that cannot be one
 * (osfmk/arm64/cpu.c ml_arm_sleep).
 */
#include <stdint.h>
#include <sys/cdefs.h>
#include "../include/xnu_wasm_halt.h"

__attribute__((import_module("xnu_host"), import_name("halt")))
extern void xnu_host_halt(unsigned int reason);
extern void xnu_wasm_console_flush(void);

__attribute__((noreturn))
void
xnu_wasm_halt(unsigned int reason)
{
	xnu_wasm_console_flush();
	xnu_host_halt(reason);
	__builtin_trap();       /* the host does not return */
}
