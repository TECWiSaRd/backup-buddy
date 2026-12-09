// Content-defined chunking (Gear rolling hash, in the spirit of FastCDC).
// Universal module: runs in browsers, in the CLI and on the server, so all three cut
// identical chunks and dedup against each other.
//
// Why CDC rather than fixed-size blocks or zipping whole backups? Boundaries come from
// the content itself: inserting a few bytes near the start of a file moves only one or
// two boundaries, so the rest of the file still dedups against the previous backup.

export const MIN_CHUNK = 256 * 1024;       // 256 KiB
export const MAX_CHUNK = 4 * 1024 * 1024;  // 4 MiB
const MASK_BITS = 19;                      // boundary probability 1/2^19 → ~768 KiB average
// Test the TOP bits: in a gear hash bit k depends on the last k+1 bytes, so high bits
// carry the most context.
const MASK = (~0 << (32 - MASK_BITS)) >>> 0;

// Deterministic gear table (splitmix32). Must never change, or old chunks stop matching.
export const GEAR = new Uint32Array(256);
{
  let s = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    GEAR[i] = (z ^ (z >>> 16)) >>> 0;
  }
}

function findCut(buf, start, end) {
  let h = 0;
  for (let i = start + MIN_CHUNK; i < end; i++) {
    h = ((h << 1) + GEAR[buf[i]]) >>> 0;
    if ((h & MASK) === 0) return i + 1 - start;
  }
  return -1;
}

function concat(parts, total) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export class Chunker {
  constructor() {
    this.pending = [];
    this.pendingLen = 0;
  }

  // Feed bytes (Uint8Array/Buffer); yields complete chunks as views. Consume each chunk
  // before pulling the next one.
  *push(data) {
    if (!data.length) return;
    this.pending.push(data);
    this.pendingLen += data.length;
    if (this.pendingLen < 2 * MAX_CHUNK) return;
    yield* this.#drain(false);
  }

  *flush() {
    yield* this.#drain(true);
  }

  *#drain(final) {
    const buf = concat(this.pending, this.pendingLen);
    let off = 0;
    for (;;) {
      const remaining = buf.length - off;
      if (remaining === 0) break;
      if (!final && remaining < MAX_CHUNK) break;
      let len;
      if (remaining <= MIN_CHUNK) {
        len = remaining;
      } else {
        const end = off + Math.min(remaining, MAX_CHUNK);
        len = findCut(buf, off, end);
        if (len < 0) len = end - off;
      }
      yield buf.subarray(off, off + len);
      off += len;
    }
    const rest = buf.subarray(off);
    this.pending = rest.length ? [rest] : [];
    this.pendingLen = rest.length;
  }
}

// Convenience: chunk an async iterable of byte arrays.
export async function* chunkStream(source) {
  const c = new Chunker();
  for await (const data of source) yield* c.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  yield* c.flush();
}

// CRC-32 (IEEE), table-driven; used for zip restores in the browser.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
export function crc32(data, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
