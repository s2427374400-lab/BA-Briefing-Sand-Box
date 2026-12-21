// 单位兵牌：移植自 BA-Briefing src/replay/unit-labels.ts 的兵牌画面与资源（src/replay/unit-label-assets/）。
// 用 DOM + CSS mask 着色复刻 Briefing 的 canvas 绘制：底板（Label_BG）、玩家色边框（Label_Border）、
// 单位剪影图集（units.webp + units.json）、血条（Label_HP_Bg/Progress/Outline）、压制光晕（Label_StressGlow，受压制/恐慌脉动）、
// 四部件损坏图标（瞄准/装填/光学/机动，受损 #ffc04d / 严重受损 #ff5551）、名称与选中详情（HP + 压制名/百分比）。
// 尺寸与 Briefing 一致：56×44 底板整体缩放 0.9，名称在底板上方，选中详情在名称上方。
// 交互（点选、跟随、FOW 虚影/置灰、单人变暗、名牌开关与紧凑模式）仍由 replay-view.ts 负责。
// 2026-12-21：支持「同楼多小队」的合并兵牌（人数相加 / ×N、折叠 +N 角标、合并统计、hover 列出小队）。
import { componentNames, damageNames, statusAt, stressNames, type StatusTrack } from "./unit-status";
import atlasUrl from "./unit-label-assets/units.webp";
import unitsIndexRaw from "./unit-label-assets/units.json?raw";

const atlasIndex = JSON.parse(unitsIndexRaw) as Record<string, number[]>;
const spriteUrls = import.meta.glob<string>("./unit-label-assets/*.png", {
  eager: true,
  import: "default",
  query: "?url&no-inline",
});

/** 与 BA-Briefing unit-labels.ts 相同的色表：部件等级 1 受损 / 2 严重受损；压制等级 1 受压制 / 2 恐慌 */
const damageColors = ["", "#ffc04d", "#ff5551"] as const;
const stressColors = ["", "#ffd170", "#ff605f"] as const;
const componentSprites = ["LabelIcon_AimShoot", "LabelIcon_AmmoLoad", "LabelIcon_Optics", "LabelIcon_Mobility"] as const;
const pulsePeriodMs = 3600;
const foregroundOpacity = 0.9;

function spriteUrl(name: string): string {
  return spriteUrls[`./unit-label-assets/${name}.png`] ?? "";
}

/** 单位型号 + 改装选项 → 图集单元序号（与 Briefing iconIndex 相同：基础剪影在首位，其后为 [optionId, index] 对） */
export function labelIconIndex(unitId: number, options?: readonly number[]): number {
  const row = atlasIndex[String(unitId)];
  if (!row) return -1;
  if (options) {
    for (let i = row.length - 2; i >= 1; i -= 2) {
      if (options.includes(row[i])) return row[i + 1];
    }
  }
  return row[0] ?? -1;
}

/** 合并兵牌的聚合统计（由 replay-view 按组内小队求和 / 取最严重 / 逐队列出） */
export interface MergedBadgeStats {
  health: number | null;
  maxHealth: number | null;
  stressRatio: number | null;
  stressLevel: number | null;
  stressImmune: boolean;
  /** [瞄准, 装填, 光学, 机动] 各部件最严重等级 */
  comps: [number, number, number, number] | null;
}

/** 每帧传入一个当前可见兵牌的单元（屏幕坐标由 replay-view.ts 投影得出）：单支小队、同型号合并组、或折叠组（+N）。 */
export interface UnitBadge {
  /** 对象池键：单支小队 "u:<netId>"；合并/折叠组 "g:<楼>:<玩家>:<序号>" */
  key: string;
  /** 该兵牌代表的小队 netId 列表（单支 1 个；合并/折叠为组内全部小队，点选后详情卡聚合显示，可再在折叠页里选单支） */
  netIds: number[];
  name: string;
  playerName: string;
  /** 玩家色（边框 / 血条 / 血条描边） */
  color: string;
  unitId: number;
  optionIds: readonly number[];
  status?: StatusTrack;
  /** 徒步单位（压制阈值更低） */
  foot: boolean;
  /** 回放对齐后的当前时刻（ms） */
  time: number;
  /** 出生时刻（ms，用于压制脉动相位） */
  born: number;
  /** 击毁时刻（ms）；未阵亡为 -1。t >= deathMs 的兵牌不再绘制（对齐 BA-Briefing unit-labels 的 `time >= unit.death` 跳过） */
  deathMs: number;
  selected: boolean;
  firing: boolean;
  dim: boolean;
  /** FOW 未发现敌军虚影 */
  ghost: boolean;
  /** 紧凑模式（隐藏名称，悬停可见） */
  compact: boolean;
  /** 雷达是否开启（0xd1 0x00 观测到的开关；null/undefined 不画） */
  radarOn?: boolean | null;
  x: number;
  y: number;
  /** 图标下方的数字：步兵存活人数（合并=人数相加；非步兵/无血量=×N 小队数；折叠=+N） */
  countText?: string;
  /** 折叠角标（+N）：本兵牌内还有 N 支小队被折叠 */
  foldText?: string;
  /** hover 提示（合并/折叠时列出各小队） */
  titleOverride?: string;
  /** 合并统计（仅合并 / 折叠组使用；单支小队仍用 statusAt(status)） */
  merged?: MergedBadgeStats;
}

interface LabelEntry {
  el: HTMLDivElement;
  detail: HTMLDivElement;
  title: HTMLDivElement;
  nameEl: HTMLSpanElement;
  hp: HTMLDivElement;
  hpFill: HTMLDivElement;
  glow: HTMLDivElement;
  comps: HTMLDivElement[];
  radar: HTMLDivElement;
  cnt: HTMLDivElement;
  fold: HTMLDivElement;
  color: string;
  sig: string;
}

function div(className: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  return node;
}

export class UnitLabels {
  private pool = new Map<string, LabelEntry>();
  private opacity = foregroundOpacity;

  constructor(readonly root: HTMLElement) {
    root.classList.add("rlb-root");
    root.style.setProperty("--rlb-bg", `url("${spriteUrl("Label_BG")}")`);
    root.style.setProperty("--rlb-border", `url("${spriteUrl("Label_Border")}")`);
    root.style.setProperty("--rlb-glow", `url("${spriteUrl("Label_StressGlow")}")`);
    root.style.setProperty("--rlb-hp-bg", `url("${spriteUrl("Label_HP_Bg")}")`);
    root.style.setProperty("--rlb-hp-fill", `url("${spriteUrl("Label_HP_Progress")}")`);
    root.style.setProperty("--rlb-hp-line", `url("${spriteUrl("Label_HP_Outline")}")`);
    root.style.setProperty("--rlb-radar", `url("${spriteUrl("LabelIcon_Radar")}")`);
    componentSprites.forEach((name, i) => root.style.setProperty(`--rlb-comp-${i}`, `url("${spriteUrl(name)}")`));
    root.style.setProperty("--rlb-atlas", `url("${atlasUrl}")`);
    this.setOpacity(1);
  }

  /** 兵牌整体不透明度系数（1 = Briefing 默认前景 0.9）；保留接口供后续透明度设置接入。 */
  setOpacity(fraction: number) {
    this.opacity = foregroundOpacity * Math.max(0, Math.min(1, fraction));
    this.root.style.setProperty("--rlb-opacity", String(this.opacity));
  }

  /** 清空全部兵牌（退出回放 / 切换图标样式时调用） */
  clear() {
    for (const entry of this.pool.values()) entry.el.remove();
    this.pool.clear();
  }

  /** 按当前帧可见兵牌同步：新建缺失的，更新已有位置与状态，隐藏不在列表里的（击毁/未出生/被过滤）。 */
  sync(badges: readonly UnitBadge[], now: number) {
    const seen = new Set<string>();
    for (const badge of badges) {
      // 阵亡后不再画兵牌（含击毁当帧及之后，即使调用方误传了已阵亡单位）
      if (badge.deathMs >= 0 && badge.time >= badge.deathMs) continue;
      seen.add(badge.key);
      const entry = this.pool.get(badge.key) ?? this.create(badge);
      this.update(entry, badge, now);
    }
    for (const [key, entry] of this.pool) {
      if (!seen.has(key)) entry.el.style.display = "none";
    }
  }

  private create(badge: UnitBadge): LabelEntry {
    const el = div("rlbl");
    el.dataset.key = badge.key;
    el.dataset.ids = badge.netIds.join(",");
    const scaler = div("rlb-scaler");
    const detail = div("rlb-detail");
    const title = div("rlb-title");
    const nameEl = document.createElement("span");
    nameEl.className = "nm";
    nameEl.textContent = badge.name;
    title.append(nameEl);
    const card = div("rlb-card");
    const bg = div("rlb-bg");
    const border = div("rlb-border");
    const glow = div("rlb-glow");
    const icon = div("rlb-icon");
    const index = labelIconIndex(badge.unitId, badge.optionIds);
    if (index >= 0) {
      // 图集单元 104×54，绘制到 47×24：背景按 752×864（16 列 × 36 行）铺开
      icon.style.backgroundPosition = `${-(index % 16) * 47}px ${-Math.floor(index / 16) * 24}px`;
    } else {
      icon.style.display = "none";
    }
    const hp = div("rlb-hp");
    const hpBg = div("rlb-hp-bg");
    const hpFill = div("rlb-hp-fill");
    const hpOutline = div("rlb-hp-outline");
    hp.append(hpBg, hpFill, hpOutline);
    const comps = componentSprites.map((_, i) => {
      const node = div("rlb-comp");
      node.dataset.i = String(i);
      return node;
    });
    // 雷达图标：与 Briefing 一样在兵牌右侧（LabelIcon_Radar，12×12，#00ff66），雷达开时才显示
    const radar = div("rlb-radar");
    // 图标下方的数字（人数 / ×N / +N）与折叠角标（+N）
    const cnt = div("rlb-cnt");
    const fold = div("rlb-fold");
    card.append(bg, border, glow, icon, hp, ...comps, radar, cnt, fold);
    scaler.append(detail, title, card);
    el.append(scaler);
    this.root.append(el);
    const entry: LabelEntry = { el, detail, title, nameEl, hp, hpFill, glow, comps, radar, cnt, fold, color: "", sig: "" };
    this.pool.set(badge.key, entry);
    return entry;
  }

  private update(entry: LabelEntry, badge: UnitBadge, now: number) {
    const el = entry.el;
    el.style.display = "";
    el.style.transform = `translate(${badge.x.toFixed(1)}px, ${badge.y.toFixed(1)}px)`;
    el.dataset.ids = badge.netIds.join(",");
    el.classList.toggle("sel", badge.selected);
    el.classList.toggle("fire", badge.firing);
    el.classList.toggle("dim", badge.dim);
    el.classList.toggle("unspotted", badge.ghost);
    el.classList.toggle("compact", badge.compact);
    el.classList.toggle("merged", badge.netIds.length > 1 || Boolean(badge.foldText));
    if (badge.radarOn === true) el.dataset.radar = "1";
    else delete el.dataset.radar;
    if (entry.color !== badge.color) {
      entry.color = badge.color;
      el.style.setProperty("--c", badge.color);
    }
    if (entry.nameEl.textContent !== badge.name) entry.nameEl.textContent = badge.name;
    const cntTxt = badge.countText ?? "";
    if (entry.cnt.textContent !== cntTxt) entry.cnt.textContent = cntTxt;
    entry.cnt.style.display = cntTxt ? "" : "none";
    const foldTxt = badge.foldText ?? "";
    if (entry.fold.textContent !== foldTxt) entry.fold.textContent = foldTxt;
    entry.fold.style.display = foldTxt ? "" : "none";

    // 单支小队用 statusAt(status)；合并/折叠组用 replay-view 预先算好的 merged（合计血量、最严重压制、各部件最严重等级）
    let health: number | null | undefined;
    let maxHealth: number | null | undefined;
    let level: number | null;
    let stressRatio: number | null | undefined;
    let stressImmune: boolean;
    let slots: readonly number[] | null | undefined;
    if (badge.merged) {
      health = badge.merged.health;
      maxHealth = badge.merged.maxHealth;
      stressRatio = badge.merged.stressRatio;
      level = badge.merged.stressLevel;
      stressImmune = badge.merged.stressImmune;
      slots = badge.merged.comps ? [0, ...badge.merged.comps] : null;
    } else {
      const state = statusAt(badge.status, badge.foot, badge.time);
      health = state.health;
      maxHealth = state.maxHealth;
      level = state.stressLevel;
      stressRatio = state.stressRatio;
      stressImmune = state.stressImmune;
      slots = state.components;
    }
    const c0 = slots?.[1] ?? 0;
    const c1 = slots?.[2] ?? 0;
    const c2 = slots?.[3] ?? 0;
    const c3 = slots?.[4] ?? 0;
    const sig = `${health}|${maxHealth}|${stressRatio}|${level}|${c0}${c1}${c2}${c3}|${badge.selected ? 1 : 0}|${stressImmune ? 1 : 0}|${badge.radarOn === true ? 1 : 0}|${cntTxt}|${foldTxt}|${badge.name}`;
    if (sig === entry.sig) {
      if (badge.titleOverride !== undefined) el.title = badge.titleOverride;
      return;
    }
    entry.sig = sig;

    // 血量条：与 Briefing 相同，只在 health 与 maxHealth 都已知时显示
    const hasHp = health != null && maxHealth != null && maxHealth > 0;
    entry.hp.style.display = hasHp ? "" : "none";
    if (health != null && maxHealth != null && maxHealth > 0) {
      const ratio = Math.min(1, Math.max(0, health / maxHealth));
      entry.hpFill.style.width = `${(ratio * 100).toFixed(2)}%`;
    }

    // 压制光晕：受压制（1）/恐慌（2）时按 Briefing 的 3.6s 周期脉动，相位由 (now - born) 决定
    const glowLevel = level ?? 0;
    if (glowLevel > 0) {
      el.dataset.stress = String(glowLevel);
      entry.glow.style.backgroundColor = stressColors[Math.min(2, glowLevel)];
      const phase = (((now - badge.born) % pulsePeriodMs) + pulsePeriodMs) % pulsePeriodMs;
      entry.glow.style.animationDelay = `${-phase}ms`;
    } else {
      delete el.dataset.stress;
    }

    // 四部件：正常时不显示；受损（1）/严重受损（2）按 Briefing 配色显示对应图标（合并组取各队最严重等级）
    entry.comps.forEach((node, i) => {
      const lv = slots ? (slots[i + 1] ?? 0) : 0;
      if (lv > 0) {
        node.dataset.lv = String(Math.min(2, lv));
        node.style.backgroundColor = damageColors[Math.min(2, lv)];
      } else {
        delete node.dataset.lv;
      }
    });

    // 选中详情（名称上方一行）：HP + 压制名 + 百分比
    const hpText = health == null ? "血量未知" : `${Math.round(health * 10) / 10}/${maxHealth ?? "?"} HP`;
    const stLevel = level ?? 0;
    const stressText =
      stressRatio != null
        ? ` · ${stressNames[stLevel]} ${Math.round(stressRatio * 100)}%`
        : stressImmune
          ? " · 不受压制"
          : "";
    entry.detail.textContent = hpText + stressText;
    entry.detail.style.color = stLevel > 0 ? stressColors[Math.min(2, stLevel)] : "#dce8ec";

    // 整张兵牌的 title：合并/折叠组用 replay-view 给的完整小队清单；单支小队保持 血量 / 压制 / 四部件
    if (badge.titleOverride !== undefined) {
      el.title = badge.titleOverride;
    } else {
      const compLabel = (i: number, lv: number) => `${componentNames[i]}${damageNames[Math.min(2, lv)]}`;
      const stressTip =
        stressRatio != null
          ? `${stressNames[stLevel]} ${Math.round(stressRatio * 100)}%`
          : stressImmune
            ? "不受压制"
            : "—";
      const hpTip = health == null ? "—" : `${Math.round(health * 10) / 10}/${maxHealth ?? "?"}`;
      const compTip = [c0, c1, c2, c3].map((lv, i) => compLabel(i, lv)).join(" · ");
      el.title = `${badge.name}${badge.playerName ? ` · ${badge.playerName}` : ""}\n血量 ${hpTip}　压制 ${stressTip}\n部件 ${compTip}`;
    }
  }
}
