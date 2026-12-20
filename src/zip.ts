// 零依赖浏览器 ZIP 读取器：按中央目录解析，用原生 DecompressionStream("deflate-raw") 解压，只解需要的文件。

export interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

export class ZipReader {
  private readonly view: DataView;
  readonly entries = new Map<string, ZipEntry>();

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.parseCentralDir();
  }

  private parseCentralDir() {
    const { buf, view } = this;
    // 从末尾向回找 End of Central Directory (0x06054b50)
    const minOff = Math.max(0, buf.length - 65557);
    let eocd = -1;
    for (let i = buf.length - 22; i >= minOff; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("不是有效的 ZIP 回放压缩包");
    const total = view.getUint16(eocd + 10, true);
    let off = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let i = 0; i < total; i++) {
      if (off + 46 > buf.length || view.getUint32(off, true) !== 0x02014b50) break;
      const method = view.getUint16(off + 10, true);
      const compSize = view.getUint32(off + 20, true);
      const uncompSize = view.getUint32(off + 24, true);
      const nameLen = view.getUint16(off + 28, true);
      const extraLen = view.getUint16(off + 30, true);
      const commentLen = view.getUint16(off + 32, true);
      const localOffset = view.getUint32(off + 42, true);
      const name = dec.decode(buf.subarray(off + 46, off + 46 + nameLen));
      this.entries.set(name, { name, method, compSize, uncompSize, localOffset });
      off += 46 + nameLen + extraLen + commentLen;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  async readBytes(name: string): Promise<Uint8Array> {
    const e = this.entries.get(name);
    if (!e) throw new Error(`回放包缺少文件：${name}`);
    const { buf, view } = this;
    const lh = e.localOffset;
    if (view.getUint32(lh, true) !== 0x04034b50) throw new Error(`损坏的 ZIP 条目：${name}`);
    const nameLen = view.getUint16(lh + 26, true);
    const extraLen = view.getUint16(lh + 28, true);
    const start = lh + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + e.compSize);
    if (e.method === 0) return raw.slice();
    if (e.method === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("当前浏览器不支持 DecompressionStream，请升级 Chrome / Edge / Firefox");
      }
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      writer.write(raw.slice());
      writer.close();
      const chunks: Uint8Array[] = [];
      const reader = ds.readable.getReader();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) {
        out.set(c, p);
        p += c.byteLength;
      }
      return out;
    }
    throw new Error(`不支持的 ZIP 压缩方式 (${e.method})：${name}`);
  }

  async readText(name: string): Promise<string> {
    return new TextDecoder().decode(await this.readBytes(name));
  }

  async readJSON<T = unknown>(name: string): Promise<T> {
    return JSON.parse(await this.readText(name)) as T;
  }
}
