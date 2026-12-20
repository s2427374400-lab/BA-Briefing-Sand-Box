// 兵种：由单位表的 CategoryType 与 Role 组合得出（移植自 BA-Briefing 的 src/replay/unit-class.ts，
// 与 BAX 里 Rust 一侧 bax-core 的 UnitClass::of 规则一致）。
export type UnitClass = "recon" | "infantry" | "tank" | "ifv" | "transport" | "supply" | "airDefense" | "artillery" | "helicopter" | "jet" | "other";

/** 兵种：与 BAX 的 bax-core UnitClass::of 相同的 (CategoryType, Role) 规则。 */
export function unitClass(category: number | null, role: number | null): UnitClass {
  switch (category) {
    case 0: return "recon";
    case 1: return "infantry";
    case 2: return role === 11 ? "tank" : role === 10 || role === 13 ? "ifv" : "transport";
    case 3: return role === 14 ? "supply" : role === 15 || role === 16 ? "airDefense" : "artillery";
    case 5: return "helicopter";
    case 6: return "jet";
    default: return "other";
  }
}
