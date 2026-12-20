// 来自游戏的 labels_colors_settings。颜色只属于本机视图，回放数据和房间状态始终保留 A/B。
export const LABEL_COLORS = {
  player: "#0023DA",
  transferred: "#46D2FF", // 目前解码的轨迹没有可靠的移交标记
  allies: ["#00FF66", "#008F0E", "#B9FA74", "#062B00"],
  enemies: ["#E52C23", "#FFB606", "#6A0400", "#DC7A76", "#FE5403"],
} as const;

export type Team = 0 | 1;
interface Player { id: number; team: Team; slotIdx: number }

/** 每队固定 5 个槽位（标准排位 5v5，官方 players.json 的 slotIdx 0..4）。 */
export const SLOT_COUNT = 5;

/**
 * 回放配色全局配置：按「我方/敌方 × 槽位 0..4」保存，跨对局通用（不按玩家 id、不按对局）。
 * own[0] 是「我方 0 号位」（本人位），own[1..4] 是队友位；enemy[0..4] 是敌方槽位。
 * rubble / smoke 是残骸、烟幕的标注颜色（原属讲解式配色的警示/中性，现归这里，只影响新建标注）。
 */
export interface SlotPalette { own: string[]; enemy: string[]; rubble: string; smoke: string }

const PALETTE_KEY = "ba-sandbox:replayPalette";
const HEX_RE = /^#[0-9a-f]{6}$/i;

/** 残骸/烟幕的默认颜色（沿用旧版的警示黄 / 中性白） */
const DEFAULT_RUBBLE = "#f5c518";
const DEFAULT_SMOKE = "#f1f1f1";

function defaultPalette(): SlotPalette {
  return { own: [LABEL_COLORS.player, ...LABEL_COLORS.allies], enemy: [...LABEL_COLORS.enemies], rubble: DEFAULT_RUBBLE, smoke: DEFAULT_SMOKE };
}

let palette: SlotPalette = defaultPalette();
/** 讲解中显示讲师上传的回放配色（只读覆盖）；null = 用本机配色 */
let overridePalette: SlotPalette | null = null;

function normalizePalette(input: unknown): SlotPalette {
  const out = defaultPalette();
  if (input && typeof input === "object") {
    for (const side of ["own", "enemy"] as const) {
      const arr = (input as Record<string, unknown>)[side];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < SLOT_COUNT; i++) {
        const v = arr[i];
        if (typeof v === "string" && HEX_RE.test(v)) out[side][i] = v.toLowerCase();
      }
    }
    for (const k of ["rubble", "smoke"] as const) {
      const v = (input as Record<string, unknown>)[k];
      if (typeof v === "string" && HEX_RE.test(v)) out[k] = v.toLowerCase();
    }
  }
  return out;
}

function savePalette() {
  try { localStorage.setItem(PALETTE_KEY, JSON.stringify(palette)); } catch { /* 禁用存储时只在本次会话生效 */ }
}

function emitReplayConfigChanged() {
  try { window.dispatchEvent(new Event("ba:config-changed")); } catch { /* 非浏览器环境忽略 */ }
}

export function loadSlotPalette() {
  try { palette = normalizePalette(JSON.parse(localStorage.getItem(PALETTE_KEY) ?? "null")); }
  catch { palette = defaultPalette(); }
}
loadSlotPalette();

/** 当前生效的回放配色：讲解中为讲师配置（只读覆盖），否则为本机配色。引用，调用方不要直接改。 */
export function getSlotPalette(): SlotPalette { return overridePalette ?? palette; }

/** 本机保存的回放配色（不受讲解覆盖影响）。 */
export function getLocalSlotPalette(): SlotPalette {
  return { own: [...palette.own], enemy: [...palette.enemy], rubble: palette.rubble, smoke: palette.smoke };
}

/** 残骸 / 烟幕的标注颜色（新建标注时写入：#rrggbb）。 */
export function getEffectColor(kind: "rubble" | "smoke"): string {
  return getSlotPalette()[kind];
}

/** 改残骸 / 烟幕颜色（写入本机回放配色；讲解中只读）。 */
export function setEffectColor(kind: "rubble" | "smoke", hex: string) {
  if (overridePalette) return; // 讲解中只读（显示讲师配置）
  if (!HEX_RE.test(hex)) return;
  palette[kind] = hex.toLowerCase();
  savePalette();
  emitReplayConfigChanged();
}

/** 讲解配置覆盖（只读）；传 null 恢复本机配色。 */
export function setSlotPaletteOverride(p: SlotPalette | null) {
  if (!p) { overridePalette = null; return; }
  overridePalette = normalizePalette(p);
}

export function isSlotPaletteOverride(): boolean {
  return overridePalette !== null;
}

/** 改某一个槽位的颜色（side = 我方/敌方，index = 槽位 0..4），写入全局配置。 */
export function setSlotColor(side: "own" | "enemy", index: number, hex: string) {
  if (overridePalette) return; // 讲解中只读（显示讲师配置）
  if (index < 0 || index >= SLOT_COUNT || !HEX_RE.test(hex)) return;
  palette[side][index] = hex.toLowerCase();
  savePalette();
  emitReplayConfigChanged();
}

export function resetSlotPalette() {
  if (overridePalette) return; // 讲解中只读
  palette = defaultPalette();
  savePalette();
  emitReplayConfigChanged();
}

/** 阵营代表色取「我方 0 号位」与「敌方 0 号位」（占点轮廓、阵营底板、UI 强调色用）。 */
export function teamColor(team: number, own: Team) {
  const pal = getSlotPalette();
  return team === own ? pal.own[0] : pal.enemy[0];
}

/** 深色标牌用浅色衬边，图标本身仍保留配置色。 */
export function darkLabel(hex: string) {
  const rgb = parseInt(hex.slice(1), 16);
  return (rgb >> 16) * 0.299 + ((rgb >> 8) & 255) * 0.587 + (rgb & 255) * 0.114 < 68;
}

export class ReplayColors {
  readonly own: Team;
  readonly self: number | null;
  private byId = new Map<number, string>();

  /**
   * 「本人」在显示上临时成为该队 0 号位：若本人不是官方 slotIdx 为 0 的玩家，
   * 则把本人与官方 0 号位的槽位对调（每次都从官方 slotIdx 重新算，不是累积交换）。
   * 颜色按槽位取全局配置（我方用 own 组，敌方用 enemy 组）。
   */
  constructor(players: Iterable<Player>, own: Team, self?: number) {
    this.own = own;
    const sorted = [...players].sort((a, b) => a.slotIdx - b.slotIdx || a.id - b.id);
    const friends = sorted.filter(p => p.team === this.own);
    this.self = friends.find(p => p.id === self)?.id ?? friends[0]?.id ?? null;
    const selfSlot = friends.find(p => p.id === this.self)?.slotIdx ?? 0;
    const slotOf = (p: Player) => {
      if (p.team !== this.own || selfSlot === 0) return p.slotIdx;
      if (p.id === this.self) return 0;
      if (p.slotIdx === 0) return selfSlot;
      return p.slotIdx;
    };
    for (const p of sorted) {
      const idx = Math.max(0, Math.min(SLOT_COUNT - 1, slotOf(p)));
      const pal = getSlotPalette();
      const arr = p.team === this.own ? pal.own : pal.enemy;
      this.byId.set(p.id, arr[idx] ?? arr[0]);
    }
  }

  key(team: Team) {
    return team === this.own ? "own" : "enemy";
  }

  name(team: Team) {
    return (team === 0 ? "Alpha" : "Bravo") + (team === this.own ? " · 我方" : " · 敌方");
  }

  player(id: number, team: Team) {
    return this.byId.get(id) ?? teamColor(team, this.own);
  }
}
