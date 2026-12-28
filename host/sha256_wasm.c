/*
 * Standalone non-Asyncify wasm32 SIMD128 SHA-256 helper for browsers (host/sha256-wasm.mjs).
 * Built with:
 *   clang --target=wasm32-unknown-unknown -Os -msimd128 -mbulk-memory -nostdlib \
 *     -Wl,--no-entry -Wl,--export=sha256_init -Wl,--export=sha256_update \
 *     -Wl,--export=sha256_final -Wl,--export=sha256_oneshot \
 *     -Wl,--initial-memory=131072 -Wl,--max-memory=131072 \
 *     -Wl,--stack-first -Wl,-z,stack-size=4096 host/sha256_wasm.c -o sha256.wasm
 *   wasm-opt -Os --strip-debug --strip-producers --enable-simd --enable-bulk-memory \
 *     --enable-sign-ext --enable-nontrapping-float-to-int sha256.wasm -o sha256.wasm
 */
#include <stdint.h>
#include <stddef.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

static inline uint32_t rotr32(uint32_t x, unsigned n) {
    return (x >> n) | (x << (32u - n));
}

static const uint32_t K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
    0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
    0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
    0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
    0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
    0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
    0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
    0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static uint32_t g_state[8];
static uint64_t g_total;
static uint32_t g_buf_len;
static uint8_t  g_buf[64] __attribute__((aligned(16)));

__attribute__((noinline))
static void sha256_compress_blocks(uint32_t st[8], const uint8_t *blk, uint32_t nblocks) {
    uint32_t s0_v = st[0], s1_v = st[1], s2_v = st[2], s3_v = st[3];
    uint32_t s4_v = st[4], s5_v = st[5], s6_v = st[6], s7_v = st[7];
    uint32_t w[16] __attribute__((aligned(16)));
#ifdef __wasm_simd128__
    const v128_t bswap = wasm_i8x16_const(3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);
#endif

    while (nblocks--) {
#ifdef __wasm_simd128__
        wasm_v128_store(&w[0],  wasm_i8x16_swizzle(wasm_v128_load(blk +  0), bswap));
        wasm_v128_store(&w[4],  wasm_i8x16_swizzle(wasm_v128_load(blk + 16), bswap));
        wasm_v128_store(&w[8],  wasm_i8x16_swizzle(wasm_v128_load(blk + 32), bswap));
        wasm_v128_store(&w[12], wasm_i8x16_swizzle(wasm_v128_load(blk + 48), bswap));
#else
        for (int i = 0; i < 16; i++) {
            const uint8_t *p = blk + i * 4;
            w[i] = ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
        }
#endif
        blk += 64;

        uint32_t a = s0_v, b = s1_v, c = s2_v, d = s3_v;
        uint32_t e = s4_v, f = s5_v, g = s6_v, h = s7_v;

#define S0(x) (rotr32((x), 2) ^ rotr32((x), 13) ^ rotr32((x), 22))
#define S1(x) (rotr32((x), 6) ^ rotr32((x), 11) ^ rotr32((x), 25))
#define s0(x) (rotr32((x), 7) ^ rotr32((x), 18) ^ ((x) >> 3))
#define s1(x) (rotr32((x), 17) ^ rotr32((x), 19) ^ ((x) >> 10))
#define CH(x, y, z) (((x) & (y)) ^ (~(x) & (z)))
#define MAJ(x, y, z) (((x) & (y)) ^ ((x) & (z)) ^ ((y) & (z)))
#define RND(a, b, c, d, e, f, g, h, k, wi) do { \
    uint32_t t1 = (h) + S1(e) + CH((e), (f), (g)) + (k) + (wi); \
    uint32_t t2 = S0(a) + MAJ((a), (b), (c)); \
    (d) += t1; \
    (h) = t1 + t2; \
} while (0)
#define WUP(j) (w[(j) & 15] += s1(w[((j) - 2) & 15]) + w[((j) - 7) & 15] + s0(w[((j) - 15) & 15]))

        for (int i = 0; i < 16; i += 8) {
            RND(a, b, c, d, e, f, g, h, K[i + 0], w[i + 0]);
            RND(h, a, b, c, d, e, f, g, K[i + 1], w[i + 1]);
            RND(g, h, a, b, c, d, e, f, K[i + 2], w[i + 2]);
            RND(f, g, h, a, b, c, d, e, K[i + 3], w[i + 3]);
            RND(e, f, g, h, a, b, c, d, K[i + 4], w[i + 4]);
            RND(d, e, f, g, h, a, b, c, K[i + 5], w[i + 5]);
            RND(c, d, e, f, g, h, a, b, K[i + 6], w[i + 6]);
            RND(b, c, d, e, f, g, h, a, K[i + 7], w[i + 7]);
        }
        #pragma clang loop unroll(disable)
        for (int i = 16; i < 64; i += 8) {
            RND(a, b, c, d, e, f, g, h, K[i + 0], WUP(i + 0));
            RND(h, a, b, c, d, e, f, g, K[i + 1], WUP(i + 1));
            RND(g, h, a, b, c, d, e, f, K[i + 2], WUP(i + 2));
            RND(f, g, h, a, b, c, d, e, K[i + 3], WUP(i + 3));
            RND(e, f, g, h, a, b, c, d, K[i + 4], WUP(i + 4));
            RND(d, e, f, g, h, a, b, c, K[i + 5], WUP(i + 5));
            RND(c, d, e, f, g, h, a, b, K[i + 6], WUP(i + 6));
            RND(b, c, d, e, f, g, h, a, K[i + 7], WUP(i + 7));
        }

        s0_v += a; s1_v += b; s2_v += c; s3_v += d;
        s4_v += e; s5_v += f; s6_v += g; s7_v += h;
    }

    st[0] = s0_v; st[1] = s1_v; st[2] = s2_v; st[3] = s3_v;
    st[4] = s4_v; st[5] = s5_v; st[6] = s6_v; st[7] = s7_v;
}

__attribute__((export_name("sha256_init")))
void sha256_init(void) {
    g_state[0] = 0x6a09e667u; g_state[1] = 0xbb67ae85u;
    g_state[2] = 0x3c6ef372u; g_state[3] = 0xa54ff53au;
    g_state[4] = 0x510e527fu; g_state[5] = 0x9b05688cu;
    g_state[6] = 0x1f83d9abu; g_state[7] = 0x5be0cd19u;
    g_total = 0;
    g_buf_len = 0;
}

__attribute__((export_name("sha256_update")))
void sha256_update(const uint8_t *data, uint32_t len) {
    g_total += len;
    if (g_buf_len > 0) {
        uint32_t take = 64u - g_buf_len;
        if (take > len) take = len;
        __builtin_memcpy(g_buf + g_buf_len, data, take);
        g_buf_len += take;
        data += take;
        len -= take;
        if (g_buf_len == 64u) {
            sha256_compress_blocks(g_state, g_buf, 1);
            g_buf_len = 0;
        }
    }
    if (len >= 64u) {
        uint32_t n = len >> 6;
        sha256_compress_blocks(g_state, data, n);
        data += n << 6;
        len &= 63u;
    }
    if (len > 0) {
        __builtin_memcpy(g_buf, data, len);
        g_buf_len = len;
    }
}

__attribute__((export_name("sha256_final")))
void sha256_final(uint8_t *out) {
    uint64_t bits = g_total << 3;
    g_buf[g_buf_len++] = 0x80u;
    if (g_buf_len > 56u) {
        __builtin_memset(g_buf + g_buf_len, 0, 64u - g_buf_len);
        sha256_compress_blocks(g_state, g_buf, 1);
        g_buf_len = 0;
    }
    __builtin_memset(g_buf + g_buf_len, 0, 56u - g_buf_len);
    for (int i = 0; i < 8; i++) {
        g_buf[56 + i] = (uint8_t)(bits >> (56 - i * 8));
    }
    sha256_compress_blocks(g_state, g_buf, 1);
    for (int i = 0; i < 8; i++) {
        uint32_t v = g_state[i];
        out[i * 4 + 0] = (uint8_t)(v >> 24);
        out[i * 4 + 1] = (uint8_t)(v >> 16);
        out[i * 4 + 2] = (uint8_t)(v >> 8);
        out[i * 4 + 3] = (uint8_t)(v);
    }
}

__attribute__((export_name("sha256_oneshot")))
void sha256_oneshot(const uint8_t *data, uint32_t len, uint8_t *out) {
    sha256_init();
    sha256_update(data, len);
    sha256_final(out);
}
