import { cruiseTime, type CruiseAmmo, type CruiseShot } from "./cruise.ts";

// 《断箭》游戏内的曲线表。d、dh 和武器库射程均为地图内部单位。
export type FlightAmmo = {
  id: number;
  name: string;
  min: number;
  max: number;
  velocity: number;
} & (CruiseAmmo | {
  kind: 20 | 30 | 40 | 300;
  top?: number;
  accel?: number;
});

// BattleSystemSettings / Interpolate*Trajectory 的首个区间。游戏用该段斜率
// 决定水平方向的推进速度，不用对 2001 个采样点逐段求弧长。
const first = Math.sin(Math.PI / 2000);
const artyLow = 2001 * 0.1 * first;
const artyHigh = 2001 * 0.25 * 0.9 * Math.sin(Math.PI / 2600) ** 0.9;
const mortarLow = 2001 * 0.4 * first;
const mortarHigh = 2001 * 0.35 * 0.9 * first ** 0.85;

export function launchSlope(ammo: Exclude<FlightAmmo, CruiseAmmo>, d: number, dh: number) {
  if (ammo.kind === 300) return 2500 * 2001 * first / d;
  const x = Math.max(0, Math.min(1, (d - ammo.min) / (ammo.max - ammo.min)));
  // 101 档，查表下标最大为 100，表中权重按 101 归一化。
  const r = Math.floor(x * 100) / 101;
  const mix = 0.7125 * r + 0.125 * r ** 3 + 0.1625 * r ** 10.5;
  return ammo.kind === 30
    ? ((mortarLow + mix * (mortarHigh - mortarLow)) * ammo.max + dh) / d
    : artyLow + mix * (artyHigh - artyLow) + 0.97 * dh / d;
}

export type FlightResult =
  | { status: "short" | "long" | "unknown" }
  | { status: "estimate"; seconds: number; min?: number; max?: number };

export function flightTime(ammo: FlightAmmo, d: number, dh: number, shot?: CruiseShot): FlightResult {
  if (!Number.isFinite(d) || !Number.isFinite(dh) || !(ammo.max > ammo.min)) return { status: "unknown" };
  if (d < ammo.min || d <= 0) return { status: "short" };
  if (d > ammo.max) return { status: "long" };
  if (ammo.kind === 200) {
    const time = shot && cruiseTime(ammo, d, shot);
    return time ? { status: "estimate", ...time } : { status: "unknown" };
  }
  const length = d * Math.hypot(1, launchSlope(ammo, d, dh));
  const { velocity: v, top, accel } = ammo;
  let seconds = length / v;
  if (ammo.kind === 40 || ammo.kind === 300) {
    if (!top || top < v || !accel || accel < 0) return { status: "unknown" };
    const ramp = (top - v) / accel;
    const rampLength = (v + top) * ramp / 2;
    seconds = length <= rampLength
      ? 2 * length / (v + Math.sqrt(v * v + 2 * accel * length))
      : ramp + (length - rampLength) / top;
  }
  return seconds > 0 && Number.isFinite(seconds) ? { status: "estimate", seconds } : { status: "unknown" };
}
