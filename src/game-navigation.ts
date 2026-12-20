import { Frontier, NavigatorGrid, snapPoint, smooth, traceCover, type NavGrid, type MoveMode, type PathResult } from "./navigation.ts";
import { gameSpeed, FOREST_TIME_FACTOR, type Point } from "./route.ts";

// 对应游戏的 NavMeshAreas，与沙盘 landcover 的取值不同。暂仅处理普通陆地车辆。
const FIELD = 1, ROAD = 8, FOREST = 16, LAND = FIELD | ROAD | FOREST;
const ROAD_CELL = 3;
const ROAD_BIAS = 1.2;
const REPATH_SECONDS = 10;
const MAX_REPLANS = 60; // 网页预算，耗尽时保留末次规划的剩余路线。
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

interface GraphData {
  step: number;
  x: Float32Array;
  y: Float32Array;
  height: Float32Array;
  start: Uint32Array;
  target: Int32Array;
  mask: Uint32Array;
  length: Float32Array;
}

// 读取 scripts/build_navigation.py --graphs 的解压结果。按地图、尺寸和格式版本校验。
export function decodeGraphs(buffer: ArrayBuffer, slug: string, grid: NavGrid) {
  const view = new DataView(buffer);
  let offset = 0;
  const word = () => { const val = view.getUint32(offset, true); offset += 4; return val; };
  if (word() !== 0x32474e42 || word() !== grid.w * grid.px || word() !== grid.h * grid.px ||
      new TextDecoder().decode(new Uint8Array(buffer, 12, 32)).replace(/\0+$/, "") !== slug)
    throw Error("导航数据与地图不匹配");
  offset = 44;
  function read(): GraphData {
    const n = word(), edges = word(), step = word();
    if (!n || !step || offset + n * 16 + edges * 12 > buffer.byteLength) throw Error("导航图尺寸异常");
    const x = new Float32Array(buffer, offset, n);
    const y = new Float32Array(buffer, offset + 4*n, n);
    const height = new Float32Array(buffer, offset + 8*n, n);
    const degrees = new Uint32Array(buffer, offset + 12*n, n);
    offset += 16*n;
    const delta = new Int32Array(buffer, offset, edges);
    const mask = new Uint32Array(buffer, offset + 4*edges, edges);
    const length = new Float32Array(buffer, offset + 8*edges, edges);
    offset += 12*edges;
    const start = new Uint32Array(n + 1), target = new Int32Array(edges);
    for (let i = 0; i < n; i++) {
      if (start[i] + degrees[i] > edges || !Number.isFinite(x[i]+y[i]+height[i])) throw Error("导航节点异常");
      start[i+1] = start[i] + degrees[i];
      for (let j = start[i]; j < start[i+1]; j++) {
        const to = i + delta[j];
        if (to < 0 || to >= n || !Number.isFinite(length[j]) || length[j] < 0) throw Error("导航边异常");
        target[j] = to;
      }
    }
    if (start[n] !== edges) throw Error("导航图边数不符");
    return {step,x,y,height,start,target,mask,length};
  }
  const main = read(), roads = read();
  if (offset !== buffer.byteLength) throw Error("导航数据格式异常");
  return {main, roads};
}

interface NodePoint { xy: Point; h: number; road?: boolean }
const span = (a: NodePoint, b: NodePoint) => Math.hypot(a.xy[0]-b.xy[0], a.xy[1]-b.xy[1], a.h-b.h);

class GraphSearch {
  private data: GraphData;
  private buckets = new Map<number, number[]>();
  private cost: Float64Array;
  private via: Int32Array;
  private parent: Int32Array;
  private available: Uint8Array;
  private closed: Uint8Array;

  constructor(data: GraphData, grid: NavGrid) {
    this.data = data;
    const {x,y,start,mask,step} = data;
    this.cost = new Float64Array(x.length);
    this.via = new Int32Array(x.length);
    this.parent = new Int32Array(x.length);
    this.closed = new Uint8Array(x.length);
    this.available = new Uint8Array(x.length);
    for (let i = 0; i < x.length; i++) {
      if (x[i] < 0 || y[i] < 0 || x[i] >= grid.w * grid.px || y[i] >= grid.h * grid.px) continue;
      for (let e = start[i]; e < start[i+1]; e++) {
        if (!mask[e] || (mask[e] & ~LAND)) continue;
        this.available[i] = 1;
        const key = Math.floor(y[i]/step) * 65536 + Math.floor(x[i]/step);
        const list = this.buckets.get(key);
        if (list) list.push(i); else this.buckets.set(key, [i]);
        break;
      }
    }
  }

  private nearest(p: Point, radius: number, elevation?: number) {
    const {x,y,step} = this.data;
    const cx = Math.floor(p[0]/step), cy = Math.floor(p[1]/step);
    const n = Math.ceil(radius / step), limit = radius * radius;
    let best = -1, min = Infinity;
    for (let j = cy-n; j <= cy+n; j++) for (let i = cx-n; i <= cx+n; i++) {
      const bucket = this.buckets.get(j*65536 + i);
      if (!bucket) continue;
      for (const id of bucket) {
        const dz = elevation === undefined ? 0 : this.data.height[id]-elevation;
        const d = (x[id]-p[0])**2 + (y[id]-p[1])**2 + dz*dz;
        if (d < limit && d <= min) { min = d; best = id; }
      }
    }
    return best;
  }

  groundNear(p: Point) {
    const id = this.nearest(p, Math.SQRT2 * this.data.step);
    return id < 0 ? undefined : this.data.height[id];
  }

  // ProcessPathTask 对主图做球形搜索，终点放宽到四倍。道路图接入只看平面。
  find(a: Point, b: Point, off: number, forest: number, heights?: [number | undefined, number], roadRadius?: number) {
    const radius = Math.SQRT2 * this.data.step;
    const from = this.nearest(a, roadRadius ?? radius, heights?.[0]);
    const to = this.nearest(b, roadRadius ?? 4 * radius, heights?.[1]);
    if (from < 0 || to < 0 || from === to) return null;
    const {x,y,start,target,mask,length} = this.data;
    const {cost,via,parent} = this;
    parent.fill(-1);
    this.closed.fill(0);
    const q = new Frontier();
    q.push(from, 0);
    cost[from] = 0;
    for (let count = 0; q.size && count < 20000;) {
      const u = q.pop();
      if (this.closed[u]) continue;
      if (u === to) {
        const points: NodePoint[] = [], flags: number[] = [];
        for (let i = u;; i = parent[i]) {
          points.push({xy:[x[i],y[i]], h:this.data.height[i], road:roadRadius !== undefined});
          if (i === from) break;
          flags.push(mask[via[i]]);
        }
        return {points:points.reverse(), flags:flags.reverse()};
      }
      this.closed[u] = 1;
      count++;
      for (let e = start[u]; e < start[u+1]; e++) {
        const v = target[e], m = mask[e];
        if (!m || (m & ~LAND) || this.closed[v] || !this.available[v]) continue;
        // 混合边按所需地表中最高的成本计。
        const weight = m & FOREST ? forest : m & FIELD ? off : 1;
        const g = cost[u] + length[e]*weight;
        if (parent[v] !== -1 && cost[v] <= g) continue;
        cost[v] = g;
        parent[v] = u;
        via[v] = e;
        const dx = Math.abs(x[v]-x[to]), dy = Math.abs(y[v]-y[to]);
        const h = roadRadius !== undefined ? 0 : 1.25*(dx + dy + (Math.SQRT2-2)*Math.min(dx,dy));
        q.push(v, g+h);
      }
    }
    return null;
  }
}

// SubGraphControlSystem.Update 只取第一段至少两条连续 Road 边。
// 搜索失败时保留主图，不再从后续公路段重新选取入口。
export function spliceRoadPath(main: NodePoint[], flags: number[], goal: NodePoint, step: number,
  search: (entry: Point, exit: Point, radius: number) => NodePoint[] | undefined) {
  const nodes = main.slice();
  nodes[nodes.length - 1] = goal;
  const start = flags.findIndex((m, i) => m === ROAD && flags[i+1] === ROAD);
  if (start < 0) return {nodes, roadStart: -1};
  let end = start + 2;
  while (flags[end] === ROAD) end++;
  const road = search(nodes[start].xy, nodes[end].xy, 2 * step);
  if (!road || road.length < 2) return {nodes, roadStart: -1};

  // 原出口节点保留在后缀中。若公路直达目标，出口本身已经是请求点。
  const joined = nodes.slice(0, start).concat(road, nodes.slice(end));
  const exit = Math.min(start + road.length, joined.length - 2);
  const target = joined[exit + 1];
  let along = 0, cut = exit;
  for (let i = exit; i >= Math.max(0, start - 1); i--) {
    along += span(joined[i], joined[i+1]);
    const direct = span(joined[i], target);
    if (direct < 2.5 * step && along / 1.415 > direct) cut = i;
  }
  if (cut < exit) joined.splice(cut + 1, exit - cut);
  return {nodes:joined, roadStart: cut > start ? start : -1};
}

// NavigationSystem.GetRoadWidePoint 对宽路的内部节点靠右行驶。
// 沙盘只在地表确认为公路时使用偏移，桥梁和窄路保留原点。
export function roadPoint(grid: NavGrid, prev: Point, cur: Point): Point {
  const d = distance(prev,cur);
  if (d < 1e-5) return cur;
  const dx = (prev[1]-cur[1])/d, dy = (cur[0]-prev[0])/d;
  const x = Math.floor((cur[0]+3.6*dx)/grid.px), y = Math.floor((cur[1]+3.6*dy)/grid.px);
  if (x < 0 || y < 0 || x >= grid.w || y >= grid.h || grid.cells[y*grid.w+x] !== ROAD_CELL) return cur;
  const right: Point = [cur[0]+2.8*dx, cur[1]+2.8*dy];
  return traceCover(grid,cur,right) ? right : cur;
}

// 在线对局的 REPATH_RATE 为 10 秒。沿已验障的预测线推进，无需任何回放坐标。
function advance(grid: NavGrid, path: Point[], speed: [number, number]) {
  const paved = gameSpeed(speed[0]), field = gameSpeed(speed[1]);
  const seconds = (a: Point, b: Point) => {
    const m = traceCover(grid,a,b);
    if (!m) return Infinity;
    return distance(a,b)*(m.roadFraction/paved +
      (1-m.roadFraction+(FOREST_TIME_FACTOR-1)*m.forestFraction)/field);
  };
  let remaining = REPATH_SECONDS;
  for (let i=1; i<path.length; i++) {
    const a=path[i-1], b=path[i], duration=seconds(a,b);
    if (duration <= remaining) { remaining -= duration; continue; }
    if (remaining === 0) return path.slice(0,i);
    // 跨地表的线段按实际经过的公路、越野和林地长度反求位置。
    const at = (t: number): Point => [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])];
    let lo=0, hi=1;
    for (let k=0; k<18; k++) {
      const t=(lo+hi)/2;
      if (seconds(a,at(t)) <= remaining) lo=t;
      else hi=t;
    }
    const prefix=path.slice(0,i);
    if (lo>0) prefix.push(at(lo));
    return prefix;
  }
  return null;
}

function measured(grid: NavGrid, path: Point[]) {
  let total=0, road=0, forest=0;
  for (let i=1; i<path.length; i++) {
    const length=distance(path[i-1],path[i]);
    const mix=traceCover(grid,path[i-1],path[i])!;
    total+=length;
    road+=length*mix.roadFraction;
    forest+=length*mix.forestFraction;
  }
  return {path, roadFraction:total ? road/total : 0, forestFraction:total ? forest/total : 0};
}

export class GraphNavigator {
  private grid: NavGrid;
  private local: NavigatorGrid;
  private main: GraphSearch;
  private step: number;
  private roads: GraphSearch;

  constructor(grid: NavGrid, graphs: ReturnType<typeof decodeGraphs>) {
    this.grid = grid;
    this.local = new NavigatorGrid(grid);
    this.step = graphs.main.step;
    this.main = new GraphSearch(graphs.main, grid);
    this.roads = new GraphSearch(graphs.roads, grid);
  }

  route(a: Point, b: Point, mode: MoveMode, speed: [number,number], baseline?: PathResult, elevation = 0, startHeight?: number): PathResult | null {
    const endHeight = startHeight === undefined ? undefined : startHeight - elevation;
    let leg = this.plan(a,b,mode,speed,baseline,elevation,startHeight,endHeight);
    if (!leg || mode !== "fast" || (leg.source !== "main" && leg.source !== "roads")) return leg;
    const raw: Point[] = [];
    let source = leg.source;
    // 只预测当前移动指令。发生循环、求路失败或达到计算预算时沿上一次可达路径收尾。
    const visited = new Set<number>();
    for (let k=0; k<MAX_REPLANS; k++) {
      const head = advance(this.grid, leg.path, speed);
      if (!head || head.length<2) break;
      const pos = head.at(-1)!;
      const cell = Math.floor(pos[0]/this.grid.px)+this.grid.w*Math.floor(pos[1]/this.grid.px);
      if (visited.has(cell)) break;
      visited.add(cell);
      // 中间位置没有单位实际高度，重新接入主图时以最近地面节点估计。
      const here = this.main.groundNear(pos);
      const delta = here !== undefined && endHeight !== undefined ? here-endHeight : 0;
      const next = this.plan(pos,b,mode,speed,undefined,delta,here,endHeight);
      if (!next || next.source === "fallback") break;
      if (next.source === "roads") source = "roads";
      raw.push(...head.slice(0,-1));
      leg = next;
      if (next.source === "local" || next.source === "direct") break;
    }
    if (!raw.length) return leg;
    raw.push(...leg.path);
    return {...measured(this.grid,raw),source};
  }

  private plan(a: Point, b: Point, mode: MoveMode, speed: [number,number], baseline: PathResult | undefined,
    elevation: number, startHeight?: number, endHeight?: number): PathResult | null {
    const fast = mode === "fast", d = Math.hypot(distance(a,b), elevation);
    const direct = traceCover(this.grid,a,b);
    if (direct && (!fast || d < 75)) return {path:[a,b], ...direct, source:"direct"};
    const fallback = (): PathResult | null => {
      const result = this.local.route(a,b,mode,speed,baseline);
      return result && {...result,source:"fallback"};
    };
    if (d < (fast ? 150 : 800)) {
      // 局部快速寻路不使用长程的 1.2 倍偏好。
      const local = fast ? this.local.localFast(a,b,speed) : this.local.route(a,b,mode,speed);
      return local && {...local,source:"local"};
    }
    const ratio = gameSpeed(speed[0])/gameSpeed(speed[1]);
    const off = fast ? Math.max(1,ratio*ROAD_BIAS) : 1;
    const forest = fast ? Math.max(1,ratio*ROAD_BIAS*FOREST_TIME_FACTOR) : 1;
    const heights: [number | undefined, number] | undefined = endHeight === undefined ? undefined : [startHeight,endHeight];
    const plan = this.main.find(a,b,off,forest,heights);
    if (!plan) return fallback();
    const goal = {xy:b, h:heights?.[1] ?? plan.points.at(-1)!.h};
    const {nodes,roadStart} = spliceRoadPath(plan.points, fast ? plan.flags : [], goal, this.step,
      (entry,exit,radius) => this.roads.find(entry,exit,1,1,undefined,radius)?.points);

    // 以现有地表格代替 Unity 局部导航面。节点可有小幅偏移，但任何一段都不能穿越障碍。
    const raw = [a];
    // 先用局部路径接上公路入口，无公路时接到主图前方。游戏在累积距离
    // 首次超过 800 内部米的节点处截断；障碍物触发的特殊重算不在此处理。
    let first = 1;
    if (fast && roadStart !== 0) {
      const bound = roadStart < 0 ? nodes.length-1 : roadStart;
      let end = 0, travelled = 0;
      while (end < bound && travelled <= 800) {
        travelled += span(nodes[end], nodes[end+1]);
        end++;
      }
      const target = snapPoint(nodes[end].xy,this.grid);
      const local = target && this.local.localFast(a,target,speed);
      if (local) {
        raw.push(...local.path.slice(1));
        first = end+1;
      }
    }
    // PathComponent 从第 1 号节点开始转向，第 0 号是当前所在位置的参考点。
    for (let i=first; i<nodes.length; i++) {
      const node = nodes[i];
      const point = node.road ? roadPoint(this.grid,nodes[i-1].xy,node.xy) : node.xy;
      const next = point === b ? b : snapPoint(point,this.grid);
      if (!next) continue;
      const prev = raw.at(-1)!;
      if (distance(prev,next) < 1e-6 && point !== b) continue;
      if (prev[0] === next[0] && prev[1] === next[1]) continue;
      if (traceCover(this.grid,prev,next)) raw.push(next);
      else {
        const bridge = this.local.route(prev,next,"move",speed);
        if (!bridge) return fallback();
        raw.push(...bridge.path.slice(1));
      }
    }
    if (raw.length < 2 || distance(raw.at(-1)!,b) > 0) return fallback();
    const result = fast ? measured(this.grid,raw) : smooth(this.grid,raw,off,forest);
    return {...result, source:roadStart >= 0 ? "roads" : "main"};
  }
}
