// Fast, bounds-checked LZ4 block codec for browser snapshot compression (wasm32-freestanding).
// Standard LZ4 block format: sequences of (token, [lit_len_ext], literals, [offset_le16, [match_len_ext]]).
// Memory layout is caller-managed via exported linear memory and fixed scratch offsets:
//   hash table: 16384 * u32 = 64 KiB at HASH_OFF
//   src / dst buffers: caller passes offsets within linear memory (e.g. up to 4 MiB).

const HASH_LOG = 13; // 8192 entries = 32 KiB (fits in L1 cache)
const HASH_SIZE = 1 << HASH_LOG;
const MIN_MATCH = 4;
const LAST_LITERALS = 5;
const MF_LIMIT = 12;
const MAX_DIST = 65535;
const SKIP_TRIGGER = 6; // acceleration: step = 1 + (misses >> 6)

inline fn readU32(p: [*]const u8) u32 {
    return @as(*align(1) const u32, @ptrCast(p)).*;
}

inline fn readU64(p: [*]const u8) u64 {
    return @as(*align(1) const u64, @ptrCast(p)).*;
}

inline fn hash4(v: u32) usize {
    return @intCast((v *% 2654435761) >> (32 - HASH_LOG));
}

inline fn copyBytes(dst: [*]u8, src: [*]const u8, len: usize) void {
    var i: usize = 0;
    while (i + 8 <= len) : (i += 8) {
        @memcpy(dst[i..][0..8], src[i..][0..8]);
    }
    while (i < len) : (i += 1) {
        dst[i] = src[i];
    }
}

/// Returns 1 if all bytes in [ptr, ptr+len) are zero, 0 otherwise.
export fn is_zero(ptr: usize, len: usize) u32 {
    const p: [*]const u8 = @ptrFromInt(ptr);
    var i: usize = 0;
    while (i + 8 <= len) : (i += 8) {
        if (readU64(p + i) != 0) return 0;
    }
    while (i < len) : (i += 1) {
        if (p[i] != 0) return 0;
    }
    return 1;
}

/// Compress [src_ptr, src_ptr+src_len) into [dst_ptr, dst_ptr+dst_cap) using hash table at hash_ptr (HASH_SIZE * 4 bytes).
/// Returns compressed byte length (> 0), or 0 if output would exceed dst_cap (caller stores raw).
export fn lz4_compress(src_ptr: usize, src_len: usize, dst_ptr: usize, dst_cap: usize, hash_ptr: usize) u32 {
    const src: [*]const u8 = @ptrFromInt(src_ptr);
    const dst: [*]u8 = @ptrFromInt(dst_ptr);
    const ht: [*]u32 = @ptrFromInt(hash_ptr);

    if (src_len == 0) return 0;

    // Clear hash table (0xFFFFFFFF = empty sentinel; 0 is a valid offset so store offset + 1, 0 = empty)
    @memset(ht[0..HASH_SIZE], 0);

    var ip: usize = 0;
    var anchor: usize = 0;
    var op: usize = 0;

    if (src_len >= MF_LIMIT) {
        const mflimit = src_len - MF_LIMIT;
        const matchlimit = src_len - LAST_LITERALS;

        ht[hash4(readU32(src))] = 1;
        ip = 1;

        while (ip <= mflimit) {
            // Find a match
            var ref: usize = 0;
            var misses: usize = 1 << SKIP_TRIGGER;
            var found = false;

            while (ip <= mflimit) {
                const v = readU32(src + ip);
                const h = hash4(v);
                const prev = ht[h];
                ht[h] = @intCast(ip + 1);
                if (prev != 0) {
                    const cand: usize = prev - 1;
                    if (ip - cand <= MAX_DIST and readU32(src + cand) == v) {
                        ref = cand;
                        found = true;
                        break;
                    }
                }
                const step = misses >> SKIP_TRIGGER;
                misses += 1;
                ip += step;
            }
            if (!found) break;

            // Catch up backwards if literals match
            while (ip > anchor and ref > 0 and src[ip - 1] == src[ref - 1]) {
                ip -= 1;
                ref -= 1;
            }

            // Encode literal length + literals
            const lit_len = ip - anchor;
            const extra_lit_bytes = if (lit_len >= 15) (lit_len - 15) / 255 + 1 else 0;
            // Worst-case space check before writing token + lit_ext + literals + offset(2)
            if (op + 1 + extra_lit_bytes + lit_len + 2 > dst_cap) return 0;

            var token_pos = op;
            op += 1;
            if (lit_len >= 15) {
                dst[token_pos] = 0xF0;
                var rem = lit_len - 15;
                while (rem >= 255) : (rem -= 255) {
                    dst[op] = 255;
                    op += 1;
                }
                dst[op] = @intCast(rem);
                op += 1;
            } else {
                dst[token_pos] = @intCast(lit_len << 4);
            }

            if (lit_len > 0) {
                copyBytes(dst + op, src + anchor, lit_len);
                op += lit_len;
            }

            // Inner match loop (emit consecutive matches with 0 literals between them)
            while (true) {
                // Write 2-byte little-endian offset
                const offset: u16 = @intCast(ip - ref);
                dst[op] = @intCast(offset & 0xFF);
                dst[op + 1] = @intCast(offset >> 8);
                op += 2;

                // Measure match length beyond MIN_MATCH
                var m_ip = ip + MIN_MATCH;
                var m_ref = ref + MIN_MATCH;
                while (m_ip + 8 <= matchlimit) {
                    const diff = readU64(src + m_ip) ^ readU64(src + m_ref);
                    if (diff != 0) {
                        m_ip += @ctz(diff) >> 3;
                        break;
                    }
                    m_ip += 8;
                    m_ref += 8;
                } else {
                    while (m_ip < matchlimit and src[m_ip] == src[m_ref]) {
                        m_ip += 1;
                        m_ref += 1;
                    }
                }
                const match_extra = m_ip - (ip + MIN_MATCH);
                ip = m_ip;

                // Encode match length
                if (match_extra >= 15) {
                    const extra_m_bytes = (match_extra - 15) / 255 + 1;
                    if (op + extra_m_bytes > dst_cap) return 0;
                    dst[token_pos] |= 0x0F;
                    var rem = match_extra - 15;
                    while (rem >= 255) : (rem -= 255) {
                        dst[op] = 255;
                        op += 1;
                    }
                    dst[op] = @intCast(rem);
                    op += 1;
                } else {
                    dst[token_pos] |= @intCast(match_extra);
                }

                anchor = ip;
                if (ip > mflimit) break;

                // Fill hash at ip - 2
                ht[hash4(readU32(src + ip - 2))] = @intCast((ip - 2) + 1);

                // Check for immediate next match (0 literals)
                const v2 = readU32(src + ip);
                const h2 = hash4(v2);
                const prev2 = ht[h2];
                ht[h2] = @intCast(ip + 1);
                if (prev2 != 0) {
                    const cand2: usize = prev2 - 1;
                    if (ip - cand2 <= MAX_DIST and readU32(src + cand2) == v2) {
                        ref = cand2;
                        if (op + 3 > dst_cap) return 0;
                        token_pos = op;
                        dst[op] = 0;
                        op += 1;
                        continue;
                    }
                }
                ip += 1;
                break;
            }
        }
    }

    // Emit last literals
    const last_lit = src_len - anchor;
    const extra_last = if (last_lit >= 15) (last_lit - 15) / 255 + 1 else 0;
    if (op + 1 + extra_last + last_lit > dst_cap) return 0;

    if (last_lit >= 15) {
        dst[op] = 0xF0;
        op += 1;
        var rem = last_lit - 15;
        while (rem >= 255) : (rem -= 255) {
            dst[op] = 255;
            op += 1;
        }
        dst[op] = @intCast(rem);
        op += 1;
    } else {
        dst[op] = @intCast(last_lit << 4);
        op += 1;
    }
    if (last_lit > 0) {
        copyBytes(dst + op, src + anchor, last_lit);
        op += last_lit;
    }
    return @intCast(op);
}

/// Decompress LZ4 block [src_ptr, src_ptr+src_len) into [dst_ptr, dst_ptr+dst_cap).
/// Fully bounds-checked: returns decompressed byte count (>= 0) on success, or -1 on corrupt/overflowing input.
export fn lz4_decompress(src_ptr: usize, src_len: usize, dst_ptr: usize, dst_cap: usize) i32 {
    const src: [*]const u8 = @ptrFromInt(src_ptr);
    const dst: [*]u8 = @ptrFromInt(dst_ptr);

    var ip: usize = 0;
    var op: usize = 0;

    while (ip < src_len) {
        const token = src[ip];
        ip += 1;

        // Literal length
        var lit_len: usize = token >> 4;
        if (lit_len == 15) {
            while (true) {
                if (ip >= src_len) return -1;
                const b = src[ip];
                ip += 1;
                lit_len += b;
                if (lit_len > dst_cap - op) return -1;
                if (b != 255) break;
            }
        }
        if (lit_len > src_len - ip or lit_len > dst_cap - op) return -1;

        if (lit_len > 0) {
            copyBytes(dst + op, src + ip, lit_len);
            ip += lit_len;
            op += lit_len;
        }

        // End of block?
        if (ip == src_len) break;

        // 2-byte little-endian offset
        if (src_len - ip < 2) return -1;
        const offset: usize = @as(usize, src[ip]) | (@as(usize, src[ip + 1]) << 8);
        ip += 2;
        if (offset == 0 or offset > op) return -1;

        // Match length
        var match_len: usize = @as(usize, token & 0x0F) + MIN_MATCH;
        if ((token & 0x0F) == 15) {
            while (true) {
                if (ip >= src_len) return -1;
                const b = src[ip];
                ip += 1;
                match_len += b;
                if (match_len > dst_cap - op) return -1;
                if (b != 255) break;
            }
        }
        if (match_len > dst_cap - op) return -1;

        const ref = op - offset;
        if (offset >= 8) {
            // Non-overlapping 8-byte copies (safe because offset >= 8)
            var i: usize = 0;
            while (i + 8 <= match_len) : (i += 8) {
                @memcpy((dst + op + i)[0..8], (dst + ref + i)[0..8]);
            }
            while (i < match_len) : (i += 1) {
                dst[op + i] = dst[ref + i];
            }
        } else if (offset == 1) {
            // Fast RLE fill (very common for zero runs in guest RAM)
            @memset((dst + op)[0..match_len], dst[ref]);
        } else {
            // Small overlapping offset (2..7)
            var i: usize = 0;
            while (i < match_len) : (i += 1) {
                dst[op + i] = dst[ref + i];
            }
        }
        op += match_len;
    }

    return @intCast(op);
}
