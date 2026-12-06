/*
 * The display: what CoreAnimation's IOMFB backend (QuartzCore
 * CA::WindowServer::AppleDisplay over IOMobileFramebuffer.framework) needs to
 * find and drive one screen (docs/gui-plan.md sections 2-3).
 *
 *   /arm-io/gpu (wasm_dt.c)  compatible "paravirtualizedgraphics,gpu": the
 *                            framework then counts the AppleParavirtGPU
 *                            services' DisplayPortCount (iomfb_populate_all_display_infos)
 *   AppleParavirtGPU         DisplayPortCount = 1
 *   AppleParavirtDisplay     an IOMobileFramebuffer (class match), with the
 *                            properties CA reads (modes, limits, attributes)
 *   IOMobileFramebufferUserClient
 *                            the selectors CA calls; swaps (SwapBegin/End/Wait),
 *                            notifications (hot plug, power, frame info, VSync)
 *
 * On Apple's machines the family (IOMobileGraphicsFamily) and the drivers are
 * closed kexts; xnulinux's XnuDisplay subclasses the family, which we cannot
 * load, so its user-client surface is reimplemented here from the framework's
 * kern_* calls. Values of properties are the ones XnuDisplay publishes and
 * this Mac's own IOMobileFramebufferShim shows (ioreg), as dictionaries in
 * the shape IOAVFamily's elements serialize to.
 *
 * The scanout is a framebuffer in kernel memory: a swap copies its layer 0
 * IOSurface (XNUWasmIOSurface.cpp) into it, then the host shows it
 * (xnu_host.fb_present: a PPM file in Node, a canvas in the browser).
 *
 * Layers 1-3 are planes above it, which the host composes (xnu_host.fb_layer,
 * host/planes.mjs): a swap that sets one says where it is and what it shows, and
 * costs no composition here. CoreAnimation uses one, for the cursor. What makes
 * it do so (QuartzCore 25G83, the addresses are the shared cache's):
 *   IOMFBNumLayers.MaxNumLayers > 1: AppleDisplay::update_display_limits (0x18a6c0bb8 + 2160..2244)
 *     keeps bit 11 of +0x74b0, reset_supports_detaching (0x18a6c3640) makes it bit 8 of +0x388, and
 *     begin_cursor_update (0x18a93e178 + 184..264) never tries the hardware cursor without it;
 *   CursorPlane, the plane's number: AppleDisplay's constructor (0x18a6c4944 + 3860) reads it on a
 *     virtual machine (elsewhere it takes plane 1);
 *   IOMFBSupportsHeadOfLineSwaps absent or true (update_cursor_capabilities, 0x18a92a77c).
 * The rest of CoreAnimation's layer detaching stays off on a virtual machine (detach_layer answers 0xb at
 * once, 0x18a946474 + 128). Its cursor thread opens the display a second time (cursor_thread_body,
 * 0x18a8e617c) and swaps the plane alone, so there are two clients that swap and want VSyncs.
 * Boot-arg wasm_fb_cursor=0: one layer, no CursorPlane, as before (the cursor is drawn into layer 0).
 */
#include <IOKit/IOService.h>
#include <IOKit/IOUserClient.h>
#include <IOKit/IOLib.h>
#include <IOKit/IOLocks.h>
#include <IOKit/IOKitKeys.h>
#include <IOKit/IOWorkLoop.h>
#include <IOKit/IOTimerEventSource.h>
#include <libkern/c++/OSSharedPtr.h>
#include <kern/clock.h>
#include <pexpert/pexpert.h>
#include "wasm_scanout.h"

extern "C" void xnu_wasm_accelerator_publish(IOService *parent);
extern "C" void xnu_wasm_log(const char *fmt, ...) __printflike(1, 2);
extern "C" bool xnu_wasm_shared_event_wait(task_t task, uint32_t port, uint64_t value, uint32_t timeoutMS);
extern "C" bool xnu_wasm_shared_event_signal(task_t task, uint32_t port, uint64_t value);
extern "C" bool xnu_wasm_surface_pixels(uint32_t id, const void **base, uint32_t *width, uint32_t *height,
    uint32_t *bytesPerRow, uint32_t *pixelFormat);

/* the host shows w x h pixels, 4 bytes each (B, G, R, A in memory), rows `stride` bytes apart */
__attribute__((import_module("xnu_host"), import_name("fb_present")))
extern "C" void xnu_host_fb_present(const void *pixels, uint32_t width, uint32_t height, uint32_t stride);
/*
 * a swap's surface by its memory: the host GPU (host/gpu.mjs) shows it straight
 * from the texture the guest's Metal rendered into it, with no copy through
 * guest memory, and answers 1; 0: the host has no such texture (CPU-drawn
 * surfaces), the scanout copy below then shows it
 */
__attribute__((import_module("xnu_host"), import_name("fb_present_surface")))
extern "C" uint32_t xnu_host_fb_present_surface(const void *pixels, uint32_t width, uint32_t height, uint32_t bytesPerRow,
    uint32_t pixelFormat);

extern "C" bool xnu_wasm_surface_origin(uint32_t id, uint32_t *seed, int32_t origin[2]);
/*
 * a plane above the scanout changed (host/planes.mjs reads this layout). The host copies the pixels if the surface or
 * its seed is another than the last time; a plane that only moved costs the geometry. `pixels` is NULL when not visible.
 */
#define PLANE_VISIBLE 1u
#define PLANE_ORIGIN  2u          /* hot[] is the image's origin: a cursor's hot spot, in the surface's pixels */
struct Plane {
	uint32_t layer, flags, surface, seed, width, height, bytesPerRow, pixelFormat;
	int32_t src[4], dst[4], hot[2];   /* x, y, width, height: in the surface; on the display (clipped to it) */
	uint32_t displayWidth, displayHeight;
};
static_assert(sizeof(struct Plane) == 80, "host/planes.mjs PLANE_BYTES");
__attribute__((import_module("xnu_host"), import_name("fb_layer")))
extern "C" void xnu_host_fb_layer(const void *plane, const void *pixels);

static int gFBTrace;    /* boot-arg wasm_fb_trace=1: log the user client's calls; 2: and every change of a plane */
static int gFBCursor = 1;   /* boot-arg wasm_fb_cursor=0: no cursor plane */
#define FTRACE(...) do { if (gFBTrace) xnu_wasm_log(__VA_ARGS__); } while (0)

static uint32_t gWidth = 1024, gHeight = 768;
static constexpr uint32_t kRefreshHz = 60;
/*
 * boot-arg wasm_vsync_hz=N (1..60, default 30): how often VSyncs are sent; the display still says 60 Hz (a mode of another rate made
 * WindowServer pick a scaled mode without the wallpaper). WindowServer composites once per VSync while anything moves (a blinking caret,
 * the wait cursor, the Dock); emulated, a frame costs tens of ms of CPU (docs/perf-profile.md, 2026-12-02).
 */
static uint32_t gVSyncHz = 30;
static constexpr uint32_t kTimingID = 2, kColorID = 1;
static uint8_t *gFB;            /* the scanout: gWidth x gHeight BGRA */

/* ---- AppleParavirtGPU: the display's parent, counted by the framework ---- */
class AppleParavirtGPU : public IOService
{
	OSDeclareDefaultStructors(AppleParavirtGPU);
};
OSDefineMetaClassAndStructors(AppleParavirtGPU, IOService);

/* ---- the framebuffer ---- */
class IOMobileFramebuffer : public IOService
{
	OSDeclareAbstractStructors(IOMobileFramebuffer);
};
OSDefineMetaClassAndAbstractStructors(IOMobileFramebuffer, IOService);

class IOMobileFramebufferUserClient;

class AppleParavirtDisplay : public IOMobileFramebuffer
{
	OSDeclareDefaultStructors(AppleParavirtDisplay);
public:
	IOWorkLoop *workLoop;
	IOTimerEventSource *vblTimer;
	IOLock *lock;                /* vsyncClients, planes */
	IOMobileFramebufferUserClient *vsyncClients[4];   /* the clients with VSync notifications on (not retained) */
	Plane planes[4];             /* what the host was last told of each */
	uint32_t lastSwap, swaps, presents, planeSets, planeMoves, planeOffs, lastFormat, lastUnknownFormat;
	uint64_t lastPresentNs;

	bool start(IOService *provider) APPLE_KEXT_OVERRIDE;
	IOReturn newUserClient(task_t owningTask, void *securityID, UInt32 type, IOUserClient **handler) APPLE_KEXT_OVERRIDE;
	bool publishAttributes(void);
	void present(uint32_t surfaceID);
	void setPlane(uint32_t swap, uint32_t layer, uint32_t surfaceID, const int32_t *src, const int32_t *dst);
	void setVSync(IOMobileFramebufferUserClient *client, bool on);
	static void vbl(OSObject *owner, IOTimerEventSource *sender);
};
OSDefineMetaClassAndStructors(AppleParavirtDisplay, IOMobileFramebuffer);

/* ---- property helpers ---- */
static void
put_num(OSDictionary *d, const char *k, uint64_t v, int bits = 64)
{
	OSNumber *n = OSNumber::withNumber(v, bits);
	d->setObject(k, n);
	n->release();
}

static void
put_bool(OSDictionary *d, const char *k, bool v)
{
	d->setObject(k, v ? kOSBooleanTrue : kOSBooleanFalse);
}

static void
put_str(OSDictionary *d, const char *k, const char *v)
{
	OSString *s = OSString::withCString(v);
	d->setObject(k, s);
	s->release();
}

static void
put_obj(OSDictionary *d, const char *k, OSObject *o)
{
	d->setObject(k, o);
	o->release();
}

static OSDictionary *
point(uint64_t x, uint64_t y)
{
	OSDictionary *d = OSDictionary::withCapacity(3);
	put_num(d, "X", x);
	put_num(d, "Y", y);
	return d;
}

static OSDictionary *
color_element(void)
{
	/* as this Mac's ColorElements: 8-bit RGB, SDR, sRGB-ish colorimetry */
	static const uint8_t data[32] = { 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10 };
	OSDictionary *c = OSDictionary::withCapacity(12);
	OSData *ed = OSData::withBytes(data, sizeof(data));
	put_obj(c, "ElementData", ed);
	put_num(c, "StandardType", 0);
	put_num(c, "Score", 240999);
	put_bool(c, "IsVirtual", false);
	put_num(c, "ID", kColorID);
	put_num(c, "PixelEncoding", 0);
	put_num(c, "ElementType", 1);
	put_num(c, "SupportsDSC", 0);
	put_num(c, "EOTF", 0);
	put_num(c, "Colorimetry", 16);
	put_num(c, "DynamicRange", 0);
	put_num(c, "Depth", 8);
	return c;
}

static OSDictionary *
axis(uint32_t active, uint32_t total, uint32_t sync, uint32_t back, uint32_t front, uint64_t rate)
{
	OSDictionary *d = OSDictionary::withCapacity(9);
	put_num(d, "Total", total);
	put_num(d, "Active", active);
	put_num(d, "PixelRepetition", 0);
	put_num(d, "PreciseSyncRate", rate);
	put_num(d, "BackPorch", back);
	put_num(d, "SyncWidth", sync);
	put_num(d, "FrontPorch", front);
	put_num(d, "SyncPolarity", 1);
	put_num(d, "SyncRate", rate);
	return d;
}

static OSDictionary *
timing_element(void)
{
	/* CVT reduced blanking, as XnuDisplay (and IOAVFamily's table) has it; rates in 16.16 */
	uint32_t hTotal = gWidth + 160, vTotal = gHeight + 23;
	uint64_t pixelClock = (uint64_t)hTotal * vTotal * kRefreshHz;
	uint8_t data[80] = {};
	uint32_t *w = (uint32_t *)data;
	w[1] = hTotal; w[2] = gWidth; w[3] = 32; w[4] = 80; w[5] = 48; w[7] = 1;
	w[9] = vTotal; w[10] = gHeight; w[11] = 6; w[12] = 14; w[13] = 3;
	w[14] = kRefreshHz << 16;
	w[17] = (uint32_t)pixelClock;
	OSDictionary *t = OSDictionary::withCapacity(24);
	OSData *ed = OSData::withBytes(data, sizeof(data));
	put_obj(t, "ElementData", ed);
	put_num(t, "StandardType", 0);
	put_obj(t, "DiscreteMediaRefreshRates", OSArray::withCapacity(0));
	put_num(t, "ElementType", 0);
	put_bool(t, "IsSplit", false);
	put_bool(t, "IsPromoted", false);
	put_bool(t, "IsInterlaced", false);
	put_obj(t, "HorizontalAttributes", axis(gWidth, hTotal, 32, 80, 48, (pixelClock << 16) / hTotal));
	put_obj(t, "VerticalAttributes", axis(gHeight, vTotal, 6, 14, 3, (uint64_t)kRefreshHz << 16));
	put_obj(t, "UnsafeColorElementIDs", OSArray::withCapacity(0));
	put_num(t, "Score", 16813);
	put_num(t, "MinimumVariableRefreshRate", 0);
	put_num(t, "MaximumVariableRefreshRate", 0);
	OSArray *modes = OSArray::withCapacity(1);
	OSDictionary *c = color_element();
	modes->setObject(c);
	c->release();
	put_obj(t, "ColorModes", modes);
	put_bool(t, "IsOverscanned", false);
	put_bool(t, "IsVirtual", false);
	put_bool(t, "IsPreferred", true);
	put_num(t, "ScanInformation", 0);
	put_num(t, "TimingType", 3);
	put_obj(t, "DSCRequiredColorElementIDs", OSArray::withCapacity(0));
	put_num(t, "ID", kTimingID);
	put_num(t, "AspectRatio", 0);
	put_num(t, "ValidPixelEncodings", 1);
	put_num(t, "PreciseAspectRatio", ((uint64_t)gWidth << 16) / gHeight);
	return t;
}

bool
AppleParavirtDisplay::publishAttributes(void)
{
	OSDictionary *attrs = OSDictionary::withCapacity(16), *product = OSDictionary::withCapacity(8);
	put_str(product, "ManufacturerID", "APP");
	put_num(product, "ProductID", 0);
	put_num(product, "SerialNumber", 0);
	put_str(product, "ProductName", "xnu-wasm Display");
	put_num(product, "WeekOfManufacture", 48);
	put_num(product, "YearOfManufacture", 2026);
	OSDictionary *chroma = OSDictionary::withCapacity(3);
	put_obj(chroma, "Red", point(41943, 21627));
	put_obj(chroma, "Green", point(19661, 39322));
	put_obj(chroma, "Blue", point(9830, 3932));
	OSDictionary *white = point(20493, 21561);
	put_num(white, "Gamma", 144179);   /* 2.2 */
	put_bool(attrs, "SupportsPQEOTF", false);
	put_obj(attrs, "ProductAttributes", product);
	put_obj(attrs, "Chromaticity", chroma);
	put_bool(attrs, "DefaultColorSpaceIsSRGB", false);
	put_obj(attrs, "DefaultWhitePoint", white);
	put_bool(attrs, "SupportsStandby", true);
	put_num(attrs, "ContinuousFrequencySupport", 3);
	put_num(attrs, "MaxHorizontalImageSize", 34);   /* cm: ~76 dpi at 1024 */
	put_num(attrs, "MaxVerticalImageSize", 26);
	put_num(attrs, "NativeFormatHorizontalPixels", gWidth);
	put_num(attrs, "NativeFormatVerticalPixels", gHeight);
	put_num(attrs, "PreciseAspectRatio", ((uint64_t)gWidth << 16) / gHeight);
	setProperty("DisplayAttributes", attrs);
	attrs->release();

	OSDictionary *transport = OSDictionary::withCapacity(2);
	put_str(transport, "Upstream", "Other");
	put_str(transport, "Downstream", "Other");
	setProperty("Transport", transport);
	transport->release();

	OSArray *timings = OSArray::withCapacity(1), *colors = OSArray::withCapacity(1);
	OSDictionary *t = timing_element(), *c = color_element();
	timings->setObject(t);
	colors->setObject(c);
	t->release();
	c->release();
	setProperty("TimingElements", timings);
	setProperty("PreferredTimingElements", timings);
	setProperty("ColorElements", colors);
	timings->release();
	colors->release();

	OSDictionary *src = OSDictionary::withCapacity(6);
	put_num(src, "MaxSrcBufferWidth", 16384);
	put_num(src, "MaxSrcBufferHeight", 16384);
	put_num(src, "MaxSrcRectWidth", 8192);
	put_num(src, "MaxSrcRectTotal", 0);
	put_num(src, "IOMFBMaxCompressedSizeInBytes", 0);
	put_num(src, "IOMFBCompressionSupport", 0);
	setProperty("IOMFBMaxSrcPixels", src);
	src->release();
	OSDictionary *scaling = OSDictionary::withCapacity(4);
	put_num(scaling, "RGBLayer_MinScaleFraction", 4);
	put_num(scaling, "RGBLayer_MaxScale", 4);
	put_num(scaling, "YUVLayer_MinScaleFraction", 2);
	put_num(scaling, "YUVLayer_MaxScale", 4);
	setProperty("IOMFBScalingLimits", scaling);
	scaling->release();
	OSDictionary *layers = OSDictionary::withCapacity(2);
	put_num(layers, "MaxNumLayers", gFBCursor ? 3 : 1);
	put_num(layers, "FullFrameRequired", 0);
	setProperty("IOMFBNumLayers", layers);
	layers->release();
	if (gFBCursor) {
		setProperty("CursorPlane", 1ULL, 32);
	}
	OSDictionary *stride = OSDictionary::withCapacity(2);
	put_num(stride, "StrideLinearHorizontal", 64);
	put_num(stride, "StrideLinearVertical", 1);
	setProperty("DisplayPipeStrideRequirements", stride);
	stride->release();
	OSDictionary *align = OSDictionary::withCapacity(4);
	put_num(align, "PlaneBaseAlignmentLinear", 64);
	put_num(align, "LinearX_Alignment", 64);
	put_num(align, "LinearY_Alignment", 1);
	put_num(align, "DefaultStride", 0);
	setProperty("DisplayPipePlaneBaseAlignment", align);
	align->release();
	OSDictionary *refresh = OSDictionary::withCapacity(6);
	put_num(refresh, "displayMinRefreshInterval", 71582788);    /* this Mac's 60 Hz values */
	put_num(refresh, "displayMaxRefreshInterval", 71582788);
	put_num(refresh, "displayMinRefreshIntervalMachTime", 400000);
	put_num(refresh, "displayMaxRefreshIntervalMachTime", 400000);
	put_num(refresh, "displayRefreshStep", 0);
	put_num(refresh, "displayRefreshStepMachTime", 0);
	setProperty("IOMFBDisplayRefresh", refresh);
	refresh->release();

	setProperty("IOMFBUUID", "786E752D-7761-736D-0000-000000000001");
	OSDictionary *prefs = OSDictionary::withCapacity(0);
	setProperty("ParavirtDisplayPrefs", prefs);
	prefs->release();
	setProperty("external", true);
	setProperty("primary", 0ULL, 32);
	setProperty("DisplayWidth", gWidth, 32);
	setProperty("DisplayHeight", gHeight, 32);
	setProperty("DPTimingModeId", kTimingID, 32);
	setProperty(kIOUserClientClassKey, "IOMobileFramebufferUserClient");
	return true;
}

/* ---- the user client ---- */
class IOMobileFramebufferUserClient : public IOUserClient
{
	OSDeclareDefaultStructors(IOMobileFramebufferUserClient);
public:
	AppleParavirtDisplay *fb;
	task_t task;
	mach_port_t ports[8];
	mach_port_t anyPort;
	uint64_t callback[8], refcon[8];
	uint32_t frameInfoMask;
	uint64_t lastFrameNs;
	uint32_t swapID;
	bool planes;                 /* it set one: off when it closes */
	uint32_t logged[4];          /* selectors 0..127 logged once */

	bool initWithTask(task_t owningTask, void *securityID, UInt32 type) APPLE_KEXT_OVERRIDE;
	IOReturn clientClose(void) APPLE_KEXT_OVERRIDE;
	IOReturn registerNotificationPort(mach_port_t port, UInt32 type, io_user_reference_t refCon) APPLE_KEXT_OVERRIDE;
	IOReturn registerNotificationPort(mach_port_t port, UInt32 type, UInt32 refCon) APPLE_KEXT_OVERRIDE;
	IOReturn externalMethod(uint32_t selector, IOExternalMethodArguments *args,
	    IOExternalMethodDispatch *dispatch, OSObject *target, void *reference) APPLE_KEXT_OVERRIDE;
	void notify(uint32_t type, const uint64_t *args, uint32_t n);
	void swapDone(uint32_t id);
	/* IOConnectGetService (IOUserClient's default is NULL) */
	IOService *getService(void) APPLE_KEXT_OVERRIDE { return (IOService *)fb; }
};
OSDefineMetaClassAndStructors(IOMobileFramebufferUserClient, IOUserClient);

bool
AppleParavirtDisplay::start(IOService *provider)
{
	if (!IOMobileFramebuffer::start(provider)) {
		return false;
	}
	lock = IOLockAlloc();
	workLoop = IOWorkLoop::workLoop();
	vblTimer = IOTimerEventSource::timerEventSource(this, &AppleParavirtDisplay::vbl);
	if (lock == NULL || workLoop == NULL || vblTimer == NULL || workLoop->addEventSource(vblTimer) != kIOReturnSuccess) {
		return false;
	}
	publishAttributes();
	registerService();
	return true;
}

IOReturn
AppleParavirtDisplay::newUserClient(task_t owningTask, void *securityID, UInt32 type, IOUserClient **handler)
{
	IOMobileFramebufferUserClient *uc = OSTypeAlloc(IOMobileFramebufferUserClient);
	if (uc == NULL || !uc->initWithTask(owningTask, securityID, type) || !uc->attach(this) || !uc->start(this)) {
		if (uc) {
			uc->detach(this);
			uc->release();
		}
		return kIOReturnNoMemory;
	}
	uc->fb = this;
	FTRACE("IOMFB: open (type %u)\n", type);
	*handler = uc;
	return kIOReturnSuccess;
}

/* a surface into the scanout (wasm_scanout.h converts), then to the host */
void
AppleParavirtDisplay::present(uint32_t surfaceID)
{
	const void *base;
	uint32_t w, h, bpr, fmt;
	if (!xnu_wasm_surface_pixels(surfaceID, &base, &w, &h, &bpr, &fmt)) {
		FTRACE("IOMFB: swap of unknown surface %u\n", surfaceID);
		return;
	}
	if (xnu_host_fb_present_surface(base, w, h, bpr, fmt)) {
		if (presents++ == 0) {
			xnu_wasm_log("xnu-wasm: display: first frame (surface %u, %ux%u, format %08x, from the host GPU)\n", surfaceID, w, h, fmt);
		}
		return;
	}
	uint32_t cw = w < gWidth ? w : gWidth, ch = h < gHeight ? h : gHeight;
	if (!scanout_format_known(fmt) && fmt != lastUnknownFormat) {
		lastUnknownFormat = fmt;
		xnu_wasm_log("xnu-wasm: display: surface %u has pixel format %08x, shown as BGRA (wasm_scanout.h)\n", surfaceID, fmt);
	}
	if (cw > bpr / scanout_bytes_per_pixel(fmt)) {
		cw = bpr / scanout_bytes_per_pixel(fmt);
	}
	for (uint32_t y = 0; y < ch; y++) {
		uint8_t *dst = gFB + (size_t)y * gWidth * 4;
		const uint8_t *src = (const uint8_t *)base + (size_t)y * bpr;
		if (fmt == SCANOUT_RGhA) {
			scanout_row(dst, src, cw, fmt);
		} else {
			bcopy(src, dst, (size_t)cw * 4);
		}
	}
	if (fmt != lastFormat) {
		xnu_wasm_log("xnu-wasm: display: surfaces of format %08x\n", fmt);
		lastFormat = fmt;
	}
	if (presents++ == 0) {
		xnu_wasm_log("xnu-wasm: display: first frame (surface %u, %ux%u, format %08x)\n", surfaceID, w, h, fmt);
	}
	xnu_host_fb_present(gFB, gWidth, gHeight, gWidth * 4);
}

/*
 * A plane above the scanout (layers 1-3): where it is and what it shows (NULL rectangles or surface 0: off). kern_SwapSetLayer
 * has clipped dst to the display and src with it; a rectangle without area is a layer outside of it.
 */
void
AppleParavirtDisplay::setPlane(uint32_t swap, uint32_t layer, uint32_t surfaceID, const int32_t *src, const int32_t *dst)
{
	Plane p;
	const void *pixels = NULL;
	bzero(&p, sizeof(p));
	p.layer = layer;
	p.displayWidth = gWidth;
	p.displayHeight = gHeight;
	if (surfaceID && src[2] > 0 && src[3] > 0 && dst[2] > 0 && dst[3] > 0 &&
	    xnu_wasm_surface_pixels(surfaceID, &pixels, &p.width, &p.height, &p.bytesPerRow, &p.pixelFormat) &&
	    src[0] >= 0 && src[1] >= 0 && (uint32_t)src[0] < p.width && (uint32_t)src[1] < p.height &&
	    (uint32_t)src[2] <= p.width - (uint32_t)src[0] && (uint32_t)src[3] <= p.height - (uint32_t)src[1] &&
	    p.width <= p.bytesPerRow / scanout_bytes_per_pixel(p.pixelFormat)) {
		p.flags = PLANE_VISIBLE;
		p.surface = surfaceID;
		bcopy(src, p.src, sizeof(p.src));
		bcopy(dst, p.dst, sizeof(p.dst));
		if (xnu_wasm_surface_origin(surfaceID, &p.seed, p.hot)) {
			p.flags |= PLANE_ORIGIN;
		}
	} else if (surfaceID && gFBTrace) {
		xnu_wasm_log("xnu-wasm: IOMFB: swap %u: layer %u surface %u (%ux%u) rects %d,%d %dx%d / %d,%d %dx%d: not shown\n", swap, layer, surfaceID,
		    p.width, p.height, src[0], src[1], src[2], src[3], dst[0], dst[1], dst[2], dst[3]);
	}
	if (!p.flags) {              /* off is one state, whatever was asked */
		bzero(&p, sizeof(p));
		p.layer = layer;
		p.displayWidth = gWidth;
		p.displayHeight = gHeight;
		pixels = NULL;
	}
	IOLockLock(lock);
	Plane *was = &planes[layer];
	bool wasOn = was->flags & PLANE_VISIBLE, on = p.flags & PLANE_VISIBLE;
	if ((wasOn || on) && bcmp(was, &p, sizeof(p)) != 0) {
		bool content = on && (!wasOn || was->surface != p.surface || was->seed != p.seed);
		uint32_t n = !on ? ++planeOffs : content ? ++planeSets : ++planeMoves;
		if (gFBTrace > 1 || (gFBTrace && (n & (n - 1)) == 0)) {
			xnu_wasm_log("xnu-wasm: IOMFB: swap %u: layer %u %s surface %u seed %u %ux%u format %08x rects %d,%d %dx%d / %d,%d %dx%d hot %d,%d%s (%u)\n",
			    swap, layer, !on ? "off" : content ? "set" : "moved", p.surface, p.seed, p.width, p.height, p.pixelFormat,
			    p.src[0], p.src[1], p.src[2], p.src[3], p.dst[0], p.dst[1], p.dst[2], p.dst[3], p.hot[0], p.hot[1],
			    (p.flags & PLANE_ORIGIN) ? "" : " (none)", n);
		}
		*was = p;
		xnu_host_fb_layer(&p, pixels);
	}
	IOLockUnlock(lock);
}

/* a client's VSync notifications; the timer runs while any client wants them */
void
AppleParavirtDisplay::setVSync(IOMobileFramebufferUserClient *client, bool on)
{
	IOLockLock(lock);
	int slot = -1, n = 0;
	for (int i = 0; i < 4; i++) {
		if (vsyncClients[i] == client) {
			slot = i;
		}
		n += vsyncClients[i] != NULL;
	}
	if (on && slot < 0) {
		for (int i = 0; i < 4; i++) {
			if (vsyncClients[i] == NULL) {
				vsyncClients[i] = client;
				if (n == 0) {
					vblTimer->setTimeoutMS(1000 / gVSyncHz);
				}
				break;
			}
		}
	} else if (!on && slot >= 0) {
		vsyncClients[slot] = NULL;
		if (n == 1) {
			vblTimer->cancelTimeout();
		}
	}
	IOLockUnlock(lock);
}

void
AppleParavirtDisplay::vbl(OSObject *owner, IOTimerEventSource *sender)
{
	AppleParavirtDisplay *self = (AppleParavirtDisplay *)owner;
	uint64_t t = mach_absolute_time();
	uint64_t args[6] = { (uint32_t)t, t >> 32, (uint32_t)t, t >> 32, 0, 0 };
	bool any = false;
	IOLockLock(self->lock);
	for (int i = 0; i < 4; i++) {
		if (self->vsyncClients[i]) {
			self->vsyncClients[i]->notify(5, args, 6);
			any = true;
		}
	}
	if (any) {
		sender->setTimeoutMS(1000 / gVSyncHz);
	}
	IOLockUnlock(self->lock);
}

bool
IOMobileFramebufferUserClient::initWithTask(task_t owningTask, void *securityID, UInt32 type)
{
	if (!IOUserClient::initWithTask(owningTask, securityID, type)) {
		return false;
	}
	task = owningTask;
	fb = NULL;
	anyPort = MACH_PORT_NULL;
	bzero(ports, sizeof(ports));
	bzero(callback, sizeof(callback));
	bzero(refcon, sizeof(refcon));
	bzero(logged, sizeof(logged));
	frameInfoMask = 0;
	swapID = 0;
	planes = false;
	lastFrameNs = 0;
	setProperty(kIOUserClientEntitlementsKey, kOSBooleanFalse);
	return true;
}

IOReturn
IOMobileFramebufferUserClient::clientClose(void)
{
	if (fb) {
		fb->setVSync(this, false);
		for (uint32_t i = 1; planes && i < 4; i++) {
			fb->setPlane(0, i, 0, NULL, NULL);
		}
		planes = false;
	}
	for (int i = 0; i < 8; i++) {
		if (ports[i] != MACH_PORT_NULL) {
			releaseNotificationPort(ports[i]);
			ports[i] = MACH_PORT_NULL;
		}
	}
	anyPort = MACH_PORT_NULL;
	terminate();
	return kIOReturnSuccess;
}

IOReturn
IOMobileFramebufferUserClient::registerNotificationPort(mach_port_t port, UInt32 type, io_user_reference_t refCon)
{
	FTRACE("IOMFB: notification port type %u\n", type);
	uint32_t t = type & 7;
	if (ports[t] != MACH_PORT_NULL) {
		releaseNotificationPort(ports[t]);
	}
	ports[t] = port;
	anyPort = port;
	return kIOReturnSuccess;
}

IOReturn
IOMobileFramebufferUserClient::registerNotificationPort(mach_port_t port, UInt32 type, UInt32 refCon)
{
	return registerNotificationPort(port, type, (io_user_reference_t)refCon);
}

/* a notification of `type` with args: callout(refcon, 0, args, n) in the client (IODispatchCalloutFromMessage) */
void
IOMobileFramebufferUserClient::notify(uint32_t type, const uint64_t *args, uint32_t n)
{
	uint32_t t = type & 7;
	mach_port_t port = ports[t] != MACH_PORT_NULL ? ports[t] : anyPort;
	if (!callback[t] || port == MACH_PORT_NULL) {
		return;
	}
	OSAsyncReference64 ref;
	bzero(ref, sizeof(ref));
	setAsyncReference64(ref, port, (mach_vm_address_t)callback[t], (io_user_reference_t)refcon[t], task);
	sendAsyncResult64WithOptions(ref, kIOReturnSuccess, (io_user_reference_t *)args, n, kIOUserNotifyOptionCanDrop);
}

/* the frame-info notification of a completed swap: {mask, id, the words the mask asks for} (XnuDisplay
 * do_swap_info_notify_gated): word 0 the time, word 1 the time since the last one */
void
IOMobileFramebufferUserClient::swapDone(uint32_t id)
{
	uint64_t now;
	absolutetime_to_nanoseconds(mach_absolute_time(), &now);
	uint64_t words[5] = { now, lastFrameNs ? now - lastFrameNs : 0, 0, 0, 0 };
	lastFrameNs = now;
	uint64_t args[12] = { frameInfoMask, id };
	uint32_t n = 2;
	for (unsigned w = 0; w < 5; w++) {
		if (!(frameInfoMask >> w & 1)) {
			continue;
		}
		if (frameInfoMask >> 31) {
			if (n + 2 > 12) {
				break;
			}
			args[n++] = (uint32_t)words[w];
			args[n++] = words[w] >> 32;
		} else {
			if (n + 1 > 12) {
				break;
			}
			args[n++] = words[w];
		}
	}
	notify(3, args, n);
}

static inline void
out1(IOExternalMethodArguments *a, uint64_t v)
{
	if (a->scalarOutputCount >= 1) {
		a->scalarOutput[0] = v;
		a->scalarOutputCount = 1;
	}
}

IOReturn
IOMobileFramebufferUserClient::externalMethod(uint32_t selector, IOExternalMethodArguments *a,
    IOExternalMethodDispatch *, OSObject *, void *)
{
	const uint64_t *in = a->scalarInput;
	uint32_t nin = a->scalarInputCount;
	if (selector < 128 && !(logged[selector / 32] & (1u << (selector % 32)))) {
		logged[selector / 32] |= 1u << (selector % 32);
		FTRACE("IOMFB: selector 0x%x (%u scalars in, %u out, struct %u -> %u)\n", selector, nin,
		    a->scalarOutputCount, a->structureInputSize, a->structureOutputSize);
	}
	for (uint32_t i = 0; i < a->scalarOutputCount; i++) {
		a->scalarOutput[i] = 0;
	}
	switch (selector) {
	case 0x04:                   /* SwapBegin -> swap id */
		swapID = (uint32_t)OSIncrementAtomic((volatile SInt32 *)&fb->lastSwap) + 1;   /* two clients swap: the cursor's thread has its own */
		out1(a, swapID);
		return kIOReturnSuccess;
	case 0x05: {                 /* SwapEnd: IOMFBSwapRec (0x588 bytes) */
		if (a->structureInputSize < 0xac) {
			return kIOReturnBadArgument;
		}
		const uint8_t *rec = (const uint8_t *)a->structureInput;
		uint32_t id = *(const uint32_t *)(rec + 0x98);
		uint32_t surface = *(const uint32_t *)(rec + 0x9c);
		if (fb->swaps++ < 3) {
			FTRACE("IOMFB: swap %u: layer 0 surface %u\n", id, surface);
		}
		/*
		 * the swap's fences (IOSurfaceSharedEvent ports in this task, IOMobileFramebufferSwapSetEvent*): wait
		 * events (4: +0x2a8 ports, +0x50 values) say the GPU has finished the layers; then the signal-on-glass
		 * (+0x2b8, +0x70) and signal events (4: +0x2bc, +0x78) once the frame is shown (the scanout is done
		 * with the previous surfaces at once here)
		 */
		bool fences = a->structureInputSize >= 0x2d0;
		for (int i = 0; fences && i < 4; i++) {
			uint32_t port = *(const uint32_t *)(rec + 0x2a8 + 4 * i);
			if (port && !xnu_wasm_shared_event_wait(task, port, *(const uint64_t *)(rec + 0x50 + 8 * i), 1000)) {
				FTRACE("IOMFB: swap %u: wait event %d (port 0x%x, value %llu) not signaled in 1 s\n", id, i, port,
				    *(const uint64_t *)(rec + 0x50 + 8 * i));
			}
		}
		if (surface) {
			fb->present(surface);
		}
		/*
		 * Four layers (kern_SwapSetLayer, 25G83): surfaces at +0x9c, source and destination rectangles of four
		 * int32 each at +0xac and +0x10c, the mask of layers this swap sets at +0x14c, of those it turns off (in
		 * both masks then) at +0x150. Layers a swap does not set stay as they are.
		 */
		if (a->structureInputSize >= 0x154) {
			uint32_t set = *(const uint32_t *)(rec + 0x14c), off = *(const uint32_t *)(rec + 0x150);
			for (uint32_t i = 1; i < 4; i++) {
				if (off & (1u << i)) {
					fb->setPlane(id, i, 0, NULL, NULL);
				} else if (set & (1u << i)) {
					planes = true;
					fb->setPlane(id, i, *(const uint32_t *)(rec + 0x9c + 4 * i), (const int32_t *)(rec + 0xac + 16 * i),
					    (const int32_t *)(rec + 0x10c + 16 * i));
				}
			}
		}
		if (fences) {
			uint32_t port = *(const uint32_t *)(rec + 0x2b8);
			if (port) {
				xnu_wasm_shared_event_signal(task, port, *(const uint64_t *)(rec + 0x70));
			}
			for (int i = 0; i < 4; i++) {
				port = *(const uint32_t *)(rec + 0x2bc + 4 * i);
				if (port) {
					xnu_wasm_shared_event_signal(task, port, *(const uint64_t *)(rec + 0x78 + 8 * i));
				}
			}
		}
		swapDone(id);
		return kIOReturnSuccess;
	}
	case 0x06:                   /* SwapWait(id, options, timeout): swaps complete at SwapEnd */
		return kIOReturnSuccess;
	case 0x07:                   /* GetID */
		out1(a, 0);
		return kIOReturnSuccess;
	case 0x08:                   /* GetDisplaySize */
		if (a->scalarOutputCount >= 2) {
			a->scalarOutput[0] = gWidth;
			a->scalarOutput[1] = gHeight;
			a->scalarOutputCount = 2;
		}
		return kIOReturnSuccess;
	case 0x0c: {                 /* RequestPowerChange(on): then a power notification */
		uint64_t on = nin ? in[0] : 1;
		uint64_t args[1] = { on };
		notify(1, args, 1);
		return kIOReturnSuccess;
	}
	case 0x12:                   /* IsMainDisplay */
		out1(a, 1);
		return kIOReturnSuccess;
	case 0x17:                   /* SetDigitalOutMode(color, timing) */
		if (nin >= 2 && (in[0] != kColorID || in[1] != kTimingID)) {
			FTRACE("IOMFB: SetDigitalOutMode(%llu, %llu): not a published mode\n", in[0], in[1]);
		}
		return kIOReturnSuccess;
	case 0x19:                   /* GetDigitalOutState: connected (0 = unplugged) */
		out1(a, 1);
		return kIOReturnSuccess;
	case 0x1c:                   /* GetDotPitch */
		out1(a, 76);
		return kIOReturnSuccess;
	case 0x5a: {                 /* GetDotPitchFloat */
		float f = 76.0f;
		uint32_t bits;
		bcopy(&f, &bits, sizeof(bits));
		out1(a, bits);
		return kIOReturnSuccess;
	}
	case 0x1d:                   /* GetDisplayArea */
		if (a->structureOutput && a->structureOutputSize) {
			bzero(a->structureOutput, a->structureOutputSize);
		}
		return kIOReturnSuccess;
	case 0x48: {                 /* Enable/DisableNotifications {callback, refcon, type, 0} */
		if (nin < 3) {
			return kIOReturnBadArgument;
		}
		uint32_t t = (uint32_t)in[2] & 7;
		callback[t] = in[0];
		refcon[t] = in[1];
		FTRACE("IOMFB: notifications type %u %s\n", t, in[0] ? "on" : "off");
		if (t == 0 && in[0]) {   /* hot plug: the display is there */
			uint64_t args[1] = { 1 };
			notify(0, args, 1);
		}
		if (t == 5) {
			fb->setVSync(this, in[0] != 0);
		}
		return kIOReturnSuccess;
	}
	case 0x49:                   /* ChangeFrameInfo {3, mask} */
		if (nin >= 2) {
			frameInfoMask = (uint32_t)in[1];
		}
		return kIOReturnSuccess;
	case 0x4a:                   /* SupportedFrameInfo: no frame-info keys (XnuDisplay) */
		return kIOReturnUnsupported;
	case 0x4d:                   /* GetCurrentAbsoluteTime */
		out1(a, mach_absolute_time());
		return kIOReturnSuccess;
	case 0x51: case 0x5b: case 0x5c: case 0x34:   /* swap cancel / get current -> current id */
		out1(a, fb->lastSwap);
		return kIOReturnSuccess;
	case 0x03:                   /* GetLayerDefaultSurface */
		return kIOReturnUnsupported;
	default:
		/* flags, gamma, color remap, matrices, brightness, statistics, parameters,
		 * clamshell...: success, outputs zero */
		return kIOReturnSuccess;
	}
}

/* the scanout before any swap: a test pattern, shown once at start */
static void
fb_pattern(void)
{
	for (uint32_t y = 0; y < gHeight; y++) {
		uint8_t *row = gFB + (size_t)y * gWidth * 4;
		for (uint32_t x = 0; x < gWidth; x++) {
			uint8_t *p = row + x * 4;
			uint32_t band = x * 8 / gWidth;   /* eight vertical color bars */
			p[0] = (band & 1) ? 0xc0 : 0x20;  /* B */
			p[1] = (band & 2) ? 0xc0 : 0x20;  /* G */
			p[2] = (band & 4) ? 0xc0 : 0x20;  /* R */
			p[3] = 0xff;
			if (((x ^ y) & 63) == 0) {
				p[0] = p[1] = p[2] = 0xff;
			}
		}
	}
}

/* XNUWasmPlatform::start -> here */
extern "C" void
xnu_wasm_display_publish(IOService *parent)
{
	uint32_t v = 0;
	if (PE_parse_boot_argn("wasm_fb_trace", &v, sizeof(v))) {
		gFBTrace = (int)v;
	}
	if (PE_parse_boot_argn("wasm_fb_cursor", &v, sizeof(v))) {
		gFBCursor = v != 0;
	}
	if (PE_parse_boot_argn("wasm_vsync_hz", &v, sizeof(v)) && v >= 1 && v <= kRefreshHz) {
		gVSyncHz = v;
	}
	char size[32];
	if (PE_parse_boot_argn("wasm_fb", size, sizeof(size))) {   /* wasm_fb=WIDTHxHEIGHT */
		uint32_t w = 0, h = 0;
		const char *p = size;
		while (*p >= '0' && *p <= '9') {
			w = w * 10 + (uint32_t)(*p++ - '0');
		}
		if (*p == 'x') {
			p++;
		}
		while (*p >= '0' && *p <= '9') {
			h = h * 10 + (uint32_t)(*p++ - '0');
		}
		if (w >= 320 && h >= 200 && w <= 4096 && h <= 4096) {
			gWidth = w & ~15u;
			gHeight = h;
		}
	}
	gFB = (uint8_t *)IOMallocData((size_t)gWidth * gHeight * 4);
	if (gFB == NULL) {
		panic("xnu-wasm: no memory for a %ux%u framebuffer", gWidth, gHeight);
	}
	fb_pattern();
	xnu_host_fb_present(gFB, gWidth, gHeight, gWidth * 4);

	AppleParavirtGPU *gpu = OSTypeAlloc(AppleParavirtGPU);
	if (gpu == NULL || !gpu->init() || !gpu->attach(parent)) {
		panic("xnu-wasm: cannot create AppleParavirtGPU");
	}
	gpu->setProperty("DisplayPortCount", 1ULL, 32);
	gpu->registerService();
	AppleParavirtDisplay *disp = OSTypeAlloc(AppleParavirtDisplay);
	if (disp == NULL || !disp->init() || !disp->attach(gpu) || !disp->start(gpu)) {
		panic("xnu-wasm: cannot create the display");
	}
	xnu_wasm_log("xnu-wasm: display %ux%u (AppleParavirtDisplay)\n", gWidth, gHeight);
	/* the Metal device's IOAccelerator sits on the GPU node (XNUWasmAccelerator.cpp) */
	xnu_wasm_accelerator_publish(gpu);
}
