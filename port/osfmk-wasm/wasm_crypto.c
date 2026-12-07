/*
 * The kernel's crypto functions. On Apple builds the corecrypto kext (not open
 * source) fills g_crypto_funcs with register_crypto_functions(). XNU itself
 * carries part of corecrypto (osfmk/corecrypto: the generic digest/HMAC code,
 * SHA-256, HMAC-DRBG); this file adds the digests it lacks, in plain C
 * against the same ccdigest_info interface:
 *
 *   SHA-1 (code directories of older binaries), SHA-384/512 (entropy pool,
 *   code directories), MD5 (UUIDs, legacy callers)
 *
 * plus the newer crypto_digest_* / crypto_hmac_* / crypto_random_* entries.
 * Ciphers (AES, DES) and RSA stay NULL until something needs them: a NULL
 * entry traps with a backtrace.
 */
#include <corecrypto/ccdigest.h>
#include <corecrypto/ccdigest_priv.h>
#include <corecrypto/cchmac.h>
#include <corecrypto/ccsha1.h>
#include <corecrypto/ccsha2.h>
#include <corecrypto/ccmode.h>
#include <corecrypto/ccaes.h>
#include <corecrypto/ccrng.h>
#include <libkern/crypto/register_crypto.h>
#include <libkern/crypto/rand.h>
#include <kern/debug.h>
#include <string.h>

__attribute__((import_module("xnu_host"), import_name("random_bytes")))
extern void xnu_host_random_bytes(void *buf, unsigned long len);
__attribute__((import_module("xnu_host"), import_name("sha256")))
extern int xnu_host_sha256(const void *data, unsigned long len, void *out);

int
xnu_wasm_sha256_oneshot(const void *data, size_t len, unsigned char *digest)
{
	return len >= 64 && xnu_host_sha256(data, len, digest) != 0;
}

static void
wasm_ccdigest(const struct ccdigest_info *di, size_t len, const void *data, void *digest)
{
	if (di == ccsha256_di() && len >= 64 && xnu_host_sha256(data, len, digest) != 0) {
		return;
	}
	ccdigest(di, len, data, digest);
}

/* ---- helpers ---- */

static inline uint32_t rol32(uint32_t x, int n) { return (x << n) | (x >> (32 - n)); }
static inline uint32_t ror32(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }
static inline uint64_t ror64(uint64_t x, int n) { return (x >> n) | (x << (64 - n)); }
static inline uint32_t ld32be(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static inline uint32_t ld32le(const uint8_t *p) { return (uint32_t)p[3] << 24 | (uint32_t)p[2] << 16 | (uint32_t)p[1] << 8 | p[0]; }
static inline uint64_t ld64be(const uint8_t *p) { return (uint64_t)ld32be(p) << 32 | ld32be(p + 4); }
static inline void st32be(uint8_t *p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }
static inline void st32le(uint8_t *p, uint32_t v) { p[3] = v >> 24; p[2] = v >> 16; p[1] = v >> 8; p[0] = v; }
static inline void st64be(uint8_t *p, uint64_t v) { st32be(p, v >> 32); st32be(p + 4, (uint32_t)v); }

/*
 * Merkle-Damgard finish shared by the digests below: pad with 0x80, zeros,
 * then the bit length (len_bytes wide, big or little endian), and copy out
 * output_size bytes of state words (word_bytes wide, big or little endian).
 */
static void
md_final(const struct ccdigest_info *di, ccdigest_ctx_t ctx, unsigned char *digest,
    unsigned len_bytes, bool big_endian, unsigned word_bytes)
{
	const size_t bs = di->block_size;
	if (ccdigest_num(di, ctx) >= bs) {
		ccdigest_num(di, ctx) = 0;
	}
	ccdigest_di_decl(di, tmp);
	memcpy(tmp, ctx, ccdigest_di_size(di));

	uint64_t nbits = ccdigest_nbits(di, tmp) + (uint64_t)ccdigest_num(di, tmp) * 8;
	uint8_t *data = ccdigest_data(di, tmp);
	unsigned num = ccdigest_num(di, tmp);
	data[num++] = 0x80;
	if (num > bs - len_bytes) {
		memset(data + num, 0, bs - num);
		di->compress(ccdigest_state(di, tmp), 1, data);
		num = 0;
	}
	memset(data + num, 0, bs - num);
	if (big_endian) {
		st64be(data + bs - 8, nbits);   /* upper bits of a 128-bit length stay 0 */
	} else {
		st32le(data + bs - 8, (uint32_t)nbits);
		st32le(data + bs - 4, (uint32_t)(nbits >> 32));
	}
	di->compress(ccdigest_state(di, tmp), 1, data);

	for (size_t i = 0; i < di->output_size; i += word_bytes) {
		if (word_bytes == 8) {
			uint8_t w[8];
			st64be(w, ccdigest_u64(ccdigest_state(di, tmp))[i / 8]);
			memcpy(digest + i, w, di->output_size - i < 8 ? di->output_size - i : 8);
		} else if (big_endian) {
			st32be(digest + i, ccdigest_u32(ccdigest_state(di, tmp))[i / 4]);
		} else {
			st32le(digest + i, ccdigest_u32(ccdigest_state(di, tmp))[i / 4]);
		}
	}
	memset(tmp, 0, ccdigest_di_size(di));
}

/* ---- SHA-1 ---- */

static void
sha1_compress(ccdigest_state_t state, size_t nblocks, const void *in)
{
	uint32_t *h = ccdigest_u32(state);
	const uint8_t *p = in;
	while (nblocks--) {
		uint32_t w[80], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
		for (int i = 0; i < 16; i++) {
			w[i] = ld32be(p + 4 * i);
		}
		for (int i = 16; i < 80; i++) {
			w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
		}
		for (int i = 0; i < 80; i++) {
			uint32_t f, k;
			if (i < 20) {
				f = (b & c) | (~b & d); k = 0x5a827999;
			} else if (i < 40) {
				f = b ^ c ^ d; k = 0x6ed9eba1;
			} else if (i < 60) {
				f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc;
			} else {
				f = b ^ c ^ d; k = 0xca62c1d6;
			}
			uint32_t t = rol32(a, 5) + f + e + k + w[i];
			e = d; d = c; c = rol32(b, 30); b = a; a = t;
		}
		h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
		p += 64;
	}
}

static void
sha1_final(const struct ccdigest_info *di, ccdigest_ctx_t ctx, unsigned char *digest)
{
	md_final(di, ctx, digest, 8, true, 4);
}

static const uint32_t sha1_initial_state[5] = { 0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0 };

const struct ccdigest_info ccsha1_ltc_di = {
	.output_size = CCSHA1_OUTPUT_SIZE,
	.state_size = CCSHA1_STATE_SIZE,
	.block_size = CCSHA1_BLOCK_SIZE,
	.initial_state = sha1_initial_state,
	.compress = sha1_compress,
	.final = sha1_final,
};

/* ccsha1_di() comes from bsd/nfs/gss/ccrypto.c (reads g_crypto_funcs) */

/* ---- SHA-384 / SHA-512 ---- */

static const uint64_t sha512_K[80] = {
	0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc, 0x3956c25bf348b538,
	0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118, 0xd807aa98a3030242, 0x12835b0145706fbe,
	0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2, 0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235,
	0xc19bf174cf692694, 0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
	0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5, 0x983e5152ee66dfab,
	0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4, 0xc6e00bf33da88fc2, 0xd5a79147930aa725,
	0x06ca6351e003826f, 0x142929670a0e6e70, 0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed,
	0x53380d139d95b3df, 0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
	0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30, 0xd192e819d6ef5218,
	0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8, 0x19a4c116b8d2d0c8, 0x1e376c085141ab53,
	0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8, 0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373,
	0x682e6ff3d6b2b8a3, 0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
	0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b, 0xca273eceea26619c,
	0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178, 0x06f067aa72176fba, 0x0a637dc5a2c898a6,
	0x113f9804bef90dae, 0x1b710b35131c471b, 0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc,
	0x431d67c49c100d4c, 0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817,
};

static void
sha512_compress(ccdigest_state_t state, size_t nblocks, const void *in)
{
	uint64_t *h = ccdigest_u64(state);
	const uint8_t *p = in;
	while (nblocks--) {
		uint64_t w[80], v[8];
		for (int i = 0; i < 16; i++) {
			w[i] = ld64be(p + 8 * i);
		}
		for (int i = 16; i < 80; i++) {
			uint64_t s0 = ror64(w[i - 15], 1) ^ ror64(w[i - 15], 8) ^ (w[i - 15] >> 7);
			uint64_t s1 = ror64(w[i - 2], 19) ^ ror64(w[i - 2], 61) ^ (w[i - 2] >> 6);
			w[i] = w[i - 16] + s0 + w[i - 7] + s1;
		}
		memcpy(v, h, sizeof(v));
		for (int i = 0; i < 80; i++) {
			uint64_t S1 = ror64(v[4], 14) ^ ror64(v[4], 18) ^ ror64(v[4], 41);
			uint64_t ch = (v[4] & v[5]) ^ (~v[4] & v[6]);
			uint64_t t1 = v[7] + S1 + ch + sha512_K[i] + w[i];
			uint64_t S0 = ror64(v[0], 28) ^ ror64(v[0], 34) ^ ror64(v[0], 39);
			uint64_t maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
			uint64_t t2 = S0 + maj;
			v[7] = v[6]; v[6] = v[5]; v[5] = v[4]; v[4] = v[3] + t1;
			v[3] = v[2]; v[2] = v[1]; v[1] = v[0]; v[0] = t1 + t2;
		}
		for (int i = 0; i < 8; i++) {
			h[i] += v[i];
		}
		p += 128;
	}
}

static void
sha512_final(const struct ccdigest_info *di, ccdigest_ctx_t ctx, unsigned char *digest)
{
	md_final(di, ctx, digest, 16, true, 8);
}

static const uint64_t sha512_initial_state[8] = {
	0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
	0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
};
static const uint64_t sha384_initial_state[8] = {
	0xcbbb9d5dc1059ed8, 0x629a292a367cd507, 0x9159015a3070dd17, 0x152fecd8f70e5939,
	0x67332667ffc00b31, 0x8eb44a8768581511, 0xdb0c2e0d64f98fa7, 0x47b5481dbefa4fa4,
};

#if !defined(XNU_WASM_BASE_121)   /* xnu-12377.121 ships corecrypto ccsha512_ltc_di/ccsha512_di in C */
const struct ccdigest_info ccsha512_ltc_di = {
	.output_size = CCSHA512_OUTPUT_SIZE,
	.state_size = CCSHA512_STATE_SIZE,
	.block_size = CCSHA512_BLOCK_SIZE,
	.initial_state = sha512_initial_state,
	.compress = sha512_compress,
	.final = sha512_final,
};
#endif

const struct ccdigest_info ccsha384_ltc_di = {
	.output_size = CCSHA384_OUTPUT_SIZE,
	.state_size = CCSHA512_STATE_SIZE,
	.block_size = CCSHA512_BLOCK_SIZE,
	.initial_state = sha384_initial_state,
	.compress = sha512_compress,
	.final = sha512_final,
};

#if !defined(XNU_WASM_BASE_121)
const struct ccdigest_info *
ccsha512_di(void)
{
	return &ccsha512_ltc_di;
}
#endif

const struct ccdigest_info *
ccsha384_di(void)
{
	return &ccsha384_ltc_di;
}

/* ---- MD5 ---- */

static const uint32_t md5_K[64] = {
	0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
	0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
	0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
	0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
	0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
	0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
	0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
	0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
};
static const uint8_t md5_R[64] = {
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
};

static void
md5_compress(ccdigest_state_t state, size_t nblocks, const void *in)
{
	uint32_t *h = ccdigest_u32(state);
	const uint8_t *p = in;
	while (nblocks--) {
		uint32_t m[16], a = h[0], b = h[1], c = h[2], d = h[3];
		for (int i = 0; i < 16; i++) {
			m[i] = ld32le(p + 4 * i);
		}
		for (int i = 0; i < 64; i++) {
			uint32_t f; int g;
			if (i < 16) {
				f = (b & c) | (~b & d); g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c); g = (5 * i + 1) & 15;
			} else if (i < 48) {
				f = b ^ c ^ d; g = (3 * i + 5) & 15;
			} else {
				f = c ^ (b | ~d); g = (7 * i) & 15;
			}
			uint32_t t = d;
			d = c; c = b;
			b = b + rol32(a + f + md5_K[i] + m[g], md5_R[i]);
			a = t;
		}
		h[0] += a; h[1] += b; h[2] += c; h[3] += d;
		p += 64;
	}
}

static void
md5_final(const struct ccdigest_info *di, ccdigest_ctx_t ctx, unsigned char *digest)
{
	md_final(di, ctx, digest, 8, false, 4);
}

static const uint32_t md5_initial_state[4] = { 0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476 };

const struct ccdigest_info ccmd5_ltc_di = {
	.output_size = 16,
	.state_size = 16,
	.block_size = 64,
	.initial_state = md5_initial_state,
	.compress = md5_compress,
	.final = md5_final,
};


/* ---- AES (FIPS-197, byte oriented) in ECB and CBC modes ---- */

struct wasm_aes {
	uint32_t nr;            /* rounds: 10, 12, 14 */
	uint8_t rk[240];        /* expanded key */
};
_Static_assert(sizeof(struct wasm_aes) <= 280, "fits AES_CBC_CTX_MAX_SIZE (libkern/crypto/aes.h)");

static uint8_t aes_sbox[256], aes_inv_sbox[256];

static inline uint8_t xt(uint8_t x) { return (uint8_t)((x << 1) ^ ((x & 0x80) ? 0x1b : 0)); }
static uint8_t
gmul(uint8_t a, uint8_t b)
{
	uint8_t p = 0;
	while (b) {
		if (b & 1) {
			p ^= a;
		}
		a = xt(a);
		b >>= 1;
	}
	return p;
}

static void
aes_tables(void)
{
	if (aes_sbox[0] == 0x63) {
		return;
	}
	/* S-box from the multiplicative inverse in GF(2^8) and the affine map */
	for (int i = 0; i < 256; i++) {
		uint8_t inv = 0;
		for (int j = 1; j < 256 && i; j++) {
			if (gmul((uint8_t)i, (uint8_t)j) == 1) {
				inv = (uint8_t)j;
				break;
			}
		}
		uint8_t s = inv, x = inv;
		for (int k = 0; k < 4; k++) {
			x = (uint8_t)((x << 1) | (x >> 7));
			s ^= x;
		}
		s ^= 0x63;
		aes_sbox[i] = s;
		aes_inv_sbox[s] = (uint8_t)i;
	}
}

static int
aes_expand(struct wasm_aes *a, size_t key_len, const uint8_t *key)
{
	if (key_len != 16 && key_len != 24 && key_len != 32) {
		return -1;
	}
	aes_tables();
	unsigned nk = (unsigned)key_len / 4, nr = nk + 6, total = 4 * (nr + 1);
	uint8_t rcon = 1;
	a->nr = nr;
	memcpy(a->rk, key, key_len);
	for (unsigned i = nk; i < total; i++) {
		uint8_t t[4];
		memcpy(t, &a->rk[4 * (i - 1)], 4);
		if (i % nk == 0) {
			uint8_t u = t[0];
			t[0] = aes_sbox[t[1]] ^ rcon; t[1] = aes_sbox[t[2]]; t[2] = aes_sbox[t[3]]; t[3] = aes_sbox[u];
			rcon = xt(rcon);
		} else if (nk > 6 && i % nk == 4) {
			for (int k = 0; k < 4; k++) {
				t[k] = aes_sbox[t[k]];
			}
		}
		for (int k = 0; k < 4; k++) {
			a->rk[4 * i + k] = a->rk[4 * (i - nk) + k] ^ t[k];
		}
	}
	return 0;
}

static void
aes_encrypt_block(const struct wasm_aes *a, const uint8_t *in, uint8_t *out)
{
	uint8_t s[16], t[16];
	for (int i = 0; i < 16; i++) {
		s[i] = in[i] ^ a->rk[i];
	}
	for (unsigned r = 1; r <= a->nr; r++) {
		for (int i = 0; i < 16; i++) {          /* SubBytes + ShiftRows */
			t[i] = aes_sbox[s[(i + 4 * (i % 4)) % 16]];
		}
		if (r != a->nr) {                       /* MixColumns */
			for (int c = 0; c < 4; c++) {
				uint8_t *q = &t[4 * c], a0 = q[0], a1 = q[1], a2 = q[2], a3 = q[3];
				q[0] = xt(a0) ^ (xt(a1) ^ a1) ^ a2 ^ a3;
				q[1] = a0 ^ xt(a1) ^ (xt(a2) ^ a2) ^ a3;
				q[2] = a0 ^ a1 ^ xt(a2) ^ (xt(a3) ^ a3);
				q[3] = (xt(a0) ^ a0) ^ a1 ^ a2 ^ xt(a3);
			}
		}
		for (int i = 0; i < 16; i++) {
			s[i] = t[i] ^ a->rk[16 * r + i];
		}
	}
	memcpy(out, s, 16);
}

static void
aes_decrypt_block(const struct wasm_aes *a, const uint8_t *in, uint8_t *out)
{
	uint8_t s[16], t[16];
	for (int i = 0; i < 16; i++) {
		s[i] = in[i] ^ a->rk[16 * a->nr + i];
	}
	for (unsigned r = a->nr; r >= 1; r--) {
		for (int i = 0; i < 16; i++) {          /* InvShiftRows + InvSubBytes */
			t[(i + 4 * (i % 4)) % 16] = aes_inv_sbox[s[i]];
		}
		for (int i = 0; i < 16; i++) {
			t[i] ^= a->rk[16 * (r - 1) + i];
		}
		if (r != 1) {                           /* InvMixColumns */
			for (int c = 0; c < 4; c++) {
				uint8_t *q = &t[4 * c], a0 = q[0], a1 = q[1], a2 = q[2], a3 = q[3];
				q[0] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
				q[1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
				q[2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
				q[3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
			}
		}
		memcpy(s, t, 16);
	}
	memcpy(out, s, 16);
}

static int
aes_ecb_init(const struct ccmode_ecb *m __unused, ccecb_ctx *ctx, size_t key_len, const void *key)
{
	return aes_expand((struct wasm_aes *)(void *)ctx, key_len, key);
}

static int
aes_ecb_enc(const ccecb_ctx *ctx, size_t nblocks, const void *in, void *out)
{
	for (size_t i = 0; i < nblocks; i++) {
		aes_encrypt_block((const struct wasm_aes *)(const void *)ctx, (const uint8_t *)in + 16 * i, (uint8_t *)out + 16 * i);
	}
	return 0;
}

static int
aes_ecb_dec(const ccecb_ctx *ctx, size_t nblocks, const void *in, void *out)
{
	for (size_t i = 0; i < nblocks; i++) {
		aes_decrypt_block((const struct wasm_aes *)(const void *)ctx, (const uint8_t *)in + 16 * i, (uint8_t *)out + 16 * i);
	}
	return 0;
}

static int
aes_cbc_init(const struct ccmode_cbc *m __unused, cccbc_ctx *ctx, size_t key_len, const void *key)
{
	return aes_expand((struct wasm_aes *)(void *)ctx, key_len, key);
}

static int
aes_cbc_enc(const cccbc_ctx *ctx, cccbc_iv *ivp, size_t nblocks, const void *in, void *out)
{
	uint8_t *iv = (uint8_t *)(void *)ivp, b[16];
	for (size_t i = 0; i < nblocks; i++) {
		for (int k = 0; k < 16; k++) {
			b[k] = ((const uint8_t *)in)[16 * i + k] ^ iv[k];
		}
		aes_encrypt_block((const struct wasm_aes *)(const void *)ctx, b, (uint8_t *)out + 16 * i);
		memcpy(iv, (uint8_t *)out + 16 * i, 16);
	}
	return 0;
}

static int
aes_cbc_dec(const cccbc_ctx *ctx, cccbc_iv *ivp, size_t nblocks, const void *in, void *out)
{
	uint8_t *iv = (uint8_t *)(void *)ivp, c[16];
	for (size_t i = 0; i < nblocks; i++) {
		memcpy(c, (const uint8_t *)in + 16 * i, 16);
		aes_decrypt_block((const struct wasm_aes *)(const void *)ctx, c, (uint8_t *)out + 16 * i);
		for (int k = 0; k < 16; k++) {
			((uint8_t *)out)[16 * i + k] ^= iv[k];
		}
		memcpy(iv, c, 16);
	}
	return 0;
}

static const struct ccmode_ecb wasm_aes_ecb_encrypt = {
	.size = sizeof(struct wasm_aes), .block_size = 16, .init = aes_ecb_init, .ecb = aes_ecb_enc,
};
static const struct ccmode_ecb wasm_aes_ecb_decrypt = {
	.size = sizeof(struct wasm_aes), .block_size = 16, .init = aes_ecb_init, .ecb = aes_ecb_dec,
};
static const struct ccmode_cbc wasm_aes_cbc_encrypt = {
	.size = sizeof(struct wasm_aes), .block_size = 16, .init = aes_cbc_init, .cbc = aes_cbc_enc,
};
static const struct ccmode_cbc wasm_aes_cbc_decrypt = {
	.size = sizeof(struct wasm_aes), .block_size = 16, .init = aes_cbc_init, .cbc = aes_cbc_dec,
};

/* ---- generic entry points ---- */

static void
wasm_ccdigest_final(const struct ccdigest_info *di, ccdigest_ctx_t ctx, void *digest)
{
	di->final(di, ctx, digest);
}

void
ccdigest(const struct ccdigest_info *di, size_t len, const void *data, void *digest)
{
	ccdigest_di_decl(di, ctx);
	ccdigest_init(di, ctx);
	ccdigest_update(di, ctx, len, data);
	di->final(di, ctx, digest);
	memset(ctx, 0, ccdigest_di_size(di));
}

/* ---- crypto_random_* (kmem's randomized slot choice, ...) ---- */

static void
wasm_random_generate(crypto_random_ctx_t ctx __unused, void *random, size_t size)
{
	xnu_host_random_bytes(random, size);
}

static void
wasm_random_uniform(crypto_random_ctx_t ctx __unused, uint64_t bound, uint64_t *random)
{
	/* rejection sampling: uniform in [0, bound) */
	uint64_t r, lim = bound ? (UINT64_MAX - (UINT64_MAX % bound)) : 0;
	do {
		xnu_host_random_bytes(&r, sizeof(r));
	} while (bound && r >= lim);
	*random = bound ? r % bound : 0;
}

/* ccrng(): the generator behind cc_rand_generate() and corecrypto users */
static int
wasm_ccrng_generate(struct ccrng_state *rng __unused, size_t n, void *out)
{
	xnu_host_random_bytes(out, n);
	return 0;
}

static struct ccrng_state wasm_ccrng_state = { .generate = wasm_ccrng_generate };

static struct ccrng_state *
wasm_ccrng(int *error)
{
	if (error) {
		*error = 0;
	}
	return &wasm_ccrng_state;
}

static size_t
wasm_random_kmem_ctx_size(void)
{
	return 16;
}

static void
wasm_random_kmem_init(crypto_random_ctx_t ctx)
{
	memset(ctx, 0, 16);
}

/* ---- crypto_digest_* / crypto_hmac_* (algorithm by number) ---- */

static const struct ccdigest_info *
alg_di(crypto_digest_alg_t alg)
{
	switch (alg) {
	case CRYPTO_DIGEST_ALG_MD5: return &ccmd5_ltc_di;
	case CRYPTO_DIGEST_ALG_SHA1: return &ccsha1_ltc_di;
	case CRYPTO_DIGEST_ALG_SHA256: return ccsha256_di();
	case CRYPTO_DIGEST_ALG_SHA384: return &ccsha384_ltc_di;
	case CRYPTO_DIGEST_ALG_SHA512: return &ccsha512_ltc_di;
	default: panic("xnu-wasm: crypto: digest algorithm %u", alg);
	}
}

static void
copy_digest(const struct ccdigest_info *di, const uint8_t *full, void *out, size_t out_size)
{
	memcpy(out, full, out_size < di->output_size ? out_size : di->output_size);
}

static size_t
wasm_digest_ctx_size(crypto_digest_alg_t alg)
{
	return ccdigest_di_size(alg_di(alg));
}

static void
wasm_digest_init(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused)
{
	ccdigest_init(alg_di(alg), ctx);
}

static void
wasm_digest_update(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, const void *data, size_t n)
{
	ccdigest_update(alg_di(alg), ctx, n, data);
}

static void
wasm_digest_final(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, void *digest, size_t digest_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	di->final(di, ctx, full);
	copy_digest(di, full, digest, digest_size);
}

static void
wasm_digest(crypto_digest_alg_t alg, const void *data, size_t n, void *digest, size_t digest_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	wasm_ccdigest(di, n, data, full);
	copy_digest(di, full, digest, digest_size);
}

static size_t
wasm_hmac_ctx_size(crypto_digest_alg_t alg)
{
	return cchmac_di_size(alg_di(alg));
}

static void
wasm_hmac_init(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, const void *key, size_t key_size)
{
	cchmac_init(alg_di(alg), ctx, key_size, key);
}

static void
wasm_hmac_update(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, const void *data, size_t n)
{
	cchmac_update(alg_di(alg), ctx, n, data);
}

static void
wasm_hmac_final_generate(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, void *tag, size_t tag_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	cchmac_final(di, ctx, full);
	copy_digest(di, full, tag, tag_size);
}

static bool
wasm_hmac_final_verify(crypto_digest_alg_t alg, void *ctx, size_t ctx_size __unused, const void *tag, size_t tag_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	cchmac_final(di, ctx, full);
	return tag_size <= di->output_size && cc_cmp_safe(tag_size, full, tag) == 0;
}

static void
wasm_hmac_generate(crypto_digest_alg_t alg, const void *key, size_t key_size, const void *data, size_t n,
    void *tag, size_t tag_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	cchmac(di, key_size, key, n, data, full);
	copy_digest(di, full, tag, tag_size);
}

static bool
wasm_hmac_verify(crypto_digest_alg_t alg, const void *key, size_t key_size, const void *data, size_t n,
    const void *tag, size_t tag_size)
{
	const struct ccdigest_info *di = alg_di(alg);
	uint8_t full[64];
	cchmac(di, key_size, key, n, data, full);
	return tag_size <= di->output_size && cc_cmp_safe(tag_size, full, tag) == 0;
}

static struct crypto_functions wasm_crypto_funcs;

/* wasm_init.c, before the PRNG: what corecrypto's start does */
void
xnu_wasm_crypto_register(void)
{
	struct crypto_functions *f = &wasm_crypto_funcs;
	f->ccdigest_init_fn = ccdigest_init;
	f->ccdigest_update_fn = ccdigest_update;
	f->ccdigest_final_fn = wasm_ccdigest_final;
	f->ccdigest_fn = wasm_ccdigest;
	f->ccmd5_di = &ccmd5_ltc_di;
	f->ccsha1_di = &ccsha1_ltc_di;
	f->ccsha256_di = ccsha256_di();
	f->ccsha384_di = &ccsha384_ltc_di;
	f->ccsha512_di = &ccsha512_ltc_di;
	f->cchmac_init_fn = cchmac_init;
	f->cchmac_update_fn = cchmac_update;
	f->cchmac_final_fn = cchmac_final;
	f->cchmac_fn = cchmac;
	f->ccaes_ecb_encrypt = &wasm_aes_ecb_encrypt;
	f->ccaes_ecb_decrypt = &wasm_aes_ecb_decrypt;
	f->ccaes_cbc_encrypt = &wasm_aes_cbc_encrypt;
	f->ccaes_cbc_decrypt = &wasm_aes_cbc_decrypt;
	f->ccrng_fn = wasm_ccrng;
	f->random_generate_fn = wasm_random_generate;
	f->random_uniform_fn = wasm_random_uniform;
	f->random_kmem_ctx_size_fn = wasm_random_kmem_ctx_size;
	f->random_kmem_init_fn = wasm_random_kmem_init;
	f->digest_ctx_size_fn = wasm_digest_ctx_size;
	f->digest_init_fn = wasm_digest_init;
	f->digest_update_fn = wasm_digest_update;
	f->digest_final_fn = wasm_digest_final;
	f->digest_fn = wasm_digest;
	f->hmac_ctx_size_fn = wasm_hmac_ctx_size;
	f->hmac_init_fn = wasm_hmac_init;
	f->hmac_update_fn = wasm_hmac_update;
	f->hmac_final_generate_fn = wasm_hmac_final_generate;
	f->hmac_final_verify_fn = wasm_hmac_final_verify;
	f->hmac_generate_fn = wasm_hmac_generate;
	f->hmac_verify_fn = wasm_hmac_verify;
	register_crypto_functions(f);
}

/* Known-answer check (boot-arg wasm_crypto_selftest), digests of "abc". */
int
xnu_wasm_crypto_selftest(void)
{
	static const struct { const struct ccdigest_info *di; uint8_t first4[4]; } kat[] = {
		{ &ccmd5_ltc_di, { 0x90, 0x01, 0x50, 0x98 } },
		{ &ccsha1_ltc_di, { 0xa9, 0x99, 0x3e, 0x36 } },
		{ &ccsha384_ltc_di, { 0xcb, 0x00, 0x75, 0x3f } },
		{ &ccsha512_ltc_di, { 0xdd, 0xaf, 0x35, 0xa1 } },
	};
	int bad = 0;
	for (unsigned i = 0; i < sizeof(kat) / sizeof(kat[0]); i++) {
		uint8_t out[64];
		ccdigest(kat[i].di, 3, "abc", out);
		bad += memcmp(out, kat[i].first4, 4) != 0;
	}
	uint8_t out[32];
	ccdigest(ccsha256_di(), 3, "abc", out);
	bad += !(out[0] == 0xba && out[1] == 0x78 && out[2] == 0x16 && out[3] == 0xbf);
	/* Host-accelerated SHA-256 path (>= 64 bytes): 4096 zero bytes */
	static const uint8_t zeros[4096];
	wasm_ccdigest(ccsha256_di(), sizeof(zeros), zeros, out);
	bad += !(out[0] == 0xad && out[1] == 0x7f && out[2] == 0xac && out[3] == 0xb2);

	/* FIPS-197 C.1: AES-128 */
	static const uint8_t key[16] = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 };
	static const uint8_t pt[16] = { 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff };
	static const uint8_t ct[4] = { 0x69, 0xc4, 0xe0, 0xd8 };
	struct wasm_aes a;
	uint8_t c[16], d[16];
	aes_expand(&a, 16, key);
	aes_encrypt_block(&a, pt, c);
	aes_decrypt_block(&a, c, d);
	bad += memcmp(c, ct, 4) != 0;
	bad += memcmp(d, pt, 16) != 0;
	return bad;
}
