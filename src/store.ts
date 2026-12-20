// 标注存储（本地方案 / 房间），见 Store 注释。
import type { RoutePlan } from "./route";
import * as Y from "yjs";
import { readVarString, readVarUint } from "lib0/decoding";
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from "lib0/encoding";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import {
  collectLectureConfig,
  DEFAULT_COLORS,
  loadLocalPalette,
  LOCAL_PALETTE_KEY,
  normalizeLectureConfig,
  saveLocalPalette,
  type ColorEntry,
  type LectureConfig,
  type LocalColorEntry,
} from "./lecture-config";

export { DEFAULT_COLORS };
export type { ColorEntry };

export type MarkType = "pen" | "arrow" | "area" | "ring" | "mark" | "unit" | "smoke" | "supply" | "rubble";
/** 标注颜色 id：内置 5 色（own/enemy/warn/route/neutral）或自定义条目（c-xxxxxxxx） */
export type MarkColor = string;

export interface Mark {
  id: string;
  map: string;
  type: MarkType;
  color: MarkColor;
  /** 米，原点地图左上，y 向南 */
  pts: [number, number][];
  /** area / ring / smoke 的半径（米） */
  r?: number;
  label?: string;
  /** 机动路线沿用箭头，保存采样结果与速度，旧客户端仍可显示折线。 */
  route?: RoutePlan;
  /** type = unit 时的单位 id（对应 public/units.json） */
  unitId?: number;
  /** 单位武器/装备改装（modId -> optionId，仅存非默认覆盖项，Yjs 房间同步） */
  mods?: Record<number, number>;
  /** 单位朝向（弧度，0 = 面朝北，顺时针为负——与 three.js 绕 +Y 一致） */
  yaw?: number;
  /** 直升机/飞机的飞行高度档 */
  alt?: "low" | "high";
  /** 步兵在建筑上时是否站楼顶观察（默认是） */
  garrison?: boolean;
  /** 步兵吸附进楼时记录的楼顶离地高度（米）；没在楼里则没有 */
  roof?: number;
  /** type = rubble 时的建筑实例序号（对应 buildings.bin） */
  bldIdx?: number;
  by?: string;
  at: number;
}

/** 当前生效的配色表（id → {hex, name}）：讲解中为讲师配置，否则为本机「讲解式配色」；overlay / minis / 图标直接读这里。 */
export const COLORS: Record<string, { hex: string; name: string }> = {};
for (const d of DEFAULT_COLORS) COLORS[d.id] = { hex: d.hex, name: d.name };

const HEX_RE = /^#[0-9a-f]{6}$/i;
/** 标注上的颜色：新数据直接存 #rrggbb（RGB）；旧数据是配色条目 id（own/enemy/c-…），按当前生效配色解析 */
export function markColorHex(c: string | undefined | null): string {
  if (typeof c === "string" && HEX_RE.test(c)) return c.toLowerCase();
  return (typeof c === "string" && COLORS[c]?.hex) || "#ffffff";
}

/** 新条目默认取色：按序号轮换色相 */
function nextHex(index: number): string {
  const h = (index * 47 + 200) % 360;
  const c = 0.62, l = 0.55;
  const k = (n: number) => (n + h / 30) % 12;
  const a = 0.12 * c * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  const to = (v: number) => Math.round(v * 255).toString(16).padStart(2, "0");
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

/** 房间：key 是分享链接里的密钥（32 位十六进制），id = sha256(key) 前 32 位，服务器只认 id + 校验 key */
export interface RoomInfo {
  key: string;
  id: string;
}

export type SyncStatus = "local" | "connecting" | "connected" | "disconnected";

export async function roomId(key: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export function newRoomKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 标注存储：一个 Yjs 文档 = 一份方案。
 * 本地方案只存在本机 IndexedDB；进房间时换成房间文档：接到同步服务（y-websocket），同时在本机缓存一份。
 * 切换文档后 doc / marks / undo 都会换成新的，界面代码统一通过 Store 访问，onChange 照常触发。
 */
export class Store {
  doc!: Y.Doc;
  marks!: Y.Map<Mark>;
  /** 房间共享回放状态（fileId / playing / baseTMs / speed / updatedAt / by） */
  replayState!: Y.Map<unknown>;
  undo!: Y.UndoManager;
  ready: Promise<void> = Promise.resolve();
  room: RoomInfo | null = null;
  provider: WebsocketProvider | null = null;
  status: SyncStatus = "local";
  lecturer: number | null = null;
  lectureReady = false;
  /** 讲师上传的配置（讲解中只读加载；讲师卸任/断线即清空） */
  lectureConfig: LectureConfig | null = null;
  private lectureListeners: (() => void)[] = [];
  private lectureConfigListeners: (() => void)[] = [];
  private idb: IndexeddbPersistence | null = null;
  private listeners: (() => void)[] = [];
  private docListeners: (() => void)[] = [];
  private statusListeners: ((s: SyncStatus) => void)[] = [];
  private paletteListeners: (() => void)[] = [];

  constructor() {
    this.open("local-default", null);
  }

  private fire = () => {
    for (const f of this.listeners) f();
  };

  get isLecturer() {
    return this.lecturer !== null && this.lecturer === this.provider?.awareness.clientID;
  }

  get watchingLecture() {
    return this.lecturer !== null && !this.isLecturer;
  }

  onLecture(fn: () => void) {
    this.lectureListeners.push(fn);
  }

  onLectureConfig(fn: () => void) {
    this.lectureConfigListeners.push(fn);
  }

  toggleLecture() {
    if (!this.lectureReady || this.watchingLecture || !this.provider?.synced) return;
    this.provider.ws?.send(new Uint8Array([4, this.isLecturer ? 2 : 1]));
  }

  private setLecture(id: number | null, ready: boolean) {
    if (this.lecturer === id && this.lectureReady === ready) return;
    this.lecturer = id;
    this.lectureReady = ready;
    // 讲师卸任/断线：清掉讲师配置；听讲状态切换时有效配色在「本机 ↔ 讲师」之间切换
    if (id === null) this.lectureConfig = null;
    this.syncEffectivePalette();
    for (const fn of this.paletteListeners) fn();
    if (this.isLecturer) this.pushLectureConfig();
    for (const fn of this.lectureConfigListeners) fn();
    for (const fn of this.lectureListeners) fn();
  }

  private open(name: string, room: RoomInfo | null) {
    this.provider?.destroy();
    this.idb?.destroy();
    this.undo?.destroy();
    this.marks?.unobserve(this.fire);
    this.doc?.destroy();
    this.doc = new Y.Doc();
    this.marks = this.doc.getMap<Mark>("marks");
    this.replayState = this.doc.getMap<unknown>("replay");
    // 旧版把「讲解式配色」放在共享文档的 palette map 里：本机还没有本地配色时迁移一次（之后只认本机）
    try {
      if (localStorage.getItem(LOCAL_PALETTE_KEY) == null) {
        const legacy = this.doc.getMap<{ name: string; hex: string; o: number }>("palette");
        if (legacy.size) {
          const arr: LocalColorEntry[] = [];
          legacy.forEach((v, id) => {
            if (v && typeof v.hex === "string" && HEX_RE.test(v.hex)) {
              arr.push({ id, name: typeof v.name === "string" && v.name.trim() ? v.name.trim() : id, hex: v.hex.toLowerCase(), o: typeof v.o === "number" ? v.o : arr.length });
            }
          });
          if (arr.length) saveLocalPalette(arr);
        }
      }
    } catch { /* 迁移失败则用内置默认 */ }
    this.syncEffectivePalette();
    // 只追踪本地改动：远端同步来的更新不会进撤销栈
    this.undo = new Y.UndoManager(this.marks, { captureTimeout: 300 });
    this.marks.observe(this.fire);
    this.undo.on("stack-item-added", this.fire);
    this.undo.on("stack-item-popped", this.fire);
    this.idb = new IndexeddbPersistence(`ba-sandbox:${name}`, this.doc);
    this.ready = this.idb.whenSynced.then(() => undefined);
    this.room = room;
    this.provider = null;
    this.setLecture(null, false);
    if (room) {
      const url = new URL("ws", location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      // 密钥放在子协议里，不进网址（访问日志里只有 room id）
      // 同一浏览器的其他标签页也经服务器同步，遵循同一个讲解席位。
      const p = this.provider = new WebsocketProvider(url.href.replace(/\/$/, ""), room.id, this.doc, {
        protocols: ["ba-sandbox", `k${room.key}`], disableBc: true,
      });
      p.messageHandlers[4] = (_, decoder) => {
        if (this.provider !== p) return;
        const id = readVarUint(decoder);
        this.setLecture(id === 0 ? null : id - 1, true);
      };
      p.messageHandlers[6] = (_, decoder) => {
        if (this.provider !== p) return;
        const raw = readVarString(decoder);
        let cfg: LectureConfig | null = null;
        if (raw) {
          try { cfg = normalizeLectureConfig(JSON.parse(raw)); } catch { cfg = null; }
        }
        this.lectureConfig = cfg;
        this.syncEffectivePalette();
        for (const fn of this.paletteListeners) fn();
        this.fire();
        for (const fn of this.lectureConfigListeners) fn();
      };
      this.setStatus("connecting");
      p.on("status", ({ status }) => {
        if (this.provider !== p) return;
        if (status === "connected") p.ws?.send(new Uint8Array([4, 0]));
        else this.setLecture(null, false);
        this.setStatus(status);
      });
    } else this.setStatus("local");
    for (const f of this.docListeners) f();
    this.fire();
  }

  /** 把我当前的本机配置上传给同步服务（仅讲解师有效） */
  pushLectureConfig() {
    if (!this.isLecturer || !this.provider?.ws) return;
    const enc = createEncoder();
    writeVarUint(enc, 6);
    writeVarString(enc, JSON.stringify(collectLectureConfig()));
    this.provider.ws.send(toUint8Array(enc));
  }

  /** 本机配置改动后（讲解师任期内）重新上传 */
  localConfigChanged() {
    if (this.isLecturer) this.pushLectureConfig();
  }

  /** 配色变化（本地编辑 / 房间同步 / 进出房间）时回调 */
  onPalette(fn: () => void) {
    this.paletteListeners.push(fn);
  }

  /** 讲解中听讲者只读；其余时候（本机自己的配置 / 讲解师）可编辑 */
  canEditPalette() {
    return !this.watchingLecture;
  }

  /** 把 COLORS 同步成「当前生效」的配色（讲解中 = 讲师配置，否则 = 本机配置） */
  private syncEffectivePalette() {
    const entries = this.palette();
    for (const k of Object.keys(COLORS)) delete COLORS[k];
    for (const e of entries) COLORS[e.id] = { hex: e.hex, name: e.name };
  }

  /** 当前生效的配色条目：讲解中（只读）用讲师上传的，否则用本机「讲解式配色」 */
  palette(): ColorEntry[] {
    if (this.watchingLecture && this.lectureConfig) {
      return this.lectureConfig.palette.map(({ id, name, hex }) => ({ id, name, hex }));
    }
    return loadLocalPalette().map(({ id, name, hex }) => ({ id, name, hex }));
  }

  /** 修改本机「讲解式配色」并广播（本地编辑 / 讲解师上传 / 听讲者界面刷新） */
  private mutateLocalPalette(fn: (rows: LocalColorEntry[]) => boolean): boolean {
    if (!this.canEditPalette()) return false;
    const rows = loadLocalPalette();
    if (!fn(rows)) return false;
    saveLocalPalette(rows);
    this.syncEffectivePalette();
    for (const f of this.paletteListeners) f();
    this.fire();
    this.localConfigChanged();
    return true;
  }

  /** 新建颜色条目（本机配置）；返回新条目 id */
  addPaletteColor(name?: string, hex?: string): string | null {
    if (!this.canEditPalette()) return null;
    const rows = loadLocalPalette();
    const o = rows.reduce((m, r) => Math.max(m, r.o), 0) + 1;
    const custom = rows.filter((r) => !DEFAULT_COLORS.some((d) => d.id === r.id)).length;
    const id = "c-" + crypto.randomUUID().slice(0, 8);
    const nm = (name ?? "").trim() || `自定义配色 ${custom + 1}`;
    const hx = hex && HEX_RE.test(hex) ? hex.toLowerCase() : nextHex(rows.length);
    rows.push({ id, name: nm, hex: hx, o });
    saveLocalPalette(rows);
    this.syncEffectivePalette();
    for (const f of this.paletteListeners) f();
    this.fire();
    this.localConfigChanged();
    return id;
  }

  /** 重命名颜色条目（本机配置） */
  renamePaletteColor(id: string, name: string): boolean {
    const nm = name.trim();
    if (!nm) return false;
    return this.mutateLocalPalette((rows) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return false;
      r.name = nm;
      return true;
    });
  }

  /** 改颜色 hex（本机配置） */
  setPaletteHex(id: string, hex: string): boolean {
    if (!HEX_RE.test(hex)) return false;
    return this.mutateLocalPalette((rows) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return false;
      r.hex = hex.toLowerCase();
      return true;
    });
  }

  /** 恢复默认配色：删除自定义条目、内置 5 色恢复默认值（只改本机配置） */
  resetPalette(): boolean {
    return this.mutateLocalPalette((rows) => {
      rows.length = 0;
      DEFAULT_COLORS.forEach((d, i) => rows.push({ id: d.id, name: d.name, hex: d.hex, o: i }));
      return true;
    });
  }

  private setStatus(s: SyncStatus) {
    this.status = s;
    for (const f of this.statusListeners) f(s);
  }

  /** 进入房间；carry = 带进房间的标注（新建房间时把当前地图的标注带进去） */
  async joinRoom(key: string, carry: Mark[] = []) {
    const room = { key, id: await roomId(key) };
    this.open(`room:${room.id}`, room);
    if (carry.length) {
      const p = this.provider!;
      const put = () => this.doc.transact(() => carry.forEach((m) => this.marks.has(m.id) || this.marks.set(m.id, m)));
      if (p.synced) put();
      else p.once("sync", put);
    }
  }

  leaveRoom() {
    this.open("local-default", null);
  }

  /** 文档切换（进出房间）后回调，用来重新挂在线状态等 */
  onDocChange(fn: () => void) {
    this.docListeners.push(fn);
  }

  onStatus(fn: (s: SyncStatus) => void) {
    this.statusListeners.push(fn);
  }

  forMap(slug: string): Mark[] {
    const out: Mark[] = [];
    this.marks.forEach((m) => m.map === slug && out.push(m));
    return out.sort((a, b) => a.at - b.at);
  }

  /** 新增、删除这类一次性操作各自成为单独的撤销步骤；只有 update（拖动单位）在 300 ms 内连续时会合并 */
  private discrete(fn: () => void) {
    this.undo.stopCapturing();
    fn();
    this.undo.stopCapturing();
  }

  add(m: Omit<Mark, "id" | "at">): Mark {
    const mark: Mark = { ...m, id: crypto.randomUUID(), at: Date.now() };
    this.discrete(() => this.marks.set(mark.id, mark));
    return mark;
  }

  update(id: string, patch: Partial<Mark>) {
    const m = this.marks.get(id);
    if (m) this.marks.set(id, { ...m, ...patch });
  }

  remove(ids: string[]) {
    this.discrete(() => this.doc.transact(() => ids.forEach((id) => this.marks.delete(id))));
  }

  clearMap(slug: string) {
    this.remove(this.forMap(slug).map((m) => m.id));
  }

  /** 每次变化回调一次（含远端同步、撤销，以及进出房间） */
  onChange(fn: () => void) {
    this.listeners.push(fn);
  }

  exportJSON(): string {
    const marks: Mark[] = [];
    this.marks.forEach((m) => marks.push(m));
    return JSON.stringify({ format: "ba-sandbox", version: 1, exportedAt: new Date().toISOString(), marks }, null, 1);
  }

  /** 合并导入：同 id 覆盖，返回导入条数 */
  importJSON(text: string): number {
    const d = JSON.parse(text);
    const list: Mark[] = Array.isArray(d) ? d : d.marks;
    if (!Array.isArray(list)) throw new Error("不是沙盘方案文件");
    this.doc.transact(() => {
      for (const m of list) {
        if (!m || typeof m.map !== "string" || !Array.isArray(m.pts)) continue;
        const id = typeof m.id === "string" ? m.id : crypto.randomUUID();
        this.marks.set(id, { ...m, id, at: m.at ?? Date.now() });
      }
    });
    return list.length;
  }
}
