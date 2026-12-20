// 地图清单与资源加载。格式说明见 scripts/build_maps.py。
import { assetUrl } from "./assets";
import type { BuildingType, TreeType } from "./scenery";

export interface MapEntry {
  slug: string;
  name: string;
  nameZh: string;
  size: [number, number];
  scene?: string;
  caps: number;
}

export interface Cap {
  label: string;
  c: [number, number];
  poly: [number, number][];
}

export interface Spawn {
  team: number;
  unit: string;
  p: [number, number];
}

export interface MapInfo {
  slug: string;
  name: string;
  nameZh: string;
  size: [number, number];
  height: { w: number; h: number; px: number; base: number; min: number; max: number; display: [number, number] };
  landcover: { w: number; h: number; px: number };
  tactical: boolean;
  caps: Cap[];
  spawns: Spawn[];
  buildings: { count: number; types: BuildingType[] } | null;
  trees: { count: number; types: TreeType[] } | null;
}

export interface MapData {
  info: MapInfo;
  /** 视线高度（米），行优先，行 0 = 北 */
  height: Float32Array;
  /** 建筑高出地面的高度（米） */
  building: Float32Array;
  /** 地物分类：0 开阔 1 水 2 林 3 路 4 建筑 */
  landcover: Uint8Array;
  roadPatches: Uint32Array;
  tactical: ImageBitmap | null;
}

export const COVER_NAMES = ["开阔地", "水面", "林地", "道路", "建筑", "湿地/浅水", "硬化地面"];

export async function loadIndex(): Promise<MapEntry[]> {
  const r = await fetch(assetUrl("maps/index.json"));
  if (!r.ok) throw new Error(`地图清单加载失败：${r.status}`);
  return r.json();
}

async function bitmap(url: string): Promise<ImageBitmap> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} 加载失败：${r.status}`);
  // 高程编码在像素里，必须关掉颜色管理和预乘
  return createImageBitmap(await r.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
}

function pixels(img: ImageBitmap): Uint8ClampedArray {
  const c = new OffscreenCanvas(img.width, img.height);
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(img, 0, 0);
  return g.getImageData(0, 0, img.width, img.height).data;
}

export async function loadMap(slug: string): Promise<MapData> {
  const url = (file: string) => assetUrl(`maps/${slug}/${file}`);
  const response = await fetch(url("map.json"));
  if (!response.ok) throw new Error(`地图信息加载失败（HTTP ${response.status}）`);
  const info: MapInfo = await response.json();
  const [hImg, lcImg, tac, roadPatches] = await Promise.all([
    bitmap(url("height.png")),
    bitmap(url("landcover.png")),
    info.tactical ? bitmap(url("tactical.png")) : Promise.resolve(null),
    fetch(url("roads.bin")).then(async r => {
      if (!r.ok) throw new Error("公路补充数据加载失败");
      return new Uint32Array(await r.arrayBuffer());
    }).catch(err => {
      console.warn(err);
      return new Uint32Array();
    }),
  ]);
  const hp = pixels(hImg);
  const n = info.height.w * info.height.h;
  const height = new Float32Array(n);
  const building = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    height[i] = info.height.base + (hp[i * 4] * 256 + hp[i * 4 + 1]) / 100;
    building[i] = hp[i * 4 + 2] / 4;
  }
  const lp = pixels(lcImg);
  const landcover = new Uint8Array(info.landcover.w * info.landcover.h);
  for (let i = 0; i < landcover.length; i++) landcover[i] = lp[i * 4];
  hImg.close();
  lcImg.close();
  return { info, height, building, landcover, roadPatches, tactical: tac };
}
