// Minimal, dependency-free MaxMind DB (.mmdb) reader, plus an auto-downloader for
// the free DB-IP "IP to City Lite" database (CC BY 4.0, https://db-ip.com).
// GEOIP_EDITION=country uses the much smaller country-only database instead.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const net = require('node:net');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const METADATA_MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')]);

class MMDB {
  constructor(buf) {
    this.buf = buf;
    const mpos = buf.lastIndexOf(METADATA_MARKER);
    if (mpos < 0) throw new Error('not an mmdb file');
    this.meta = this.decode(mpos + METADATA_MARKER.length, mpos + METADATA_MARKER.length).value;
    this.nodeCount = this.meta.node_count;
    this.recordSize = this.meta.record_size;
    if (![24, 28, 32].includes(this.recordSize)) throw new Error('unsupported record size');
    this.nodeBytes = (this.recordSize * 2) / 8;
    this.dataStart = this.nodeCount * this.nodeBytes + 16;
    // In an IPv6 tree, IPv4 addresses live under 96 leading zero bits.
    this.ipv4Start = 0;
    if (this.meta.ip_version === 6) {
      let node = 0;
      for (let i = 0; i < 96 && node < this.nodeCount; i++) node = this.record(node, 0);
      this.ipv4Start = node;
    }
  }

  record(node, bit) {
    const b = this.buf, o = node * this.nodeBytes;
    if (this.recordSize === 24) {
      const p = o + bit * 3;
      return (b[p] << 16) | (b[p + 1] << 8) | b[p + 2];
    }
    if (this.recordSize === 28) {
      if (bit === 0) return (((b[o + 3] & 0xf0) << 20) | (b[o] << 16) | (b[o + 1] << 8) | b[o + 2]) >>> 0;
      return (((b[o + 3] & 0x0f) << 24) | (b[o + 4] << 16) | (b[o + 5] << 8) | b[o + 6]) >>> 0;
    }
    return b.readUInt32BE(o + bit * 4);
  }

  // Decode one value at `offset`; pointers are relative to `base`.
  decode(offset, base = this.dataStart) {
    const b = this.buf;
    const ctrl = b[offset++];
    let type = ctrl >> 5;
    if (type === 1) { // pointer
      const ss = (ctrl >> 3) & 3, vvv = ctrl & 7;
      let p;
      if (ss === 0) { p = (vvv << 8) | b[offset]; offset += 1; }
      else if (ss === 1) { p = ((vvv << 16) | (b[offset] << 8) | b[offset + 1]) + 2048; offset += 2; }
      else if (ss === 2) { p = ((vvv << 24) | (b[offset] << 16) | (b[offset + 1] << 8) | b[offset + 2]) + 526336; offset += 3; }
      else { p = b.readUInt32BE(offset); offset += 4; }
      return { value: this.decode(base + p, base).value, next: offset };
    }
    if (type === 0) type = 7 + b[offset++];
    let size = ctrl & 0x1f;
    if (size === 29) size = 29 + b[offset++];
    else if (size === 30) { size = 285 + b.readUInt16BE(offset); offset += 2; }
    else if (size === 31) { size = 65821 + ((b[offset] << 16) | (b[offset + 1] << 8) | b[offset + 2]); offset += 3; }

    switch (type) {
      case 2: return { value: b.toString('utf8', offset, offset + size), next: offset + size };
      case 3: return { value: b.readDoubleBE(offset), next: offset + 8 };
      case 4: return { value: b.subarray(offset, offset + size), next: offset + size };
      case 5: case 6: case 9: case 10: case 8: {
        let v = 0;
        for (let i = 0; i < size; i++) v = v * 256 + b[offset + i];
        return { value: v, next: offset + size };
      }
      case 7: {
        const obj = {};
        for (let i = 0; i < size; i++) {
          const k = this.decode(offset, base); const v = this.decode(k.next, base);
          obj[k.value] = v.value; offset = v.next;
        }
        return { value: obj, next: offset };
      }
      case 11: {
        const arr = [];
        for (let i = 0; i < size; i++) { const v = this.decode(offset, base); arr.push(v.value); offset = v.next; }
        return { value: arr, next: offset };
      }
      case 14: return { value: size !== 0, next: offset };
      case 15: return { value: b.readFloatBE(offset), next: offset + 4 };
      default: throw new Error('unsupported mmdb type ' + type);
    }
  }

  lookup(ip) {
    let bytes;
    if (net.isIPv4(ip)) bytes = ip.split('.').map(Number);
    else if (net.isIPv6(ip)) {
      const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
      if (mapped) return this.lookup(mapped[1]);
      bytes = ipv6Bytes(ip);
    } else return null;
    let node = bytes.length === 4 ? this.ipv4Start : 0;
    const bits = bytes.length * 8;
    for (let i = 0; i < bits && node < this.nodeCount; i++) {
      node = this.record(node, (bytes[i >> 3] >> (7 - (i & 7))) & 1);
    }
    if (node <= this.nodeCount) return null;
    return this.decode(this.dataStart + (node - this.nodeCount - 16)).value;
  }
}

function ipv6Bytes(ip) {
  let [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = [];
  for (const g of groups) { const n = parseInt(g || '0', 16); out.push(n >> 8, n & 0xff); }
  return out;
}

// ---------- Auto-download (monthly) ----------
const EDITION = process.env.GEOIP_EDITION === 'country' ? 'country' : 'city';
let db = null;

function load(file) {
  try {
    db = new MMDB(fs.readFileSync(file));
    console.log(`GeoIP loaded: ${db.meta.database_type} (${new Date(db.meta.build_epoch * 1000).toISOString().slice(0, 10)})`);
    return true;
  } catch (e) { console.error('GeoIP load failed:', e.message); return false; }
}

// Streams the gzip straight to disk so the ~130 MB city file never sits in memory twice.
async function download(file) {
  const now = new Date();
  const tmp = file + '.tmp';
  for (const back of [0, 1]) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const ym = d.toISOString().slice(0, 7);
    const url = `https://download.db-ip.com/free/dbip-${EDITION}-lite-${ym}.mmdb.gz`;
    try {
      const res = await fetch(url);
      if (!res.ok || !res.body) continue;
      await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
      new MMDB(fs.readFileSync(tmp)); // validate before replacing
      fs.renameSync(tmp, file);
      console.log(`GeoIP downloaded: ${EDITION} ${ym}`);
      return true;
    } catch (e) {
      console.error('GeoIP download failed:', e.message);
      fs.rmSync(tmp, { force: true });
    }
  }
  return false;
}

async function refresh(file) {
  let stale = true;
  try { stale = Date.now() - fs.statSync(file).mtimeMs > 35 * 864e5; } catch {}
  if (stale && await download(file)) load(file);
}

function init(dir) {
  if (process.env.GEOIP === '0') return;
  const file = process.env.GEOIP_PATH || path.join(dir, `dbip-${EDITION}-lite.mmdb`);
  if (!(fs.existsSync(file) && load(file))) {
    // Until the city file has downloaded, keep using a country file from an older version.
    const old = path.join(dir, 'dbip-country-lite.mmdb');
    if (old !== file && fs.existsSync(old)) load(old);
  }
  refresh(file).then(() => {
    if (EDITION === 'city' && db && /City/.test(db.meta.database_type)) {
      fs.rmSync(path.join(dir, 'dbip-country-lite.mmdb'), { force: true });
    }
  });
  setInterval(() => refresh(file), 864e5).unref();
}

const name = v => (v && v.names && typeof v.names.en === 'string' ? v.names.en.slice(0, 100) : null);

// { country: 'IN', region: 'Karnataka', city: 'Mangaluru' } or null.
function lookup(ip) {
  if (!db || !ip) return null;
  try {
    const r = db.lookup(ip);
    const c = r && r.country && r.country.iso_code;
    if (!c || !/^[A-Z]{2}$/.test(c)) return null;
    return { country: c, region: name(r.subdivisions && r.subdivisions[0]), city: name(r.city) };
  } catch { return null; }
}

function country(ip) {
  const l = lookup(ip);
  return l ? l.country : null;
}

module.exports = { init, lookup, country, MMDB };
