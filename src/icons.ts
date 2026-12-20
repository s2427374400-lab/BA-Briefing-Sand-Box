// 单位图标：自己部署的版本用游戏标牌（public/game/labels，本机游戏提取、不进 git），
// 公开版本没有这些文件，自动改用北约军标（milsymbol 生成）。
import { outlineMask, softenMask } from "./label-mask";
import { darkLabel } from "./replay-colors";
import { symbolSVG } from "./milsym";
import { markColorHex, type MarkColor } from "./store";
import type { UnitDef } from "./units";

export type IconMode = "game" | "nato";

let labels: Set<string> | null = null;
export let iconMode: IconMode = "nato";
const base = new URL(`${import.meta.env.BASE_URL}game/labels/`, document.baseURI).href;

/** 标牌名统一规则，和 scripts/extract_labels.py 的 label_key 一致 */
export function labelKey(name: string | undefined): string {
  const n = (name ?? "").replace(/\\/g, "/").split("/").pop()!.toLowerCase();
  return n.endsWith("-label") ? n : `${n}-label`;
}

/** 检测有没有游戏标牌；有就默认用标牌 */
export async function initIcons(): Promise<boolean> {
  try {
    const r = await fetch(`${base}index.json`);
    if (r.ok) labels = new Set(await r.json());
  } catch {
    labels = null;
  }
  if (labels?.size) iconMode = "game";
  return !!labels?.size;
}

export function setIconMode(m: IconMode) {
  iconMode = m === "game" && labels?.size ? "game" : "nato";
}

// 每种标牌只处理一次，线稿和底衬分别从原图生成，所有尺寸和玩家色共用。
const masks = new Map<string, string>();
let sheet: CSSStyleSheet | null = null;
function maskClass(key: string) {
  const cached = masks.get(key);
  if (cached) return cached;
  const cls = `mask-${masks.size}`;
  masks.set(key, cls);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, 0, 0);
    const { width, height } = canvas;
    const backing = ctx.getImageData(0, 0, width, height);
    const lines = new ImageData(backing.data.slice(), width, height);
    outlineMask(lines.data, width, height);
    ctx.putImageData(lines, 0, 0);
    const stroke = canvas.toDataURL();
    softenMask(backing.data, width, height);
    ctx.putImageData(backing, 0, 0);
    if (!sheet) sheet = document.head.appendChild(document.createElement("style")).sheet;
    sheet?.insertRule(`.gl.${cls} { --img: url("${stroke}"); --mask: url("${canvas.toDataURL()}"); }`);
  };
  img.src = `${base}${key}.png`;
  return cls;
}

/** 单位图标 HTML：游戏标牌（白色剪影按阵营/玩家色染色）或军标 SVG；没有对应标牌的单位退回军标 */
export function unitIcon(u: UnitDef, color: MarkColor, size = 22, customHex?: string): string {
  if (iconMode === "game" && labels) {
    const k = labelKey(u.label);
    if (labels.has(k)) {
      const w = Math.round(size * 2.4), h = Math.round(size * 1.25);
      const hex = customHex ?? markColorHex(color);
      return `<span class="gl ${maskClass(k)}${darkLabel(hex) ? " dark" : ""}" style="--gc:${hex};width:${w}px;height:${h}px"></span>`;
    }
  }
  if (iconMode === "game") return symbolSVG(u, color, size, customHex ?? markColorHex(color), true);
  return symbolSVG(u, color, size, customHex);
}
