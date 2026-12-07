/*
 * xnu-wasm: the host disk, as BSD block and character devices wd0/rwd0.
 *
 * Replaces the storage stack a Mac has under its root volume (NVMe driver,
 * IOStorageFamily, the partition scheme, IOMediaBSDClient). The host gives
 * one partition (Node: a disk image file, GPT partitions resolved by
 * tools/xnu-node/run.mjs; browser: an OPFS file through a synchronous access
 * handle) and does every transfer synchronously, so a strategy call completes
 * before it returns, as memdev's does (bsd/dev/memdev.c, the model for this
 * file). Root on it with boot-arg rd=wd0 (IOFindBSDRoot, XNU patch).
 *
 * Bytes: buf_map() gives the address where the buffer's pages live (in this
 * kernel a mapped page's bytes are at its kernel VA, see wasm_pmap.c), so the
 * host reads into / writes from that address directly. Paging I/O (a buf with
 * a UPL) goes page by page to each page's current home instead (phystokv).
 */
#include <sys/param.h>
#include <sys/systm.h>
#include <sys/buf.h>
#include <sys/conf.h>
#include <sys/disk.h>
#include <sys/errno.h>
#include <sys/fcntl.h>
#include <sys/proc.h>
#include <sys/uio_internal.h>
#include <miscfs/devfs/devfs.h>
#include <kern/kalloc.h>
#include <sys/ubc.h>
#include <mach/memory_object_types.h>

extern vm_offset_t phystokv(uint64_t pa);   /* wasm_pmap.c: where a physical page's bytes are now */
extern void xnu_wasm_pmap_note_write_pn(ppnum_t pn);

struct wd_iov {
	uint64_t addr;
	uint64_t len;
};

__attribute__((import_module("xnu_host"), import_name("disk_size")))
extern uint64_t xnu_host_disk_size(void);
__attribute__((import_module("xnu_host"), import_name("disk_read")))
extern int xnu_host_disk_read(void *dst, uint64_t off, uint64_t len);
__attribute__((import_module("xnu_host"), import_name("disk_write")))
extern int xnu_host_disk_write(const void *src, uint64_t off, uint64_t len);
__attribute__((import_module("xnu_host"), import_name("disk_readv")))
extern int xnu_host_disk_readv(const struct wd_iov *iov, uint32_t count, uint64_t off, uint64_t total);
__attribute__((import_module("xnu_host"), import_name("disk_writev")))
extern int xnu_host_disk_writev(const struct wd_iov *iov, uint32_t count, uint64_t off, uint64_t total);
__attribute__((import_module("xnu_host"), import_name("disk_readonly")))
extern int xnu_host_disk_readonly(void);

static struct {
	uint64_t size;          /* bytes */
	uint32_t secsize;       /* logical block size, DKIOCSETBLOCKSIZE can change it */
	int      readonly;
	int      bmajor, cmajor;
	int      ready;
} wd = { .secsize = 512, .bmajor = -1, .cmajor = -1 };

static int wd_debug = 0;   /* > 0: print that many transfers */

static int
wd_open(dev_t dev, int flags, __unused int devtype, __unused struct proc *p)
{
	if (minor(dev) != 0 || !wd.ready) {
		return ENXIO;
	}
	return (flags & FWRITE) && wd.readonly ? EROFS : 0;
}

static int
wd_close(__unused dev_t dev, __unused int flags, __unused int devtype, __unused struct proc *p)
{
	return 0;
}

static void
wd_strategy(struct buf *bp)
{
	uint64_t off = (uint64_t)buf_blkno(bp) * wd.secsize;
	uint64_t count = buf_count(bp);
	caddr_t va;

	buf_setresid(bp, (uint32_t)count);
	if (off >= wd.size) {   /* at the end: EOF; past it: error (as memdev) */
		if (off != wd.size) {
			buf_seterror(bp, EINVAL);
		}
		buf_biodone(bp);
		return;
	}
	if (off + count > wd.size) {
		count = wd.size - off;
	}
	if (!(buf_flags(bp) & B_READ) && wd.readonly) {
		buf_seterror(bp, EROFS);
		buf_biodone(bp);
		return;
	}
	int err = 0;
	upl_t upl = buf_upl(bp);
	if (upl != NULL) {
		/*
		 * Paging I/O (cluster_io, the compressor's swap files): batch up to 64
		 * segments (1 MiB) per host call, coalescing contiguous physical pages
		 * so a multi-page UPL issues one host read/write (and one SMP RPC)
		 * instead of one per 16 KiB page.
		 */
		upl_page_info_t *pl = ubc_upl_pageinfo(upl);
		uint64_t uoff = buf_uploffset(bp);
		int is_read = (buf_flags(bp) & B_READ) != 0;
		struct wd_iov iov[64];
		for (uint64_t done = 0; done < count && err == 0;) {
			uint32_t niov = 0;
			uint64_t batch_off = off + done;
			uint64_t batch_len = 0;
			while (done < count && niov < 64) {
				uint64_t at = uoff + done, in = at & PAGE_MASK;
				uint64_t n = MIN(PAGE_SIZE - in, count - done);
				ppnum_t pn = upl_phys_page(pl, (int)(at >> PAGE_SHIFT));
				if (is_read) {
					xnu_wasm_pmap_note_write_pn(pn);
				}
				uint64_t addr = (uint64_t)phystokv(ptoa_64(pn)) + in;
				if (niov > 0 && iov[niov - 1].addr + iov[niov - 1].len == addr) {
					iov[niov - 1].len += n;
				} else {
					iov[niov].addr = addr;
					iov[niov].len = n;
					niov++;
				}
				batch_len += n;
				done += n;
			}
			if (niov == 1) {
				err = is_read ? xnu_host_disk_read((void *)(uintptr_t)iov[0].addr, batch_off, batch_len)
				    : xnu_host_disk_write((const void *)(uintptr_t)iov[0].addr, batch_off, batch_len);
			} else {
				err = is_read ? xnu_host_disk_readv(iov, niov, batch_off, batch_len)
				    : xnu_host_disk_writev(iov, niov, batch_off, batch_len);
			}
		}
		if (wd_debug) {
			wd_debug--;
			printf("wd: %s off %llu count %llu blk %lld upl %p+0x%llx flags 0x%x -> %d\n",
			    (buf_flags(bp) & B_READ) ? "read" : "write", off, count, (long long)buf_blkno(bp), upl, uoff, buf_flags(bp), err);
		}
		goto done;
	}
	if (buf_map(bp, &va)) {
		panic("wd_strategy: buf_map failed");
	}
	err = (buf_flags(bp) & B_READ) ? xnu_host_disk_read(va, off, count)
	    : xnu_host_disk_write(va, off, count);
	if (wd_debug) {
		wd_debug--;
		printf("wd: %s off %llu count %llu blk %lld va %p flags 0x%x -> %d [%02x %02x %02x %02x]\n",
		    (buf_flags(bp) & B_READ) ? "read" : "write", off, count, (long long)buf_blkno(bp), va, buf_flags(bp), err,
		    (uint8_t)va[0], (uint8_t)va[1], (uint8_t)va[2], (uint8_t)va[3]);
	}
	buf_unmap(bp);
done:
	if (err) {
		buf_seterror(bp, EIO);
	} else {
		buf_setresid(bp, (uint32_t)(buf_count(bp) - count));
	}
	buf_biodone(bp);
}

/* raw device: through a bounce buffer (fsck, dd; file systems use the block device) */
static int
wd_rw(dev_t dev, struct uio *uio, __unused int ioflag)
{
	const size_t chunk = 256 * 1024;
	int write = uio->uio_rw == UIO_WRITE, err = 0;

	if (minor(dev) != 0 || !wd.ready) {
		return ENXIO;
	}
	if (uio->uio_offset < 0 || uio_resid(uio) < 0) {
		return EINVAL;
	}
	if (write && wd.readonly) {
		return EROFS;
	}
	char *buf = kalloc_data(chunk, Z_WAITOK);
	if (buf == NULL) {
		return ENOMEM;
	}
	while (!err && uio_resid(uio) > 0 && (uint64_t)uio->uio_offset < wd.size) {
		uint64_t off = (uint64_t)uio->uio_offset;
		size_t n = MIN((size_t)uio_resid(uio), chunk);
		n = (size_t)MIN((uint64_t)n, wd.size - off);
		if (write) {
			err = uiomove(buf, (int)n, uio);
			if (!err && xnu_host_disk_write(buf, off, n)) {
				err = EIO;
			}
		} else {
			if (xnu_host_disk_read(buf, off, n)) {
				err = EIO;
			} else {
				err = uiomove(buf, (int)n, uio);
			}
		}
	}
	kfree_data(buf, chunk);
	return err;
}

static int
wd_ioctl(dev_t dev, u_long cmd, caddr_t data, __unused int flag, __unused struct proc *p, int is_char)
{
	uint32_t *f = (uint32_t *)data;
	uint64_t *o = (uint64_t *)data;

	if (minor(dev) != 0 || !wd.ready) {
		return ENXIO;
	}
	switch (cmd) {
	case DKIOCGETBLOCKSIZE:
		*f = wd.secsize;
		return 0;
	case DKIOCSETBLOCKSIZE:
		if (is_char) {
			return ENODEV;
		}
		if (*f < DEV_BSIZE || (*f & (*f - 1))) {
			return EINVAL;
		}
		wd.secsize = *f;
		return 0;
	case DKIOCGETPHYSICALBLOCKSIZE:
		*f = 512;
		return 0;
	case DKIOCGETBLOCKCOUNT:
		*o = wd.size / wd.secsize;
		return 0;
	case DKIOCISWRITABLE:
		*f = !wd.readonly;
		return 0;
	case DKIOCGETMAXBLOCKCOUNTREAD:
	case DKIOCGETMAXBLOCKCOUNTWRITE:
		*o = 2048;              /* 1 MiB in 512-byte blocks */
		return 0;
	case DKIOCGETMAXSEGMENTCOUNTREAD:
	case DKIOCGETMAXSEGMENTCOUNTWRITE:
		*o = 256;
		return 0;
	case DKIOCGETFEATURES:
		*f = 0;                 /* no unmap, no barriers: transfers are synchronous */
		return 0;
	case DKIOCSYNCHRONIZE:
	case DKIOCSYNCHRONIZECACHE:
		return 0;               /* the host writes through */
	default:
		return ENOTTY;
	}
}

static int
wd_bioctl(dev_t dev, u_long cmd, caddr_t data, int flag, struct proc *p)
{
	return wd_ioctl(dev, cmd, data, flag, p, 0);
}

static int
wd_cioctl(dev_t dev, u_long cmd, caddr_t data, int flag, struct proc *p)
{
	return wd_ioctl(dev, cmd, data, flag, p, 1);
}

static int
wd_psize(dev_t dev)
{
	return (minor(dev) == 0 && wd.ready) ? (int)wd.secsize : -1;
}

static const struct bdevsw wd_bdevsw = {
	.d_open     = wd_open,
	.d_close    = wd_close,
	.d_strategy = wd_strategy,
	.d_ioctl    = wd_bioctl,
	.d_dump     = eno_dump,
	.d_psize    = wd_psize,
	.d_type     = D_DISK,
};

static const struct cdevsw wd_cdevsw = {
	.d_open       = wd_open,
	.d_close      = wd_close,
	.d_read       = wd_rw,
	.d_write      = wd_rw,
	.d_ioctl      = wd_cioctl,
	.d_stop       = eno_stop,
	.d_reset      = eno_reset,
	.d_ttys       = NULL,
	.d_select     = eno_select,
	.d_mmap       = eno_mmap,
	.d_strategy   = eno_strat,
	.d_reserved_1 = eno_getc,
	.d_reserved_2 = eno_putc,
	.d_type       = D_DISK,
};

/* Called by IOFindBSDRoot for rd=wd0 (and usable for a non-root disk). */
dev_t xnu_wasm_disk_init(void);
dev_t
xnu_wasm_disk_init(void)
{
	if (wd.ready) {
		return makedev(wd.bmajor, 0);
	}
	wd.size = xnu_host_disk_size();
	if (wd.size == 0) {
		printf("xnu-wasm: no host disk\n");
		return -1;
	}
	wd.readonly = xnu_host_disk_readonly();
	wd.bmajor = bdevsw_add(-1, &wd_bdevsw);
	if (wd.bmajor < 0) {
		printf("xnu-wasm: wd: bdevsw_add failed: %d\n", wd.bmajor);
		return -1;
	}
	wd.cmajor = cdevsw_add_with_bdev(-1, &wd_cdevsw, wd.bmajor);
	if (wd.cmajor < 0) {
		printf("xnu-wasm: wd: cdevsw_add failed: %d\n", wd.cmajor);
		return -1;
	}
	wd.ready = 1;
	devfs_make_node(makedev(wd.bmajor, 0), DEVFS_BLOCK, UID_ROOT, GID_OPERATOR, 0640, "wd0");
	devfs_make_node(makedev(wd.cmajor, 0), DEVFS_CHAR, UID_ROOT, GID_OPERATOR, 0640, "rwd0");
	printf("xnu-wasm: wd0: host disk, %llu MiB%s\n", wd.size >> 20, wd.readonly ? ", read-only" : "");
	return makedev(wd.bmajor, 0);
}
