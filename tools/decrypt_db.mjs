// 从游戏 BrokenArrow_Data/data.unity3d 解出 DataBaseCompiled（24 张表 JSON）。
// 算法来自 ba-dragon v2.0.1 的 out/main/index.js（UnityFsArchive + readOne），密钥来自 earlier 记忆。
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const KEY = "09234237536700238099172758697347";
const GAME_DIR = "D:/Steam/steamapps/common/broken_arrow";
const OUT_DIR = path.resolve(process.argv[2] || "D:/Deepseek harness/Deepseek harness/【工作区-01】/_work/ba-merge-20261219/tmp-data/game_db");

function lz4Decompress(src, outSize) {
  const dst = Buffer.allocUnsafe(outSize);
  let s = 0, d = 0;
  while (s < src.length) {
    const token = src[s++];
    let litLen = token >> 4;
    if (litLen === 15) { let b; do { b = src[s++]; litLen += b; } while (b === 255); }
    if (litLen > 0) { src.copy(dst, d, s, s + litLen); s += litLen; d += litLen; }
    if (s >= src.length) break;
    const offset = src[s++] | (src[s++] << 8);
    let matchLen = token & 15;
    if (matchLen === 15) { let b; do { b = src[s++]; matchLen += b; } while (b === 255); }
    matchLen += 4;
    let p = d - offset;
    for (let i = 0; i < matchLen; i++) dst[d++] = dst[p++];
  }
  if (d !== outSize) throw new Error(`LZ4 解压得到 ${d} 字节，块表记录为 ${outSize}`);
  return dst;
}
function decompressBlock(data, rawSize, flags) {
  const kind = flags & 63;
  if (kind === 0) return data;
  if (kind === 2 || kind === 3) return lz4Decompress(data, rawSize);
  throw new Error("归档使用了不支持的压缩方式（" + kind + "）");
}
class UnityFsArchive {
  constructor(p) {
    this.path = p;
    this.fd = fs.openSync(p, "r");
    this.blocks = [];
    this.nodes = new Map();
    try { this.readIndex(); } catch (e) { this.close(); throw e; }
  }
  close() { if (this.fd >= 0) { fs.closeSync(this.fd); this.fd = -1; } }
  stamp() { const st = fs.statSync(this.path); return st.size + ":" + Math.round(st.mtimeMs); }
  at(pos, len) {
    const b = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < len) { const n = fs.readSync(this.fd, b, got, len - got, pos + got); if (n <= 0) throw new Error("归档数据意外结束"); got += n; }
    return b;
  }
  readIndex() {
    const head = this.at(0, 256);
    let p = head.indexOf(0);
    if (head.subarray(0, p).toString("latin1") !== "UnityFS") throw new Error("不是 UnityFS 归档");
    p++;
    const version = head.readUInt32BE(p); p += 4;
    p = head.indexOf(0, p) + 1;
    p = head.indexOf(0, p) + 1;
    const total = Number(head.readBigUInt64BE(p));
    const compressed = head.readUInt32BE(p + 8);
    const uncompressed = head.readUInt32BE(p + 12);
    const flags = head.readUInt32BE(p + 16);
    p += 20;
    if (version >= 7) p = (p + 15) & -16;
    const infoOffset = flags & 128 ? total - compressed : p;
    const info = decompressBlock(this.at(infoOffset, compressed), uncompressed, flags);
    let q = 16;
    const blockCount = info.readInt32BE(q); q += 4;
    let logical = 0;
    let physical = flags & 128 ? 64 : infoOffset + compressed;
    if (!(flags & 128) && flags & 512) physical = (physical + 15) & -16;
    for (let i = 0; i < blockCount; i++) {
      const rawSize = info.readUInt32BE(q), packedSize = info.readUInt32BE(q + 4), bFlags = info.readUInt16BE(q + 8);
      q += 10;
      this.blocks.push({ rawSize, packedSize, flags: bFlags, logical, physical });
      logical += rawSize; physical += packedSize;
    }
    const nodeCount = info.readInt32BE(q); q += 4;
    for (let i = 0; i < nodeCount; i++) {
      const offset = Number(info.readBigInt64BE(q)), size = Number(info.readBigInt64BE(q + 8)), nFlags = info.readUInt32BE(q + 16);
      q += 20;
      const end = info.indexOf(0, q);
      const name = info.subarray(q, end).toString("utf8");
      q = end + 1;
      this.nodes.set(name, { offset, size, flags: nFlags });
    }
  }
  block(i) { const b = this.blocks[i]; return decompressBlock(this.at(b.physical, b.packedSize), b.rawSize, b.flags); }
  blockRange(from, to) {
    let lo = 0, hi = this.blocks.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.blocks[mid].logical <= from) lo = mid; else hi = mid - 1; }
    let end = lo;
    while (end + 1 < this.blocks.length && this.blocks[end].logical + this.blocks[end].rawSize < to) end++;
    return [lo, end];
  }
  read(node, from, len) {
    const start = node.offset + from, stop = Math.min(node.offset + node.size, start + len);
    const out = Buffer.alloc(Math.max(0, stop - start));
    const [a, b] = this.blockRange(start, stop);
    for (let i = a; i <= b; i++) {
      const blk = this.blocks[i], data = this.block(i);
      const s = Math.max(start, blk.logical), e = Math.min(stop, blk.logical + blk.rawSize);
      if (e > s) data.copy(out, s - start, s - blk.logical, e - blk.logical);
    }
    return out;
  }
  findFromEnd(node, pattern, want = 1, maxScanBytes = Infinity) {
    const [first, last] = this.blockRange(node.offset, node.offset + node.size);
    const out = [];
    let tail = Buffer.alloc(0), scanned = 0;
    for (let i = last; i >= first; i--) {
      const blk = this.blocks[i], data = this.block(i);
      const buf = tail.length ? Buffer.concat([data, tail]) : data;
      let from = buf.length;
      for (;;) {
        const hit = buf.lastIndexOf(pattern, from - 1);
        if (hit < 0) break;
        from = hit;
        const abs = blk.logical + hit;
        if (hit < data.length && abs >= node.offset && abs + pattern.length <= node.offset + node.size) {
          out.push(abs - node.offset);
          if (out.length >= want) return out;
        }
        if (hit === 0) break;
      }
      tail = Buffer.from(data.subarray(0, Math.min(data.length, pattern.length - 1)));
      scanned += blk.rawSize;
      if (scanned > maxScanBytes) break;
    }
    return out;
  }
}

const MARKER = Buffer.from("fhk3s0g3");
const B64_MARKER = Buffer.from(MARKER.toString("base64").slice(0, 10), "ascii");
const OBJ_NAME = "DataBaseCompiled";
const FIELDS = ["Units", "AbilitiesJson", "UnitAbilitiesJson", "AmmunitionsJson", "ArmorsJson", "MobilityJson", "FlyPresetsJson", "UnitPropulsionsJson", "CountriesJson", "TurretsJson", "TurretUnitsJson", "WeaponsJson", "TurretWeaponsJson", "WeaponAmmunitionsJson", "SensorUnitsJson", "SensorsJson", "SquadMembersJson", "SquadWeaponsJson", "ModificationsJson", "OptionsJson", "UnitArmorsJson", "SpecializationAvailabilitiesJson", "SpecializationsJson", "TransportAvailabilitiesJson"];

function decryptBlob(buf, key) {
  if (!buf.subarray(0, MARKER.length).equals(MARKER)) throw new Error("数据不是游戏的加密格式（文件头不匹配）");
  const iv = buf.subarray(MARKER.length, MARKER.length + 16);
  const body = buf.subarray(MARKER.length + 16);
  const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from(key, "ascii"), iv);
  return Buffer.concat([d.update(body), d.final()]);
}
function decryptJson(base64, key) {
  const plain = decryptBlob(Buffer.from(base64.toString("latin1"), "base64"), key);
  const text = plain.toString("utf8");
  const end = Math.max(text.lastIndexOf("]"), text.lastIndexOf("}"));
  return JSON.parse(end >= 0 ? text.slice(0, end + 1) : text);
}
class Cursor {
  constructor(arc, node, base, chunk = 8 * 1024 * 1024) {
    this.fs = arc; this.node = node; this.base = base; this.chunk = chunk;
    this.buf = arc.read(node, base, chunk);
    this.end = this.buf.length;
  }
  need(n) {
    if (n <= this.end) return;
    const want = Math.max(n, this.end * 2);
    this.buf = this.fs.read(this.node, this.base, want);
    this.end = this.buf.length;
    if (n > this.end) throw new Error("数据库对象超出节点末尾");
  }
  string(offset) {
    this.need(offset + 4);
    const size = this.buf.readUInt32LE(offset);
    if (size < 0 || size > 64 * 1024 * 1024) throw new Error("字符串长度异常：" + size);
    this.need(offset + 4 + size);
    const data = this.buf.subarray(offset + 4, offset + 4 + size);
    return [data, (offset + 4 + size + 3) & -4];
  }
}

const archive = GAME_DIR + "/BrokenArrow_Data/data.unity3d";
const st = fs.statSync(archive);
console.log("archive", archive, "size", st.size, "mtime", st.mtime);
const arc = new UnityFsArchive(archive);
const node = arc.nodes.get("globalgamemanagers.assets");
console.log("node globalgamemanagers.assets:", node ? { offset: node.offset, size: node.size } : "MISSING");
const pattern = Buffer.concat([Buffer.from([OBJ_NAME.length, 0, 0, 0]), Buffer.from(OBJ_NAME, "ascii")]);
let hits = arc.findFromEnd(node, pattern, 2, 128 * 1024 * 1024);
if (!hits.length) hits = arc.findFromEnd(node, pattern, 2);
console.log("hits:", hits);
let best = null;
for (const hit of hits) {
  try {
    const cur = new Cursor(arc, node, hit);
    let [name, off] = cur.string(0);
    if (name.toString("ascii") !== OBJ_NAME) continue;
    if (!cur.string(off)[0].subarray(0, B64_MARKER.length).equals(B64_MARKER)) off += 4;
    const raw = {};
    for (const field of FIELDS) {
      const [data, next] = cur.string(off);
      off = next;
      raw[field] = decryptJson(data, KEY);
    }
    const count = (raw.Units || []).length;
    console.log("hit", hit, "-> Units rows", count);
    if (!best || count > (best.raw.Units?.length || 0)) best = { raw, hit };
  } catch (e) {
    console.log("hit", hit, "failed:", String(e.message).slice(0, 120));
  }
}
arc.close();
if (!best) { console.error("decrypt failed"); process.exit(1); }
fs.mkdirSync(OUT_DIR, { recursive: true });
for (const [k, v] of Object.entries(best.raw)) fs.writeFileSync(path.join(OUT_DIR, k + ".json"), JSON.stringify(v));
console.log("written", OUT_DIR, "fields", Object.keys(best.raw).length);
console.log("counts:", Object.fromEntries(Object.entries(best.raw).map(([k, v]) => [k, Array.isArray(v) ? v.length : typeof v])));
