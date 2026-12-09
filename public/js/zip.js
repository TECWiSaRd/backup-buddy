// Streaming ZIP writer. Universal: the server uses it for plain restores, browsers and the
// CLI for decrypted restores of encrypted backups.
//
// Entries use the STORE method. When the CRC-32 is known up front (plain restores) it goes in
// the local header, which gives the widest unzip compatibility. When it isn't (data being
// decrypted on the fly) pass crc = null: the CRC is computed while streaming and written in
// a data descriptor after the data, the approach common streaming zip libraries use.
// ZIP64 records are added automatically when sizes, offsets or the entry count need them.

import { crc32 } from './cdc.js';

const U32 = 0xffffffff;
const te = new TextEncoder();

function dosDateTime(ms) {
  const d = new Date(ms || Date.now());
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function bytes(n) {
  const b = new Uint8Array(n);
  return { b, v: new DataView(b.buffer) };
}

function cat(parts) {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export class ZipWriter {
  // write(Uint8Array) may return a promise; it is awaited (backpressure).
  constructor(write) {
    this.write = write;
    this.offset = 0;
    this.entries = [];
  }

  async #out(buf) {
    this.offset += buf.length;
    await this.write(buf);
  }

  // data: iterable or async iterable of Uint8Array whose total length is `size`.
  // crc: the CRC-32 of the data, or null to compute it while streaming.
  async addFile(name, size, crc, mtime, data) {
    const nameBuf = te.encode(name);
    const { time, date } = dosDateTime(mtime);
    const zip64 = size >= U32 || this.offset >= U32;
    const streaming = crc === null || crc === undefined;
    const flags = 0x0800 | (streaming ? 0x0008 : 0); // UTF-8 names (+ data descriptor)
    const h = bytes(30 + nameBuf.length + (zip64 ? 20 : 0));
    const v = h.v;
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, zip64 ? 45 : 20, true);
    v.setUint16(6, flags, true);
    v.setUint16(8, 0, true);      // STORE
    v.setUint16(10, time, true);
    v.setUint16(12, date, true);
    v.setUint32(14, streaming ? 0 : crc >>> 0, true);
    v.setUint32(18, zip64 ? U32 : streaming ? 0 : size, true);
    v.setUint32(22, zip64 ? U32 : streaming ? 0 : size, true);
    v.setUint16(26, nameBuf.length, true);
    v.setUint16(28, zip64 ? 20 : 0, true);
    h.b.set(nameBuf, 30);
    if (zip64) {
      const e = 30 + nameBuf.length;
      v.setUint16(e, 0x0001, true);
      v.setUint16(e + 2, 16, true);
      v.setBigUint64(e + 4, BigInt(streaming ? 0 : size), true);
      v.setBigUint64(e + 12, BigInt(streaming ? 0 : size), true);
    }
    const localOffset = this.offset;
    await this.#out(h.b);
    let written = 0;
    let running = 0;
    for await (const c of data) {
      written += c.length;
      if (streaming) running = crc32(c, running);
      await this.#out(c);
    }
    if (written !== size) throw new Error(`Size mismatch for ${name}`);
    if (streaming) {
      crc = running;
      const d = bytes(zip64 ? 24 : 16);
      d.v.setUint32(0, 0x08074b50, true);
      d.v.setUint32(4, crc >>> 0, true);
      if (zip64) {
        d.v.setBigUint64(8, BigInt(size), true);
        d.v.setBigUint64(16, BigInt(size), true);
      } else {
        d.v.setUint32(8, size, true);
        d.v.setUint32(12, size, true);
      }
      await this.#out(d.b);
    }
    this.entries.push({ nameBuf, size, crc: crc >>> 0, time, date, localOffset, flags });
  }

  async finish() {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const zip64 = e.size >= U32 || e.localOffset >= U32;
      const c = bytes(46 + e.nameBuf.length + (zip64 ? 28 : 0));
      const v = c.v;
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, (3 << 8) | (zip64 ? 45 : 20), true); // made by: Unix
      v.setUint16(6, zip64 ? 45 : 20, true);
      v.setUint16(8, e.flags, true);
      v.setUint16(10, 0, true);
      v.setUint16(12, e.time, true);
      v.setUint16(14, e.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, zip64 ? U32 : e.size, true);
      v.setUint32(24, zip64 ? U32 : e.size, true);
      v.setUint16(28, e.nameBuf.length, true);
      v.setUint16(30, zip64 ? 28 : 0, true);
      v.setUint32(38, (0o100644 << 16) >>> 0, true); // -rw-r--r--
      v.setUint32(42, zip64 ? U32 : e.localOffset, true);
      c.b.set(e.nameBuf, 46);
      if (zip64) {
        const x = 46 + e.nameBuf.length;
        v.setUint16(x, 0x0001, true);
        v.setUint16(x + 2, 24, true);
        v.setBigUint64(x + 4, BigInt(e.size), true);
        v.setBigUint64(x + 12, BigInt(e.size), true);
        v.setBigUint64(x + 20, BigInt(e.localOffset), true);
      }
      await this.#out(c.b);
    }
    const cdSize = this.offset - cdStart;
    const n = this.entries.length;
    const needZip64 = n >= 0xffff || cdStart >= U32 || cdSize >= U32;
    const parts = [];
    if (needZip64) {
      const z = bytes(56);
      z.v.setUint32(0, 0x06064b50, true);
      z.v.setBigUint64(4, 44n, true);
      z.v.setUint16(12, 45, true);
      z.v.setUint16(14, 45, true);
      z.v.setBigUint64(24, BigInt(n), true);
      z.v.setBigUint64(32, BigInt(n), true);
      z.v.setBigUint64(40, BigInt(cdSize), true);
      z.v.setBigUint64(48, BigInt(cdStart), true);
      const loc = bytes(20);
      loc.v.setUint32(0, 0x07064b50, true);
      loc.v.setBigUint64(8, BigInt(this.offset), true);
      loc.v.setUint32(16, 1, true);
      parts.push(z.b, loc.b);
    }
    const end = bytes(22);
    end.v.setUint32(0, 0x06054b50, true);
    end.v.setUint16(8, needZip64 ? 0xffff : n, true);
    end.v.setUint16(10, needZip64 ? 0xffff : n, true);
    end.v.setUint32(12, needZip64 ? U32 : cdSize, true);
    end.v.setUint32(16, needZip64 ? U32 : cdStart, true);
    parts.push(end.b);
    await this.#out(cat(parts));
  }
}
