import type { MoveMode } from "./navigation";

// 距离存引擎米，车速用单位卡上的 km/h。
export type Point = [number, number];
export type RoadMode = "auto" | "road" | "off";
// 实战回放中，无转向的穿林片段速度约为越野卡速的一半。
export const FOREST_TIME_FACTOR = 2;

// Units.get_MaxSpeedRoad / get_MaxCrossCountrySpeed: float km/h → MathF.Round(m/s, 1).
// 仅在读取车速时取整，林地倍率、寻路成本和用时都在此之后计算。
export function gameSpeed(kmh: number) {
  const x = Math.fround(Math.fround(Math.fround(kmh) * Math.fround(1 / 3.6)) * 10);
  const lo = Math.floor(x);
  return (x - lo === 0.5 && lo % 2 === 0 ? lo : Math.round(x)) / 10;
}

export interface RouteLeg {
  /** 该途经点在实际路径中的序号。旧方案仅有直线，默认每段一个点。 */
  end?: number;
  roadFraction: number;
  /** 占整段的比例，包含在越野里程中。旧标注没有此字段。 */
  forestFraction?: number;
  check: boolean;
}
export interface RoutePlan {
  mode?: MoveMode;
  vehicle?: string;
  speed: [number, number];
  legs: RouteLeg[];
}

export function sampleLeg(a: Point, b: Point, cover: (x: number, y: number) => number): RouteLeg {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  // 每个 3 m 地表格至少采两个中点。硬化地面不一定是公路。
  const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 1.5));
  let road = 0, forest = 0, check = false;
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    const c = cover(a[0] + dx * t, a[1] + dy * t);
    if (c === 3) road++;
    if (c === 2) forest++;
    if (c === 1 || c === 4) check = true;
  }
  return { roadFraction: road / n, forestFraction: forest / n, check };
}

export function setRoadMode(leg: RouteLeg, mode: RoadMode): RouteLeg {
  return mode === "auto" ? leg : { ...leg, forestFraction: 0, roadFraction: mode === "road" ? 1 : 0 };
}

export function estimateRoute(pts: Point[], plan: RoutePlan) {
  const { speed, legs } = plan;
  if (!Array.isArray(speed) || speed.length !== 2 || !speed.every(v => Number.isFinite(v) && v > 0)
      || !Array.isArray(legs) || !pts.length || legs.length >= pts.length) return null;
  const paved = gameSpeed(speed[0]), field = gameSpeed(speed[1]);
  if (!(paved > 0 && field > 0 && Number.isFinite(paved + field))) return null;
  let road = 0, off = 0, forest = 0, check = false, from = 0;
  const stops = [];
  for (let i = 0; i < legs.length; i++) {
    const end = legs[i]?.end ?? i + 1, fraction = legs[i]?.roadFraction;
    const wooded = legs[i]?.forestFraction ?? 0;
    if (!Number.isInteger(end) || end <= from || end >= pts.length ||
        !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
        !Number.isFinite(wooded) || wooded < 0 || wooded > 1 || fraction + wooded > 1 + 1e-9) return null;
    let distance = 0;
    while (from < end) {
      const a = pts[from], b = pts[++from];
      distance += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    road += distance * fraction;
    off += distance * (1 - fraction);
    forest += distance * wooded;
    check ||= legs[i].check;
    stops.push({ end, distance, seconds: road / paved + (off + forest * (FOREST_TIME_FACTOR - 1)) / field });
  }
  if (from !== pts.length - 1) return null;
  return { road, off, forest, check, stops, seconds: stops.at(-1)?.seconds ?? 0 };
}

export function routeTime(seconds: number) {
  const t = Math.round(seconds);
  return [Math.floor(t / 60), t % 60].map(n => String(n).padStart(2, "0")).join(":");
}

/** 射程圈覆盖整张图时跳过地图外的圆周，保留中心标识。 */
export function coversMap([x, y]: Point, radius: number, width: number, height: number) {
  return radius >= Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
}
