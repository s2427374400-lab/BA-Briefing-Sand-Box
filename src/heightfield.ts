// 高程场：高度采样、射线拾取、真实断箭视野/穿林/烟幕/废墟通视计算。
// 坐标单位米（引擎单位，界面显示距离 × 2），x 向东，y 向南（原点地图左上角）。
import type { MapData } from "./maps";

export const WATER = 1, FOREST = 2, BUILDING = 4;

// ---------- 游戏实测视野参数（FowOfWarConfig & FogOfWarFilter.FilterCore） ----------
/** 林地基础阻光值：前 21 引擎米（界面 42 m）无额外衰减，之后每米递增 +0.75 */
export const FOREST_OPACITY = -15.0;
export const FOREST_MULTIPLAY = 0.75;
/** 林地树冠高度（米）：射线在地面 +15 m 以上可越过林线 */
export const FOREST_HEIGHT = 15.0;
export const FOREST_COVER = 2.0;
export const BUILDING_COVER = 2.0;
/** 烟幕阻光：每米成本 1 + 3n，高度 20 m */
export const SMOKE_OPACITY = 1.0;
export const SMOKE_MULTIPLAY = 3.0;
export const SMOKE_HEIGHT = 20.0;
/** 极近距强行发现阈值（引擎 m，界面 90 m）：此距离内跳过林地额外衰减、烟幕只计物理距离 */
export const MIN_DETECT_DIST = 45.0;
/** 队友点亮后允许“隔林射击”的最大穿林厚度（引擎 m，界面 90 m） */
export const MAX_SHOOTABLE_FOREST = 45.0;
/** 驻楼观察时自身建筑周围豁免遮挡的距离（米，FOWToolService.Filter） */
export const SELF_CLEARANCE = 30.0;
/** 非驻楼单位贴近障碍的微小容差（米），避免图标边缘误挡自身 */
export const OPEN_CLEARANCE = 8.0;
/** 地形微起伏遮挡容差（米，FowOfWarConfig.TerrainOcclusionHeightThreshold） */
export const TERRAIN_OCCLUSION_THRESH = 1.0;
/** 反隐蔽倍率上限（FowOfWarConfig.MaxAntiVisible） */
export const MAX_ANTI_VISIBLE = 1.5;
/** 建筑被摧毁后的废墟残骸高度（米）：不再遮挡地面 2 m 视线 */
export const RUBBLE_HEIGHT = 1.5;

export interface SmokePuff {
  x: number;
  y: number;
  r: number;
}

export interface RubbleFootprint {
  wx: number;
  wz: number;
  c: number;
  s: number;
  hx: number;
  hz: number;
  shape: "box" | "cyl" | "sphere";
  /** 倒塌后的真实残骸高度（米）：可进人残骸保留较矮壳体，船/堡垒/模拟铲除压平至 RUBBLE_HEIGHT */
  ruinH?: number;
}

export interface ViewshedOptions {
  rays?: number;
  targetH?: number;
  /** 观察者是否驻楼：无精确足迹时退回 30 m 球形豁免，有 ignoreFootprints 时按本栋建筑精确外廓豁免 */
  inBuilding?: boolean;
  /** 驻楼观察者所在建筑的精确足迹（含多体块/旋转朝向），优先替代固定 30 m 豁免以彻底消除大型/高层建筑自遮挡 */
  ignoreFootprints?: readonly RubbleFootprint[];
  /** 对空目标时无视林地遮挡（仅地形/建筑/烟幕生效） */
  ignoreForest?: boolean;
  /** 外圈目标隐蔽倍率 M = stealth * cover / reveal（默认 1.0 = 开阔载具） */
  outerMul?: number;
  /** 内圈目标隐蔽倍率（可选，如 3.0 = 隐蔽 3 侦察/狙击，对应游戏内 ALT 绿线） */
  innerMul?: number;
  /** 可选径向步长下限（米，全队联合迷雾快速采样用） */
  ringStep?: number;
  /** 可选子步采样间距（米，默认与高程像素一致） */
  sampleStep?: number;
}

export interface ViewshedResult {
  rings: number;
  ringStep: number;
  /** 0 不可见，1 外圈可见，2 内圈可见 */
  vis: Uint8Array;
}

export interface LosOptions {
  clearA?: number;
  clearB?: number;
  /** 起点/终点驻楼时的精确自身建筑足迹，避免大跨度/高层建筑屋顶反向遮挡进出视线 */
  ignoreA?: readonly RubbleFootprint[];
  ignoreB?: readonly RubbleFootprint[];
  ignoreForest?: boolean;
}

export interface LosResult {
  /** 是否未被地形或实心建筑物理阻挡 */
  physicalVisible: boolean;
  /** 综合可见状态（物理通视且未穿烟阻断） */
  visible: boolean;
  /** 第一个遮挡点离起点的距离（引擎 m） */
  blockedAt: number | null;
  blockedBy: "地形" | "建筑" | "烟幕" | null;
  /** 视线低于林冠 15 m 穿过林地的累计厚度（引擎 m） */
  forestMeters: number;
  /** 穿林产生的额外视野消耗（引擎 m，不含林地本身的物理距离） */
  forestExtraCost: number;
  /** 视线低于 20 m 穿过烟幕的累计厚度（引擎 m） */
  smokeMeters: number;
  /** 看穿该路径发现开阔隐蔽 1 目标所需的最低对地视野（引擎 m）；物理阻挡为 Infinity */
  requiredOptics: number;
  /** 若目标由队友点亮，是否满足隔林/隔烟射击条件（无烟且穿林 <= 45 引擎 m） */
  shootableWhenSpotted: boolean;
}

/** 精确等价于 FilterCore 逐 1 m 累加 sum_{n=1..m} max(1, -15 + 0.75n) */
export function forestTotalCost(m: number): number {
  if (m <= 21) return Math.max(0, m);
  return 21 + 0.375 * ((m + 0.5) * (m + 0.5) - 21.5 * 21.5) - 15 * (m - 21);
}

/** 精确等价于 FilterCore 逐 1 m 累加 sum_{n=1..m} (1 + 3n) */
export function smokeTotalCost(m: number): number {
  if (m <= 0) return 0;
  return m + 1.5 * m * (m + 1);
}

/** 预计算一组旋转足迹外扩 pad 米后的世界 AABB，用于视野热循环快速剔除 */
function footprintsBounds(fps: readonly RubbleFootprint[], pad: number): [number, number, number, number] {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < fps.length; i++) {
    const f = fps[i];
    const scale = f.shape === "cyl" || f.shape === "sphere" ? 1.03 : 1;
    const rx = (f.hx + pad) * scale;
    const rz = (f.hz + pad) * scale;
    const ex = Math.abs(f.c) * rx + Math.abs(f.s) * rz;
    const ez = Math.abs(f.s) * rx + Math.abs(f.c) * rz;
    if (f.wx - ex < minX) minX = f.wx - ex;
    if (f.wx + ex > maxX) maxX = f.wx + ex;
    if (f.wz - ez < minY) minY = f.wz - ez;
    if (f.wz + ez > maxY) maxY = f.wz + ez;
  }
  return [minX, maxX, minY, maxY];
}

/** 判断高程像素中心 (x, y) 是否落在任一建筑足迹（外扩 pad 米覆盖 3 m 烘焙栅格边缘）内 */
function insideFootprints(x: number, y: number, fps: readonly RubbleFootprint[], pad: number): boolean {
  for (let i = 0; i < fps.length; i++) {
    const f = fps[i];
    const dx = x - f.wx, dz = y - f.wz;
    const lx = dx * f.c - dz * f.s;
    const lz = dx * f.s + dz * f.c;
    const rx = f.hx + pad, rz = f.hz + pad;
    if (f.shape === "cyl" || f.shape === "sphere") {
      if ((lx * lx) / Math.max(rx * rx, 1) + (lz * lz) / Math.max(rz * rz, 1) <= 1.05) return true;
    } else if (Math.abs(lx) <= rx && Math.abs(lz) <= rz) {
      return true;
    }
  }
  return false;
}

export class HeightField {
  readonly W: number;
  readonly H: number;
  readonly w: number;
  readonly h: number;
  readonly px: number;
  private lcw: number;
  private lch: number;
  private lcpx: number;
  private readonly baseBuilding: Float32Array;
  private activeBuilding: Float32Array;
  private rubbleMask: Uint8Array;
  private rubbleSig = "";
  private smokes: SmokePuff[] = [];
  /** 渲染网格的采样间隔（米），标注贴地用同一套网格，避免浮空或钻地 */
  meshStep = 1;
  meshW = 1;
  meshH = 1;
  private mesh: Float32Array = new Float32Array(1);

  constructor(readonly data: MapData) {
    const { info } = data;
    [this.W, this.H] = info.size;
    this.w = info.height.w;
    this.h = info.height.h;
    this.px = info.height.px;
    this.lcw = info.landcover.w;
    this.lch = info.landcover.h;
    this.lcpx = info.landcover.px;
    this.baseBuilding = data.building;
    this.activeBuilding = new Float32Array(data.building);
    this.rubbleMask = new Uint8Array(data.building.length);
  }

  /** 更新场上的烟幕球列表（由主程序从标注同步） */
  setSmokes(puffs: SmokePuff[]) {
    this.smokes = puffs;
  }

  /** 更新被摧毁建筑的废墟足迹：按各建筑真实残骸高度压低活跃建筑高程栅格 */
  setRubble(footprints: RubbleFootprint[], sig: string): boolean {
    if (sig === this.rubbleSig) return false;
    this.rubbleSig = sig;
    this.activeBuilding.set(this.baseBuilding);
    this.rubbleMask.fill(0);
    const pad = this.px * 0.65;
    for (const f of footprints) {
      const targetH = f.ruinH ?? RUBBLE_HEIGHT;
      const ex = Math.abs(f.c) * f.hx + Math.abs(f.s) * f.hz + pad;
      const ez = Math.abs(f.s) * f.hx + Math.abs(f.c) * f.hz + pad;
      const ix0 = Math.max(0, Math.floor((f.wx - ex) / this.px));
      const ix1 = Math.min(this.w - 1, Math.ceil((f.wx + ex) / this.px));
      const iy0 = Math.max(0, Math.floor((f.wz - ez) / this.px));
      const iy1 = Math.min(this.h - 1, Math.ceil((f.wz + ez) / this.px));
      const rx = f.hx + pad, rz = f.hz + pad;
      const round = f.shape === "cyl" || f.shape === "sphere";
      const invRx2 = round ? 1 / Math.max(rx * rx, 1) : 0;
      const invRz2 = round ? 1 / Math.max(rz * rz, 1) : 0;
      for (let iy = iy0; iy <= iy1; iy++) {
        const py = (iy + 0.5) * this.px;
        const dz = py - f.wz;
        const row = iy * this.w;
        for (let ix = ix0; ix <= ix1; ix++) {
          const dx = (ix + 0.5) * this.px - f.wx;
          const lx = dx * f.c - dz * f.s;
          const lz = dx * f.s + dz * f.c;
          const hit = round ? lx * lx * invRx2 + lz * lz * invRz2 <= 1.05 : Math.abs(lx) <= rx && Math.abs(lz) <= rz;
          if (hit) {
            const idx = row + ix;
            if (this.activeBuilding[idx] > targetH) this.activeBuilding[idx] = targetH;
            this.rubbleMask[idx] = 1;
          }
        }
      }
    }
    return true;
  }

  /** 双线性插值地面（视线）高度 */
  ground(x: number, y: number): number {
    const fx = Math.min(Math.max(x / this.px - 0.5, 0), this.w - 1.001);
    const fy = Math.min(Math.max(y / this.px - 0.5, 0), this.h - 1.001);
    const ix = fx | 0, iy = fy | 0, ax = fx - ix, ay = fy - iy;
    const H = this.data.height, i = iy * this.w + ix;
    return (H[i] * (1 - ax) + H[i + 1] * ax) * (1 - ay) + (H[i + this.w] * (1 - ax) + H[i + this.w + 1] * ax) * ay;
  }

  /** 当前有效建筑/大型障碍高度（已计入废墟坍塌） */
  building(x: number, y: number): number {
    const ix = Math.min(Math.max((x / this.px) | 0, 0), this.w - 1);
    const iy = Math.min(Math.max((y / this.px) | 0, 0), this.h - 1);
    return this.activeBuilding[iy * this.w + ix];
  }

  /** 该点是否位于被摧毁的建筑废墟上 */
  isRubble(x: number, y: number): boolean {
    const ix = Math.min(Math.max((x / this.px) | 0, 0), this.w - 1);
    const iy = Math.min(Math.max((y / this.px) | 0, 0), this.h - 1);
    return this.rubbleMask[iy * this.w + ix] === 1;
  }

  cover(x: number, y: number): number {
    const ix = Math.min(Math.max((x / this.lcpx) | 0, 0), this.lcw - 1);
    const iy = Math.min(Math.max((y / this.lcpx) | 0, 0), this.lch - 1);
    return this.data.landcover[iy * this.lcw + ix];
  }

  smokeAt(x: number, y: number): boolean {
    const sm = this.smokes;
    for (let i = 0; i < sm.length; i++) {
      const s = sm[i];
      const dx = x - s.x, dy = y - s.y;
      if (dx * dx + dy * dy <= s.r * s.r) return true;
    }
    return false;
  }

  inside(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x <= this.W && y <= this.H;
  }

  /** 建渲染网格：每边最多 maxSeg 段，返回顶点高度（行优先） */
  buildMesh(maxSeg: number): Float32Array {
    this.meshStep = Math.max(this.W, this.H) / maxSeg;
    this.meshW = Math.round(this.W / this.meshStep) + 1;
    this.meshH = Math.round(this.H / this.meshStep) + 1;
    const m = new Float32Array(this.meshW * this.meshH);
    const sx = this.W / (this.meshW - 1), sy = this.H / (this.meshH - 1);
    for (let j = 0; j < this.meshH; j++)
      for (let i = 0; i < this.meshW; i++) m[j * this.meshW + i] = this.ground(i * sx, j * sy);
    this.mesh = m;
    return m;
  }

  /** 按渲染网格三角面插值的高度（标注贴地用） */
  meshHeight(x: number, y: number): number {
    const sx = this.W / (this.meshW - 1), sy = this.H / (this.meshH - 1);
    const fx = Math.min(Math.max(x / sx, 0), this.meshW - 1.001);
    const fy = Math.min(Math.max(y / sy, 0), this.meshH - 1.001);
    const ix = fx | 0, iy = fy | 0, ax = fx - ix, ay = fy - iy;
    const m = this.mesh, i = iy * this.meshW + ix;
    return (m[i] * (1 - ax) + m[i + 1] * ax) * (1 - ay) + (m[i + this.meshW] * (1 - ax) + m[i + this.meshW + 1] * ax) * ay;
  }

  /**
   * 射线与地形求交（世界坐标：X = x，Y = 高度 × exag，Z = y）。
   * 先按半个像素步进找到穿入点，再二分细化。
   */
  raycast(o: [number, number, number], d: [number, number, number], exag: number): [number, number] | null {
    const step = this.px * 0.75;
    const maxT = 4 * Math.max(this.W, this.H) + Math.abs(o[1]) * 4;
    let prevT = 0;
    for (let t = 0; t < maxT; t += step) {
      const x = o[0] + d[0] * t, z = o[2] + d[2] * t, y = o[1] + d[1] * t;
      if (!this.inside(x, z)) {
        if (t > 0 && d[1] >= 0) return null;
        prevT = t;
        continue;
      }
      if (y <= this.ground(x, z) * exag) {
        let a = prevT, b = t;
        for (let k = 0; k < 20; k++) {
          const m = (a + b) / 2;
          const mx = o[0] + d[0] * m, mz = o[2] + d[2] * m;
          if (o[1] + d[1] * m <= this.ground(mx, mz) * exag) b = m;
          else a = m;
        }
        return [o[0] + d[0] * b, o[2] + d[2] * b];
      }
      prevT = t;
    }
    return null;
  }

  /**
   * 真实断箭视野范围：
   * - 地形与实心建筑/油罐/集装箱作为硬遮挡（已被摧毁为废墟的建筑不遮挡）
   * - 林地采用游戏精确的累进衰减：前 21 引擎米（界面 42 m）无额外衰减，之后按 -15 + 0.75n 二次增长
   * - 烟幕按 1 + 3n 强衰减，高度 20 m
   * - 屋顶/山顶/直升机等高处视角，若射线俯角高于林冠（15 m）或烟顶（20 m），可越过林/烟看远方
   * - 支持双圈输出（vis = 1 外圈，vis = 2 内圈，对应游戏内 ALT 键双线视野工具）
   */
  viewshed(p: [number, number], eye: number, optics: number, opts: ViewshedOptions = {}): ViewshedResult {
    const rays = opts.rays ?? 360;
    const targetH = opts.targetH ?? 2;
    const inBuilding = opts.inBuilding ?? false;
    const ignoreForest = opts.ignoreForest ?? false;
    const outerMul = Math.max(1 / MAX_ANTI_VISIBLE, opts.outerMul ?? 1);
    const innerMul = opts.innerMul ?? 0;

    const outerBudget = Math.max(MIN_DETECT_DIST, optics / outerMul);
    const innerBudget = innerMul > 0 ? Math.max(MIN_DETECT_DIST, optics / innerMul) : 0;
    const scanR = outerBudget;

    const ringStep = Math.max(opts.ringStep ?? this.px * 2, scanR / 180);
    const rings = Math.max(1, Math.ceil(scanR / ringStep));
    const subStep = Math.max(this.px, opts.sampleStep ?? this.px);
    const sub = Math.max(1, Math.round(ringStep / subStep));
    const ds = ringStep / sub;
    const vis = new Uint8Array(rays * (rings + 1));

    const z0 = this.ground(p[0], p[1]) + eye;
    const ignoreFp = opts.ignoreFootprints && opts.ignoreFootprints.length > 0 ? opts.ignoreFootprints : null;
    const bldClear = ignoreFp ? OPEN_CLEARANCE : inBuilding ? SELF_CLEARANCE : OPEN_CLEARANCE;
    const px = this.px;
    const igPad = Math.max(px * 1.5, 4.5);
    let igMinX = 0, igMaxX = -1, igMinY = 0, igMaxY = -1;
    if (ignoreFp) [igMinX, igMaxX, igMinY, igMaxY] = footprintsBounds(ignoreFp, igPad);
    const hasSmokes = this.smokes.length > 0;
    const H = this.data.height;
    const B = this.activeBuilding;
    const LC = this.data.landcover;
    const w = this.w, h = this.h, invPx = 1 / px;
    const lcw = this.lcw, lch = this.lch, invLcPx = 1 / this.lcpx;

    // 预分配每条射线的林地/烟幕分段缓存，避免循环内 GC
    const maxSegs = rings * sub + 4;
    const segSlope = new Float32Array(maxSegs);
    const segKind = new Uint8Array(maxSegs); // 1 = 林地, 2 = 烟幕
    const segLen = new Float32Array(maxSegs);

    for (let i = 0; i < rays; i++) {
      const a = (i / rays) * Math.PI * 2, dx = Math.cos(a), dy = Math.sin(a);
      let maxSlope = -Infinity;
      let nSeg = 0;
      let minSegSlope = Infinity;
      let allForest = 0;
      let allSmoke = 0;
      const base = i * (rings + 1);
      vis[base] = innerBudget > 0 ? 2 : 1;

      for (let k = 1; k <= rings; k++) {
        let seen = 0;
        for (let s = 1; s <= sub; s++) {
          const d = (k - 1 + s / sub) * ringStep;
          const x = p[0] + dx * d, y = p[1] + dy * d;
          if (x < 0 || y < 0 || x > this.W || y > this.H) break;

          // 内联双线性地面采样，避免热循环函数调用开销
          let fx = x * invPx - 0.5;
          let fy = y * invPx - 0.5;
          if (fx < 0) fx = 0; else if (fx > w - 1.001) fx = w - 1.001;
          if (fy < 0) fy = 0; else if (fy > h - 1.001) fy = h - 1.001;
          const ix = fx | 0, iy = fy | 0, ax = fx - ix, ay = fy - iy;
          const gi = iy * w + ix;
          const g = (H[gi] * (1 - ax) + H[gi + 1] * ax) * (1 - ay)
            + (H[gi + w] * (1 - ax) + H[gi + w + 1] * ax) * ay;

          if (s === sub) {
            const st = (g + targetH - z0) / d;
            if (st >= maxSlope) {
              let fM = 0, sM = 0;
              if (nSeg > 0) {
                if (st <= minSegSlope) {
                  // 常见情况：射线低于沿途所有林冠/烟顶，直接 O(1) 取累计值
                  fM = allForest;
                  sM = allSmoke;
                } else {
                  // 高处俯视（楼顶/山顶/直升机）：只计入射线确实穿过的林冠/烟幕
                  for (let m = 0; m < nSeg; m++) {
                    if (st <= segSlope[m]) {
                      if (segKind[m] === 1) fM += segLen[m];
                      else sM += segLen[m];
                    }
                  }
                }
              }
              const opacityDist = d
                + (fM > 21 ? forestTotalCost(fM) - fM : 0)
                + (sM > 0 ? smokeTotalCost(sM) - sM : 0);
              if (innerBudget > 0 && opacityDist <= innerBudget) seen = 2;
              else if (opacityDist <= outerBudget) seen = 1;
            }
          }

          // 更新硬遮挡最大仰角（地形 + 未摧毁的建筑/大型障碍）
          if (d > 6) {
            const stG = (g - TERRAIN_OCCLUSION_THRESH - z0) / d;
            if (stG > maxSlope) maxSlope = stG;
          }
          if (d > bldClear) {
            let bix = (x * invPx) | 0, biy = (y * invPx) | 0;
            if (bix < 0) bix = 0; else if (bix >= w) bix = w - 1;
            if (biy < 0) biy = 0; else if (biy >= h) biy = h - 1;
            const bh = B[biy * w + bix];
            if (bh > RUBBLE_HEIGHT) {
              let skip = false;
              if (ignoreFp) {
                const pxX = (bix + 0.5) * px;
                const pxY = (biy + 0.5) * px;
                if (pxX >= igMinX && pxX <= igMaxX && pxY >= igMinY && pxY <= igMaxY) {
                  skip = insideFootprints(pxX, pxY, ignoreFp, igPad);
                }
              }
              if (!skip) {
                const stB = (g + bh - z0) / d;
                if (stB > maxSlope) maxSlope = stB;
              }
            }
          }

          // 记录林地与烟幕阻光段（45 引擎米极近距离内不叠加额外衰减）
          if (d > MIN_DETECT_DIST) {
            if (hasSmokes && this.smokeAt(x, y)) {
              const cs = (g + SMOKE_HEIGHT - z0) / d;
              if (cs < minSegSlope) minSegSlope = cs;
              allSmoke += ds;
              if (nSeg > 0 && segKind[nSeg - 1] === 2 && Math.abs(cs - segSlope[nSeg - 1]) < 0.015) {
                segLen[nSeg - 1] += ds;
                if (cs > segSlope[nSeg - 1]) segSlope[nSeg - 1] = cs;
              } else {
                segSlope[nSeg] = cs;
                segKind[nSeg] = 2;
                segLen[nSeg] = ds;
                nSeg++;
              }
            } else if (!ignoreForest) {
              let lix = (x * invLcPx) | 0, liy = (y * invLcPx) | 0;
              if (lix < 0) lix = 0; else if (lix >= lcw) lix = lcw - 1;
              if (liy < 0) liy = 0; else if (liy >= lch) liy = lch - 1;
              if (LC[liy * lcw + lix] === FOREST) {
                const cs = (g + FOREST_HEIGHT - z0) / d;
                if (cs < minSegSlope) minSegSlope = cs;
                allForest += ds;
                if (nSeg > 0 && segKind[nSeg - 1] === 1 && Math.abs(cs - segSlope[nSeg - 1]) < 0.015) {
                  segLen[nSeg - 1] += ds;
                  if (cs > segSlope[nSeg - 1]) segSlope[nSeg - 1] = cs;
                } else {
                  segSlope[nSeg] = cs;
                  segKind[nSeg] = 1;
                  segLen[nSeg] = ds;
                  nSeg++;
                }
              }
            }
          }
        }
        vis[base + k] = seen;
      }
    }
    return { rings, ringStep, vis };
  }

  /**
   * 精确两点通视（逐 1 m 步进，对应游戏 FogOfWarFilter.FilterCore & IsTargetShootable）：
   * 返回物理通视结果、穿林厚度与额外视野消耗、穿烟厚度、发现隐蔽 1 目标所需视野、以及队友点亮时能否隔林射击。
   */
  lineOfSight(a: [number, number], b: [number, number], eyeA = 2, eyeB = 2, opts: LosOptions = {}): LosResult {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-3) {
      return {
        physicalVisible: true, visible: true, blockedAt: null, blockedBy: null,
        forestMeters: 0, forestExtraCost: 0, smokeMeters: 0, requiredOptics: 0, shootableWhenSpotted: true,
      };
    }
    const za = this.ground(a[0], a[1]) + eyeA, zb = this.ground(b[0], b[1]) + eyeB;
    const ignoreA = opts.ignoreA && opts.ignoreA.length > 0 ? opts.ignoreA : null;
    const ignoreB = opts.ignoreB && opts.ignoreB.length > 0 ? opts.ignoreB : null;
    const clearA = ignoreA ? OPEN_CLEARANCE : (opts.clearA ?? OPEN_CLEARANCE);
    const clearB = ignoreB ? OPEN_CLEARANCE : (opts.clearB ?? OPEN_CLEARANCE);
    const px = this.px;
    const igPad = Math.max(px * 1.5, 4.5);
    let aMinX = 0, aMaxX = -1, aMinY = 0, aMaxY = -1;
    let bMinX = 0, bMaxX = -1, bMinY = 0, bMaxY = -1;
    if (ignoreA) [aMinX, aMaxX, aMinY, aMaxY] = footprintsBounds(ignoreA, igPad);
    if (ignoreB) [bMinX, bMaxX, bMinY, bMaxY] = footprintsBounds(ignoreB, igPad);
    const ignoreForest = opts.ignoreForest ?? false;
    const hasSmokes = this.smokes.length > 0;

    const n = Math.max(2, Math.ceil(dist));
    const ds = dist / n;
    let forestMeters = 0;
    let forestCostMeters = 0;
    let smokeMeters = 0;
    let smokeCostMeters = 0;
    let firstSmokeAt: number | null = null;

    for (let k = 1; k < n; k++) {
      const t = k / n, x = a[0] + dx * t, y = a[1] + dy * t, s = dist * t;
      const ray = za + (zb - za) * t;
      const g = this.ground(x, y);
      if (s > 6 && dist - s > 6 && g - TERRAIN_OCCLUSION_THRESH > ray) {
        return {
          physicalVisible: false, visible: false, blockedAt: s, blockedBy: "地形",
          forestMeters, forestExtraCost: forestTotalCost(forestCostMeters) - forestCostMeters,
          smokeMeters, requiredOptics: Infinity, shootableWhenSpotted: false,
        };
      }
      if (s >= clearA && dist - s >= clearB) {
        const bix = Math.min(Math.max((x / px) | 0, 0), this.w - 1);
        const biy = Math.min(Math.max((y / px) | 0, 0), this.h - 1);
        const bh = this.activeBuilding[biy * this.w + bix];
        if (bh > RUBBLE_HEIGHT && g + bh > ray) {
          let skip = false;
          if (ignoreA || ignoreB) {
            const pxX = (bix + 0.5) * px;
            const pxY = (biy + 0.5) * px;
            if (ignoreA && pxX >= aMinX && pxX <= aMaxX && pxY >= aMinY && pxY <= aMaxY && insideFootprints(pxX, pxY, ignoreA, igPad)) {
              skip = true;
            } else if (ignoreB && pxX >= bMinX && pxX <= bMaxX && pxY >= bMinY && pxY <= bMaxY && insideFootprints(pxX, pxY, ignoreB, igPad)) {
              skip = true;
            }
          }
          if (!skip) {
            return {
              physicalVisible: false, visible: false, blockedAt: s, blockedBy: "建筑",
              forestMeters, forestExtraCost: forestTotalCost(forestCostMeters) - forestCostMeters,
              smokeMeters, requiredOptics: Infinity, shootableWhenSpotted: false,
            };
          }
        }
      }
      if (hasSmokes && this.smokeAt(x, y) && g + SMOKE_HEIGHT > ray) {
        smokeMeters += ds;
        if (s > MIN_DETECT_DIST) smokeCostMeters += ds;
        if (firstSmokeAt === null && smokeMeters > 0.5) firstSmokeAt = s;
      } else if (!ignoreForest && this.cover(x, y) === FOREST && g + FOREST_HEIGHT > ray) {
        forestMeters += ds;
        if (s > MIN_DETECT_DIST) forestCostMeters += ds;
      }
    }

    const forestExtraCost = Math.max(0, forestTotalCost(forestCostMeters) - forestCostMeters);
    const smokeExtraCost = Math.max(0, smokeTotalCost(smokeCostMeters) - smokeCostMeters);
    const requiredOptics = dist + forestExtraCost + smokeExtraCost;
    const smokeBlocked = smokeMeters > 0.5 && dist > MIN_DETECT_DIST;
    const shootableWhenSpotted = smokeMeters <= 0.5 && forestMeters <= MAX_SHOOTABLE_FOREST;
    return {
      physicalVisible: true,
      visible: !smokeBlocked,
      blockedAt: smokeBlocked ? firstSmokeAt : null,
      blockedBy: smokeBlocked ? "烟幕" : null,
      forestMeters,
      forestExtraCost,
      smokeMeters,
      requiredOptics,
      shootableWhenSpotted,
    };
  }
}
