// 单位画成哪种模型、放在空中还是地面（移植自 BA-Briefing 的 src/replay/unit-kinds.ts）。
// 兵种（UnitClass）只看单位表的 CategoryType 与 Role；同一兵种里形态可以差很远：
// 侦察类有徒步小队、侦察坦克、侦察步战和无人机，火炮类有自行榴弹炮、火箭炮和迫击炮，
// “其他”类有指挥车、气球和舰船。这里再按单位表的 Type 与 Role 细分。
//
// fusion 的 units.json 里 role 是英文字符串、cat/type 也是字符串、没有 CategoryType/Role 数字，
// 但每个单位 id 与 BA-Briefing 的 tables.json 一一对应（474/474 已核对）。
// 因此下面把 fusion 的 (cat, type, role) 还原成 Briefing 的 (category, type, role) 数字，
// 再走原版 modelKindOf / roleKindOf 规则，保证两边模型选型完全一致。

import type { UnitDef } from "./units";
import { unitClass, type UnitClass } from "./unit-class.ts";

/**
 * 兵种之外的形态变体：侦察类里的徒步小队、侦察坦克、侦察步战，固定翼与旋翼无人机；
 * 步战类里的反坦克车，火炮类里的火箭炮与迫击炮，防空类里的近程防空，武装直升机，轰炸机。
 */
export type UnitVariant =
  | "reconFoot" | "reconTank" | "reconIfv" | "drone" | "rotorDrone"
  | "atgmCarrier" | "mlrs" | "mortar" | "shorad" | "attackHeli" | "bomber";

/** 单位表的 Type 字段。 */
export const UnitType = { Foot: 2, Vehicle: 4, Rotary: 8, FixedWing: 16, Ship: 32 } as const;
/**
 * 单位表 Role 里用到的几个值。单位表没有写 Role 的含义，名称按同一 Role 下的单位推断：
 * 13 在步战类里是反坦克车（在侦察类里是轻型侦察车）；16 是近程防空（15 是远程防空）；
 * 70、73 是侦察直升机与武装直升机；130、131 是火箭炮与迫击炮；162 是轰炸机。
 */
const Role = {
  Ifv: 10, Tank: 11, AntiTank: 13, Supply: 14, ShortRangeAir: 16,
  ScoutHeli: 70, AttackHeli: 73, Uav: 100, Mlrs: 130, Mortar: 131, Bomber: 162,
} as const;

/**
 * 各类单位的最大合理速度（米每秒），用来区分快速移动和瞬移（下车、进楼、出生点调整）。
 * 取值远高于回放里实测的正常速度：车辆约 20、直升机约 80、固定翼约 200～400 米每秒。
 */
export function maxSpeedOf(type: number) {
  switch (type) {
    case UnitType.Foot: return 30;
    case UnitType.Rotary: return 200;
    case UnitType.FixedWing: return 1000;
    default: return 60;
  }
}

/** 旋翼与固定翼（含无人机、气象气球）在空中：按回放高度放置，不贴地、不进林、不留残骸。 */
export const isAirborneType = (type: number) => type === UnitType.Rotary || type === UnitType.FixedWing;

/**
 * 少数单位在游戏数据表中的 Role 与实际外形差异明显（如 2S40 Floks / Vena / Nona 系列为带长身管的自行迫榴炮而非方箱迫击炮，
 * AAVP MICLIC 为两栖破障车，Stryker MGS 为 105mm 炮塔机动炮），
 * 按单位表 ID 精确覆写模型外形；缺省 unitId 时保持原有按 Role 分派兼容。
 */
const UNIT_MODEL_OVERRIDES: Readonly<Record<number, UnitClass | UnitVariant>> = {
  // 自行迫榴炮（长身管炮塔/卡车底盘，视觉更接近自行火炮而非方箱迫击炮）
  207: "artillery", // 2S9 Nona-S
  210: "artillery", // 2S31 Vena
  218: "artillery", // 2S23 Nona-SVK
  382: "artillery", // 2S39 Magnolia
  635: "artillery", // 2S40 Floks
  // 扫雷破障两栖履带车（游戏表 Role 为 131，外形为两栖步战车而非迫击炮）
  391: "ifv", // AAVP MICLIC
  // 105mm 炮塔机动炮（游戏表 Role 为 13，外形为炮塔战车而非反坦克导弹车）
  24: "tank", // Stryker MGS
};

/**
 * 画哪个模型：先按单位 ID 纠偏少数外形特例，再按 Type 分出徒步、旋翼、固定翼，再在车辆里按 Role 细分。role 未知时传 -1。
 * 舰船和其余无法归类的单位用“其他”的标记。
 */
export function modelKindOf(kind: UnitClass, type: number, role: number, unitId?: number): UnitClass | UnitVariant {
  return (unitId === undefined ? undefined : UNIT_MODEL_OVERRIDES[unitId]) ?? roleKindOf(kind, type, role);
}

/** 面板和标签沿用游戏兵种与角色，外形特例只参与模型选择。 */
export function roleKindOf(kind: UnitClass, type: number, role: number): UnitClass | UnitVariant {
  switch (type) {
    case UnitType.Foot:
      return kind === "recon" ? "reconFoot" : "infantry";
    case UnitType.Rotary:
      if (kind !== "helicopter" || role === Role.Uav) return "rotorDrone";
      // 武装直升机与带武器的侦察直升机共用一个模型；通用与运输直升机仍是“直升机”
      return role === Role.AttackHeli || role === Role.ScoutHeli ? "attackHeli" : "helicopter";
    case UnitType.FixedWing:
      // 气象气球也是“其他”类的无人机角色，画成悬空的标记
      if (kind === "other") return "other";
      if (kind === "recon" || role === Role.Uav) return "drone";
      return role === Role.Bomber ? "bomber" : "jet";
  }
  switch (kind) {
    case "recon":
      return role === Role.Tank ? "reconTank" : role === Role.Ifv ? "reconIfv" : "recon";
    case "ifv":
      return role === Role.AntiTank ? "atgmCarrier" : "ifv";
    case "artillery":
      // 战术导弹车（Role 132）仍画成自行火炮
      return role === Role.Mlrs ? "mlrs" : role === Role.Mortar ? "mortar" : "artillery";
    case "airDefense":
      // 远程防空（Role 15）用原来的防空模型
      return role === Role.ShortRangeAir ? "shorad" : "airDefense";
    case "other":
      // 指挥车、训练靶车：形态按 Role 借用坦克、步战、运输车
      if (type !== UnitType.Vehicle) return "other";
      return role === Role.Tank ? "tank" : role === Role.Ifv ? "ifv" : role === Role.Supply ? "transport" : "other";
  }
  return kind;
}

// ---------------------------------------------------------------- fusion UnitDef → Briefing 规则

/** fusion UnitDef.cat → 游戏单位表 CategoryType（与 BA-Briefing tables.json 一致）。 */
export const FUSION_CATEGORY: Readonly<Record<UnitDef["cat"], number>> = {
  Recon: 0,
  Infantry: 1,
  Combat: 2,
  Support: 3,
  Helicopters: 5,
  Air: 6,
};

/** fusion UnitDef.type → Briefing UnitType。 */
export const FUSION_TYPE: Readonly<Record<UnitDef["type"], number>> = {
  Infantry: UnitType.Foot,
  Vehicle: UnitType.Vehicle,
  Helicopter: UnitType.Rotary,
  Plane: UnitType.FixedWing,
};

/**
 * fusion 单位的英文 role → 游戏单位表 Role 数字（Briefing 的 Role 表未列全，这里按 tables.json 补齐）。
 * 已用 474 条 fusion 单位逐条对照 BA-Briefing src/import/tables.json 核验：全部命中，无未覆盖角色。
 * 同一英文 role 在多个 cat 下出现时数字相同（Special Forces=36、Scout Helicopter=70）。
 */
export const FUSION_ROLE: Readonly<Record<string, number>> = {
  // 步兵（Infantry / Recon）
  "Line Infantry": 30,
  "Assault Infantry": 31,
  "Recon Infantry": 32,
  "Snipers": 33,
  "MANPADS": 34,
  "ATGM Infantry": 35,
  "Special Forces": 36,
  // 车辆
  "IFV": Role.Ifv,
  "Main Battle Tank": Role.Tank,
  "APC/Transport": 12,
  "Tank Destroyer": Role.AntiTank,
  "Supply Truck": Role.Supply,
  "Long-range SAM": 15,
  "SHORAD AA": Role.ShortRangeAir,
  "MLRS": Role.Mlrs,
  "Mortar Carrier": Role.Mortar,
  "Ballistic Missile": 132,
  "Self-Propelled Artillery": 133,
  // 直升机
  "Scout Helicopter": Role.ScoutHeli,
  "Utility Helicopter": 71,
  "Transport Helicopter": 72,
  "Attack Helicopter": Role.AttackHeli,
  // 固定翼
  "UAV/Drone": Role.Uav,
  "CAS Aircraft": 160,
  "Strike Aircraft": 161,
  "Strategic Bomber": Role.Bomber,
  "Transport Aircraft": 163,
  "Fighter": 164,
};

/** fusion 单位 → Briefing 的 (category, type, role) 数字（role 未收录时为 -1，按 cat/type 大类退化）。 */
export function fusionUnitClass(u: Pick<UnitDef, "cat" | "type" | "role">): { category: number; type: number; role: number; kind: UnitClass } {
  const category = FUSION_CATEGORY[u.cat] ?? -1;
  const type = FUSION_TYPE[u.type] ?? 0;
  const role = FUSION_ROLE[u.role] ?? -1;
  return { category, type, role, kind: unitClass(category, role) };
}

/**
 * fusion UnitDef → 兵种模型（Briefing ModelKind 里的单位部分）。
 * 与回放/图鉴使用同一套规则：先看 unitId 特例（UNIT_MODEL_OVERRIDES），再按 Type/Role 细分。
 */
export function fusionModelKind(u: Pick<UnitDef, "id" | "cat" | "type" | "role">): UnitClass | UnitVariant {
  const { type, role, kind } = fusionUnitClass(u);
  return modelKindOf(kind, type, role, u.id);
}
