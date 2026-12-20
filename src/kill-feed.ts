// 回放击毁报幕（移植自 BA-Briefing 的 kill-feed 思路，DOM 版）。
// 每行：时间 · 击杀者（图标/名称/点数） › 被毁者（图标/名称/点数），默认显示最近 6 秒，最多 6 行。
import { unitIcon } from "./icons";
import { trackUnitDef, type ParsedReplay } from "./replay";
import type { ReplayColors } from "./replay-colors";

export const KILL_FEED_LIFETIME_MS = 6000;
const MAX_ROWS = 6;

export function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const iconCache = new Map<string, string>();

export interface KillFeedRow {
  key: string;
  html: string;
}

/** 取 tMs 前 6 秒内的击毁记录（按时间正序，最新的在最后） */
export function activeKillRows(replay: ParsedReplay, tMs: number, hideIds?: Set<number>) {
  const kills = replay.kills;
  let lo = 0, hi = kills.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (kills[mid].t <= tMs) lo = mid + 1;
    else hi = mid;
  }
  const rows: { k: (typeof kills)[number]; idx: number }[] = [];
  for (let i = lo - 1; i >= 0 && rows.length < MAX_ROWS; i--) {
    const k = kills[i];
    if (tMs - k.t >= KILL_FEED_LIFETIME_MS) break;
    if (hideIds && (hideIds.has(k.killerNetId) || hideIds.has(k.victimNetId))) continue;
    rows.push({ k, idx: i });
  }
  return rows.reverse();
}

export function renderKillFeedHtml(replay: ParsedReplay, tMs: number, colors: ReplayColors, hideIds?: Set<number>): string {
  const rows = activeKillRows(replay, tMs, hideIds);
  if (!rows.length) return "";
  const parts: string[] = [];
  for (const { k, idx } of rows) {
    const ku = replay.unitByNetId.get(k.killerNetId);
    const vu = replay.unitByNetId.get(k.victimNetId);
    const kd = ku ? trackUnitDef(ku) : undefined;
    const vd = vu ? trackUnitDef(vu) : undefined;
    const kc = ku ? colors.player(ku.clientId, ku.team) : "#a3a198";
    const vc = vu ? colors.player(vu.clientId, vu.team) : "#a3a198";
    const kname = kd?.name ?? (k.killerNetId ? `#${k.killerNetId}` : "未知");
    const vname = vd?.name ?? `#${k.victimNetId}`;
    const kCost = kd?.cost ?? "—";
    const vCost = kd?.cost !== undefined && k.victimCost ? k.victimCost : (vd?.cost ?? "—");
    const icon = (netId: number, def: typeof kd, hex: string) => {
      if (!def) return "";
      const ck = `${replay.header.fightId}:${netId}:${hex}`;
      let html = iconCache.get(ck);
      if (html === undefined) {
        html = unitIcon(def, "own", 16, hex);
        iconCache.set(ck, html);
      }
      return html;
    };
    parts.push(`<div class="kf-row${k.victimCost >= 200 ? " hi" : ""}" data-kidx="${idx}">
      <i class="kf-t">${clock(k.t)}</i>
      <span class="kf-side kf-k" style="--pc:${kc}">${icon(k.killerNetId, kd, kc)}<b>${escHtml(kname)}</b><small>${kCost} 点</small></span>
      <em class="kf-arrow">›</em>
      <span class="kf-side kf-v" style="--pc:${vc}">${icon(k.victimNetId, vd, vc)}<b>${escHtml(vname)}</b><small>${vCost} 点</small></span>
    </div>`);
  }
  return parts.join("");
}

export function clearKillFeedCache() {
  iconCache.clear();
}
