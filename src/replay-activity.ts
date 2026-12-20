import type { ReplayCapEvent, ReplayKill } from "./replay";

// 常规对局每段 30 秒，最后的零头合入末段。击毁口径与战报保持一致。
export function activityBins(duration: number, kills: ReplayKill[], caps: ReplayCapEvent[]) {
  const end = Math.max(1, duration);
  const step = 30000 * Math.ceil(end / 3600000);
  const count = Math.max(1, Math.round(end / step));
  const bins = Array.from({ length: count }, (_, i) => ({
    from: i * step,
    to: i === count - 1 ? end : (i + 1) * step,
    kills: [0, 0],
    changes: [] as ReplayCapEvent[],
  }));
  const bin = (t: number) => bins[Math.max(0, Math.min(count - 1, Math.floor(t / step)))];
  for (const k of kills) {
    if (k.killerTeam !== k.victimTeam) bin(k.t).kills[k.killerTeam]++;
  }
  for (const change of caps) bin(change.t).changes.push(change);
  return bins;
}
