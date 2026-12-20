// 沙盘的静态地表寻路。点坐标和长度始终用地图内部米数。
import { gameSpeed, FOREST_TIME_FACTOR, type Point } from "./route.ts";

export type MoveMode = "move" | "fast";
export interface NavGrid { w: number; h: number; px: number; cells: Uint8Array }
export interface NavInit { grid: NavGrid; graphs?: { url: string; slug: string } }
export interface PathRequest { startHeight: number; elevation: number; id: number; a: Point; b: Point; mode: MoveMode; speed: [number, number]; baseline?: PathResult }
interface TerrainMix { roadFraction: number; forestFraction: number }
export interface PathResult extends TerrainMix { path: Point[]; source?: "direct" | "local" | "main" | "roads" | "fallback" }
export interface PathReply { failed?: boolean; loadFailed?: boolean; id: number; result: PathResult | null }

const FOREST = 2, ROAD = 3, BLOCK = 4;
function blocked(cover: number, building = 0) {
  // 回放中 5（湿地）可按越野车速通过，1（水面）仍阻断。桥面以道路数据为准，不能用桥面离地高度封桥。
  return cover === 1 || cover === BLOCK || (cover !== ROAD && building > 2);
}

export function makeGrid(info: { w: number; h: number; px: number }, land: Uint8Array, buildings: Float32Array, roads: Uint32Array): NavGrid {
  const cells = new Uint8Array(land);
  for (let i = 0; i < cells.length; i++) {
    if (blocked(cells[i], buildings[i])) cells[i] = BLOCK;
  }
  for (const i of roads) {
    if (land[i] === 0 || land[i] === 6) cells[i] = ROAD;
  }
  return { ...info, cells };
}

/** 落在建筑或岸边时只在点击点附近吸附。深水里的点不能凭空移到岸上。 */
export function snapPoint(p: Point, grid: NavGrid, radius = 15): Point | null {
  const { w, h, px, cells } = grid;
  const x = Math.floor(p[0] / px), y = Math.floor(p[1] / px);
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  if (cells[y * w + x] !== BLOCK) return p;
  const n = Math.ceil(radius / px);
  let nearest: Point | null = null, best = radius;
  for (let j = Math.max(0, y - n); j <= Math.min(h - 1, y + n); j++) {
    for (let i = Math.max(0, x - n); i <= Math.min(w - 1, x + n); i++) {
      if (cells[j * w + i] === BLOCK) continue;
      const q: Point = [(i + 0.5) * px, (j + 0.5) * px];
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d <= best) { best = d; nearest = q; }
    }
  }
  return nearest;
}

// 按直线在每个格内的实际长度计入地表占比，斜穿格角时两侧也必须可走。
export function traceCover(grid: NavGrid, a: Point, b: Point): TerrainMix | null {
  const { w, h, cells, px } = grid;
  const ax = a[0] / px, ay = a[1] / px, bx = b[0] / px, by = b[1] / px;
  let x = Math.floor(ax), y = Math.floor(ay);
  const endX = Math.floor(bx), endY = Math.floor(by);
  if (Math.min(x, endX, y, endY) < 0 || Math.max(x, endX) >= w || Math.max(y, endY) >= h) return null;
  const sx = Math.sign(bx - ax), sy = Math.sign(by - ay);
  const tx = 1 / Math.abs(bx - ax), ty = 1 / Math.abs(by - ay);
  let t = 0, road = 0, forest = 0;
  for (;;) {
    const cell = cells[y * w + x];
    if (cell === BLOCK) return null;
    const nx = x === endX ? Infinity : (sx > 0 ? x + 1 - ax : ax - x) * tx;
    const ny = y === endY ? Infinity : (sy > 0 ? y + 1 - ay : ay - y) * ty;
    const next = Math.min(1, nx, ny);
    if (cell === ROAD) road += next - t;
    if (cell === FOREST) forest += next - t;
    if (x === endX && y === endY) return {
      roadFraction: Math.max(0, Math.min(1, road)),
      forestFraction: Math.max(0, Math.min(1, forest)),
    };
    if (Math.abs(nx - ny) < 1e-10) {
      if (cells[y * w + x + sx] === BLOCK || cells[(y + sy) * w + x] === BLOCK) return null;
      x += sx;
      y += sy;
    } else if (nx < ny) x += sx;
    else y += sy;
    t = next;
  }
}

export function trace(grid: NavGrid, a: Point, b: Point): number {
  return traceCover(grid, a, b)?.roadFraction ?? -1;
}

// 以公路耗时为单位。普通移动按距离搜索，计时仍按沿线地表计算。
function weight({ roadFraction, forestFraction }: TerrainMix, off: number, forest: number) {
  return roadFraction + (1 - roadFraction) * off + forestFraction * (forest - off);
}

// 最小堆。更优的候选可重复入队，弹出时用关闭标记跳过旧项。
export class Frontier {
  private nodes: number[] = [];
  private scores: number[] = [];
  get size() { return this.nodes.length; }

  push(node: number, score: number) {
    let i = this.size;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.scores[parent] <= score) break;
      this.scores[i] = this.scores[parent];
      this.nodes[i] = this.nodes[parent];
      i = parent;
    }
    this.scores[i] = score;
    this.nodes[i] = node;
  }

  pop() {
    const first = this.nodes[0], last = this.nodes.pop()!, score = this.scores.pop()!;
    if (this.size) {
      let i = 0;
      while (i * 2 + 1 < this.size) {
        let c = i * 2 + 1;
        if (c + 1 < this.size && this.scores[c + 1] < this.scores[c]) c++;
        if (score <= this.scores[c]) break;
        this.scores[i] = this.scores[c];
        this.nodes[i] = this.nodes[c];
        i = c;
      }
      this.scores[i] = score;
      this.nodes[i] = last;
    }
    return first;
  }
}

const DX = [1, 0, -1, 0, 1, -1, -1, 1], DY = [0, 1, 0, -1, 1, 1, -1, -1];
const length = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export class NavigatorGrid {
  private grid: NavGrid;
  private cost: Float32Array;
  private parent: Int8Array;

  constructor(grid: NavGrid) {
    this.grid = grid;
    this.cost = new Float32Array(grid.cells.length);
    this.parent = new Int8Array(grid.cells.length);
  }

  route(a: Point, b: Point, mode: MoveMode, speed: [number, number], baseline?: PathResult): PathResult | null {
    if (mode === "move") return this.search(a, b, 1, 1);
    // 八向搜索与拉直均是近似，快速移动至少要与普通路线的实际预计时间比较一次。
    const normal = baseline ?? this.search(a, b, 1, 1);
    if (!normal) return null;
    const ratio = gameSpeed(speed[0]) / gameSpeed(speed[1]);
    const forest = ratio * FOREST_TIME_FACTOR;
    const fast = this.search(a, b, ratio, forest);
    const cost = (result: PathResult) => {
      const { path } = result;
      let distance = 0;
      for (let i = 1; i < path.length; i++) distance += length(path[i - 1], path[i]);
      return distance * weight(result, ratio, forest);
    };
    return fast && cost(fast) < cost(normal) ? fast : normal;
  }

  localFast(a: Point, b: Point, speed: [number, number]) {
    const off = Math.max(1, gameSpeed(speed[0])/gameSpeed(speed[1]));
    return this.search(a,b,off,off * FOREST_TIME_FACTOR);
  }

  private search(a: Point, b: Point, off: number, forest: number): PathResult | null {
    const { grid, parent, cost } = this;
    const { cells, w, h, px } = grid;
    const direct = traceCover(grid, a, b);
    const minimum = Math.min(off, 1);
    // 公路与越野车速相同的车辆也可能值得绕开林地。
    if (direct && weight(direct, off, forest) <= minimum + 1e-10) return { path: [a, b], ...direct };
    const cellCost = (cell: number) => cell === ROAD ? 1 : cell === FOREST ? forest : off;
    const x0 = Math.floor(a[0] / px), y0 = Math.floor(a[1] / px);
    const x1 = Math.floor(b[0] / px), y1 = Math.floor(b[1] / px);
    const start = y0 * w + x0, goal = y1 * w + x1;
    if (Math.min(x0, x1, y0, y1) < 0 || Math.max(x0, x1) >= w || Math.max(y0, y1) >= h ||
        cells[start] === BLOCK || cells[goal] === BLOCK) return null;

    const queue = new Frontier();
    parent.fill(0);
    parent[start] = 9;
    cost[start] = 0;
    queue.push(start, 0);
    while (queue.size) {
      const u = queue.pop();
      if (parent[u] < 0) continue;
      if (u === goal) {
        const path: Point[] = [b];
        for (let v = u;;) {
          path.push([(v % w + 0.5) * px, (Math.floor(v / w) + 0.5) * px]);
          if (v === start) break;
          const d = Math.abs(parent[v]) - 1;
          v -= DX[d] + DY[d] * w;
        }
        path.push(a);
        return smooth(grid, path.reverse(), off, forest);
      }
      parent[u] = -parent[u];
      const x = u % w, y = Math.floor(u / w), step = cellCost(cells[u]);
      for (let d = 0; d < 8; d++) {
        const nx = x + DX[d], ny = y + DY[d], v = ny * w + nx;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || parent[v] < 0 || cells[v] === BLOCK) continue;
        if (d >= 4 && (cells[u + DX[d]] === BLOCK || cells[u + DY[d] * w] === BLOCK)) continue;
        const g = cost[u] + (step + cellCost(cells[v])) * (d < 4 ? 0.5 : Math.SQRT1_2);
        if (parent[v] && cost[v] <= g) continue;
        cost[v] = g;
        parent[v] = d + 1;
        const dx = Math.abs(x1 - nx), dy = Math.abs(y1 - ny);
        // 略加权的八向距离使跨全图的交互更快，不保证严格最短。
        queue.push(v, g + minimum * 1.08 * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)));
      }
    }
    return null;
  }
}

// 去掉格子折线的锯齿。每次拉直都重新验障，快速移动还要核对是否增加耗时。
export function smooth(grid: NavGrid, raw: Point[], off: number, forest: number): PathResult {
  const costs = [0];
  for (let i = 1; i < raw.length; i++) {
    const a = raw[i - 1], b = raw[i];
    const mix = traceCover(grid, a, b)!; // 相邻点已在搜索时验障
    costs.push(costs[i - 1] + length(a, b) * weight(mix, off, forest));
  }
  const path = [raw[0]];
  let road = 0, wooded = 0, total = 0;
  for (let i = 0; i < raw.length - 1;) {
    let end = i + 1, best: TerrainMix | null = null, distance = 0;
    for (let j = i + 1; j < raw.length; j++) {
      const f = traceCover(grid, raw[i], raw[j]), len = length(raw[i], raw[j]);
      if (f && len * weight(f, off, forest) <= costs[j] - costs[i] + 1e-6) {
        end = j;
        best = f;
        distance = len;
      } else if (j - end >= 6) break;
    }
    if (best && distance > 0) {
      path.push(raw[end]);
      total += distance;
      road += distance * best.roadFraction;
      wooded += distance * best.forestFraction;
    }
    i = end;
  }
  return { path, roadFraction: total ? road / total : 0, forestFraction: total ? wooded / total : 0 };
}
