// 单位图标：北约 APP-6 / MIL-STD-2525C 军标，由 milsymbol（MIT）生成 SVG。
// 阵营决定外框（我方蓝色矩形、敌方红色菱形、中性绿色方框、不明黄色四叶形），兵种符号按单位类型和角色选。
import { darkLabel } from "./replay-colors";
import ms from "milsymbol";
import { COLORS, type MarkColor } from "./store";
import type { UnitDef } from "./units";

/** 2525C 代码第 2 位：阵营 */
const AFFIL: Record<MarkColor, string> = { own: "F", enemy: "H", neutral: "N", warn: "U", route: "F" };

/** 兵种：[战斗空间维度, 功能代码（6 位，不足补 -）] */
export function functionId(u: UnitDef): [string, string] {
  const r = u.role ?? "";
  if (u.type === "Helicopter") {
    if (r.startsWith("Attack")) return ["A", "MHA"];
    if (r.startsWith("Scout")) return ["A", "MHR"];
    if (r.startsWith("Transport")) return ["A", "MHC"];
    return ["A", "MHU"];
  }
  if (u.type === "Plane") {
    if (r === "Fighter") return ["A", "MFF"];
    if (r === "CAS Aircraft" || r === "Strike Aircraft") return ["A", "MFA"];
    if (r === "Strategic Bomber") return ["A", "MFB"];
    if (r === "Transport Aircraft") return ["A", "MFC"];
    if (r.startsWith("UAV")) return ["A", "MFQ"];
    return ["A", "MF"];
  }
  if (u.type === "Infantry") {
    if (r === "ATGM Infantry") return ["G", "UCAA"];
    if (r === "MANPADS") return ["G", "UCD"];
    if (r === "Recon Infantry" || r === "Snipers") return ["G", "UCR"];
    return ["G", "UCI"];
  }
  switch (r) {
    case "Main Battle Tank": return ["G", "UCA"];
    case "IFV":
    case "APC/Transport": return ["G", "UCIZ"];
    case "Tank Destroyer": return ["G", "UCAA"];
    case "Self-Propelled Artillery": return ["G", "UCF"];
    case "MLRS": return ["G", "UCFR"];
    case "Mortar Carrier": return ["G", "UCFM"];
    case "SHORAD AA":
    case "Long-range SAM": return ["G", "UCD"];
    case "Ballistic Missile": return ["G", "UCM"];
    case "Supply Truck": return ["G", "USS"];
  }
  return u.cat === "Recon" ? ["G", "UCR"] : ["G", "UC"];
}

export function sidc(u: UnitDef, color: MarkColor): string {
  const [dim, fn] = functionId(u);
  // 标注现在直接存 RGB（#rrggbb）：按配色表反查对应条目取阵营语义（内置 own/enemy/neutral/warn/route）；找不到按我方
  let aff = AFFIL[color];
  if (!aff) {
    const hit = Object.keys(COLORS).find((k) => COLORS[k].hex.toLowerCase() === String(color).toLowerCase());
    aff = (hit && AFFIL[hit]) || "F";
  }
  return `S${aff}${dim}P${fn.padEnd(6, "-")}-----`.slice(0, 15);
}

const cache = new Map<string, string>();

/** 军标 SVG 字符串（同一代码只生成一次；customHex 可覆盖内部填充色以区分同队不同玩家） */
export function symbolSVG(u: UnitDef, color: MarkColor, size = 22, customHex?: string, outlineOnly = false): string {
  const code = sidc(u, color);
  const key = `${code}:${size}:${customHex ?? ""}:${outlineOnly}`;
  let svg = cache.get(key);
  if (!svg) {
    const opts: Record<string, unknown> = { size, outlineWidth: 3, outlineColor: "rgba(0,0,0,0.55)" };
    if (outlineOnly && customHex) {
      opts.fill = false;
      opts.monoColor = customHex;
      opts.iconColor = { Friend: customHex, Hostile: customHex, Neutral: customHex, Unknown: customHex };
    } else if (customHex) {
      opts.colorMode = { Friend: customHex, Hostile: customHex, Neutral: customHex, Unknown: customHex };
      if (darkLabel(customHex)) {
        opts.iconColor = opts.frameColor = { Friend: "#fff", Hostile: "#fff", Neutral: "#fff", Unknown: "#fff" };
      }
    }
    svg = new ms.Symbol(code, opts).asSVG();
    cache.set(key, svg);
  }
  return svg;
}
