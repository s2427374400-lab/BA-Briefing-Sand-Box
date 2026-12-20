// 讲解配置（每名成员本地一份）：讲解式配色 + 回放配色 + 各局回放的敌我识别（own/self）。
// 讲师上任时把本机配置上传到同步服务，任期内实时同步；其他成员只读加载讲师的配置；
// 讲师卸任（或断线）后服务端清空、各成员自动恢复自己的本地配置。
import { getLocalSlotPalette, SLOT_COUNT, type SlotPalette } from "./replay-colors";

export interface ColorEntry {
  id: string;
  name: string;
  hex: string;
}

/** 讲解式配色的内置默认条目（顺序即初始顺序；hex 可被自定义覆盖） */
export const DEFAULT_COLORS: { id: string; name: string; hex: string }[] = [
  { id: "own", name: "我方", hex: "#3b8bf6" },
  { id: "enemy", name: "敌方", hex: "#ef4444" },
  { id: "warn", name: "警示", hex: "#f5c518" },
  { id: "route", name: "路线", hex: "#22c55e" },
  { id: "neutral", name: "中性", hex: "#f1f1f1" },
];

export const HEX_RE = /^#[0-9a-f]{6}$/i;
/** 本机「讲解式配色」存储键 */
export const LOCAL_PALETTE_KEY = "ba-sandbox:palette";
/** 各局回放敌我识别（own/self）的本地存储键前缀：ba:colors:<fightId> */
export const FIGHT_COLORS_PREFIX = "ba:colors:";
/** 本机配置变化事件（讲师监听后重新上传） */
export const CONFIG_CHANGED_EVENT = "ba:config-changed";

export interface LocalColorEntry extends ColorEntry {
  /** 顺序（越小越靠前） */
  o: number;
}

export interface FightColors {
  own: 0 | 1;
  self: (number | null)[];
}

/** 讲师上传给服务端的整包配置（仅内存、不落盘，随讲解席位存在） */
export interface LectureConfig {
  v: 1;
  palette: LocalColorEntry[];
  replay: SlotPalette;
  fights: Record<string, FightColors>;
}

export function emitConfigChanged() {
  try {
    window.dispatchEvent(new Event(CONFIG_CHANGED_EVENT));
  } catch { /* 非浏览器环境忽略 */ }
}

function normalizePalette(input: unknown): LocalColorEntry[] {
  const out: LocalColorEntry[] = [];
  if (Array.isArray(input)) {
    for (const raw of input) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      const id = typeof e.id === "string" ? e.id : "";
      const hex = typeof e.hex === "string" && HEX_RE.test(e.hex) ? e.hex.toLowerCase() : "";
      if (!id || !hex) continue;
      out.push({
        id,
        name: typeof e.name === "string" && e.name.trim() ? e.name.trim() : id,
        hex,
        o: typeof e.o === "number" ? e.o : out.length,
      });
    }
  }
  return out;
}

function sortPalette(arr: LocalColorEntry[]): LocalColorEntry[] {
  return arr.sort((a, b) => a.o - b.o || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 读本机「讲解式配色」；本机还没有时用内置默认并立刻写入本机 */
export function loadLocalPalette(): LocalColorEntry[] {
  let arr: LocalColorEntry[] = [];
  try { arr = normalizePalette(JSON.parse(localStorage.getItem(LOCAL_PALETTE_KEY) ?? "null")); } catch { arr = []; }
  if (!arr.length) {
    // 旧版「敌我识别配色」自定义 hex（ba-sandbox:colors）只在第一次生成 5 色时迁入，随后删除旧键
    let legacy: Record<string, unknown> = {};
    try { legacy = JSON.parse(localStorage.getItem("ba-sandbox:colors") ?? "{}") ?? {}; } catch { legacy = {}; }
    arr = DEFAULT_COLORS.map((d, i) => {
      const v = legacy[d.id];
      const hex = typeof v === "string" && HEX_RE.test(v) ? v.toLowerCase() : d.hex;
      return { id: d.id, name: d.name, hex, o: i };
    });
    saveLocalPalette(arr);
    try { localStorage.removeItem("ba-sandbox:colors"); } catch { /* 忽略 */ }
  }
  return sortPalette(arr);
}

export function saveLocalPalette(entries: LocalColorEntry[]) {
  try { localStorage.setItem(LOCAL_PALETTE_KEY, JSON.stringify(entries)); } catch { /* 存储不可用时只在本次会话生效 */ }
}

/** 回放配色（槽位）本机是否已存过盘 */
export function hasLocalReplayPalette(): boolean {
  try { return localStorage.getItem("ba-sandbox:replayPalette") !== null; } catch { return false; }
}

/** 收集本机保存的全部「回放敌我识别」（ba:colors:<fightId>） */
export function collectFightColors(): Record<string, FightColors> {
  const out: Record<string, FightColors> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(FIGHT_COLORS_PREFIX)) continue;
      const v = JSON.parse(localStorage.getItem(k) ?? "null");
      if (!v || (v.own !== 0 && v.own !== 1)) continue;
      const self: (number | null)[] = Array.isArray(v.self)
        ? v.self.map((x: unknown) => (typeof x === "number" ? x : null))
        : [];
      out[k] = { own: v.own, self };
    }
  } catch { /* 忽略无法解析的旧项 */ }
  return out;
}

/** 本机整包配置（讲师上任/配置变化时上传） */
export function collectLectureConfig(): LectureConfig {
  return { v: 1, palette: loadLocalPalette(), replay: getLocalSlotPalette(), fights: collectFightColors() };
}

/** 校验来自网络的讲师配置；结构不合法返回 null */
export function normalizeLectureConfig(input: unknown): LectureConfig | null {
  if (!input || typeof input !== "object") return null;
  const c = input as Record<string, unknown>;
  const palette = normalizePalette(c.palette);
  if (!palette.length) return null;
  const replayRaw = (c.replay && typeof c.replay === "object" ? c.replay : {}) as Record<string, unknown>;
  const replay: SlotPalette = { own: [], enemy: [], rubble: "#f5c518", smoke: "#f1f1f1" };
  for (const side of ["own", "enemy"] as const) {
    const arr = Array.isArray(replayRaw[side]) ? (replayRaw[side] as unknown[]) : [];
    replay[side] = Array.from({ length: SLOT_COUNT }, (_, i) => {
      const v = arr[i];
      return typeof v === "string" && HEX_RE.test(v) ? v.toLowerCase() : "#ffffff";
    });
  }
  for (const k of ["rubble", "smoke"] as const) {
    const v = replayRaw[k];
    if (typeof v === "string" && HEX_RE.test(v)) replay[k] = v.toLowerCase();
  }
  const fights: Record<string, FightColors> = {};
  if (c.fights && typeof c.fights === "object") {
    for (const [k, raw] of Object.entries(c.fights as Record<string, unknown>)) {
      const v = raw as Record<string, unknown> | null;
      if (!v || (v.own !== 0 && v.own !== 1)) continue;
      const self: (number | null)[] = Array.isArray(v.self)
        ? (v.self as unknown[]).map((x) => (typeof x === "number" ? x : null))
        : [];
      fights[k] = { own: v.own, self };
    }
  }
  return { v: 1, palette: sortPalette(palette), replay, fights };
}
