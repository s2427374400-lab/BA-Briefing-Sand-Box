// 同楼多小队兵牌分组规则（纯函数，便于测试）：把一栋楼里的小队排成最多两组兵牌。
//
// 规则（2026-12-21 用户确认版）：
// - 单玩家（该楼只有一位玩家）：同玩家同型号（单位型号 unitId）合并、人数相加；
//   合并后类型 ≤2 → 各占一枚；类型 ≥3 → 已有折叠成一枚（+N，显示折叠数），后进入的一支单独一枚。
// - 同阵营多玩家（无敌对阵营）：每方玩家一组（最多 2 组），组内显示该玩家最后进入的小队所在组、其余折叠 +N；
//   多于 2 方时多出来的玩家并入第 2 组折叠。该楼各枚配色跟随最后进入建筑的玩家。
// - 两阵营争夺（立场 team 不同的小队同时在一栋楼）：两阵营各占一组（team 0 左 / team 1 右）。
//   每组显示「该阵营最后进入的小队所在组」（同玩家同型号合并、人数相加），其余小队折叠：
//   有折叠时名称位置显示 +N；配色 = 该阵营最后进入玩家的颜色；另一阵营不受影响，直到该阵营有新小队进入。
//   例：A0 的 a1、B0 的 b1 在楼内 → 两组各按各自玩家配色；A0 再投 a2 → A 组显示 a2（同型号则人数相加）、配色不变；
//       B1 的 c1 进入 → B 组显示 c1、折叠 b1 为 +N、配色改为 B1；A 组直到 A 阵营再有人进入才变。
export interface GarrisonSquad {
  netId: number;
  unitId: number;
  clientId: number;
  team: 0 | 1;
  /** 当前在楼内的起始时刻（进入建筑的时间） */
  entryMs: number;
}

export interface GarrisonPlan<T extends GarrisonSquad = GarrisonSquad> {
  /** 兵牌显示的小队（同玩家同型号合并组；单玩家 ≥3 类折叠徽标时为空） */
  displayed: T[];
  /** 折叠进 +N 的小队 */
  folded: T[];
  /** 决定该枚兵牌配色的玩家 / 阵营（两阵营争夺 = 该阵营最后进入者；其它模式 = 全楼最后进入者） */
  colorClientId: number;
  colorTeam: 0 | 1;
  /** true：有折叠时名称位置显示 +N（两阵营争夺）；false：名称显示代表小队名 + 角标 +N */
  foldInName: boolean;
}

const byEntry = <T extends GarrisonSquad>(a: T, b: T) => a.entryMs - b.entryMs || a.netId - b.netId;

/** 最后进入建筑的小队（平手按 netId 大者） */
export function pickLastSquad<T extends GarrisonSquad>(list: readonly T[]): T {
  let m = list[0];
  for (const s of list) if (s.entryMs > m.entryMs || (s.entryMs === m.entryMs && s.netId > m.netId)) m = s;
  return m;
}

/** 同玩家 + 同单位型号合并；组按最早进入排序，组内按进入时间排序 */
export function mergeByPlayerType<T extends GarrisonSquad>(list: readonly T[]): T[][] {
  const by = new Map<string, T[]>();
  for (const s of list) {
    const key = `${s.clientId}:${s.unitId}`;
    const arr = by.get(key) ?? [];
    arr.push(s);
    by.set(key, arr);
  }
  const groups = [...by.values()].map((g) => g.slice().sort(byEntry));
  groups.sort((a, b) => byEntry(a[0], b[0]));
  return groups;
}

/** 一栋楼的小队 → 最多两组兵牌的分组计划（输入需已去重同一 netId） */
export function planGarrisonBadges<T extends GarrisonSquad>(squadsIn: readonly T[]): GarrisonPlan<T>[] {
  const squads = squadsIn.slice();
  if (!squads.length) return [];
  const last = pickLastSquad(squads);
  const plans: GarrisonPlan<T>[] = [];
  const teams = [...new Set(squads.map((s) => s.team))].sort((a, b) => a - b);
  if (teams.length >= 2) {
    // 两阵营各占一组（team 0 左 / team 1 右）
    for (const team of teams.slice(0, 2)) {
      const group = squads.filter((s) => s.team === team).sort(byEntry);
      const lastT = pickLastSquad(group);
      const types = mergeByPlayerType(group);
      const displayed = types.find((g) => g.includes(lastT)) ?? [lastT];
      const folded = group.filter((s) => !displayed.includes(s));
      plans.push({ displayed, folded, colorClientId: lastT.clientId, colorTeam: lastT.team, foldInName: true });
    }
    return plans;
  }
  const byPlayer = new Map<number, T[]>();
  for (const s of squads) {
    const arr = byPlayer.get(s.clientId) ?? [];
    arr.push(s);
    byPlayer.set(s.clientId, arr);
  }
  if (byPlayer.size <= 1) {
    const types = mergeByPlayerType(squads);
    if (types.length <= 2) {
      for (const g of types) plans.push({ displayed: g, folded: [], colorClientId: last.clientId, colorTeam: last.team, foldInName: false });
    } else {
      // 类型 ≥3：后进入的一支单独显示，其余已有折叠为 +N
      plans.push({ displayed: [], folded: squads.filter((s) => s !== last).sort(byEntry), colorClientId: last.clientId, colorTeam: last.team, foldInName: false });
      plans.push({ displayed: [last], folded: [], colorClientId: last.clientId, colorTeam: last.team, foldInName: false });
    }
    return plans;
  }
  // 同阵营多玩家：每方玩家一组（最多 2 组）；配色统一跟随全楼最后进入的玩家；多出来的玩家并入第 2 组折叠
  const players = [...byPlayer.entries()]
    .map(([cid, arr]) => ({ cid, arr, lastEntry: Math.max(...arr.map((s) => s.entryMs)), lastNet: Math.max(...arr.map((s) => s.netId)) }))
    .sort((a, b) => b.lastEntry - a.lastEntry || b.lastNet - a.lastNet);
  const shown = players.slice(0, 2);
  const extra = players.slice(2).flatMap((p) => p.arr).sort(byEntry);
  shown.forEach((p, idx) => {
    const types = mergeByPlayerType(p.arr);
    const lastP = pickLastSquad(p.arr);
    const displayed = types.find((g) => g.includes(lastP)) ?? types[0] ?? [];
    let folded = p.arr.filter((s) => !displayed.includes(s)).sort(byEntry);
    if (idx === shown.length - 1 && extra.length) folded = folded.concat(extra);
    if (displayed.length) plans.push({ displayed, folded, colorClientId: last.clientId, colorTeam: last.team, foldInName: false });
  });
  return plans;
}
