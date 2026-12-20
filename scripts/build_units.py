#!/usr/bin/env python3
"""从当前客户端导出的 data/game 编译沙盘单位库 public/units.json。

  ../.venv/bin/python ../tools/extract_game_data.py

  ../.venv/bin/python scripts/build_units.py

距离都是数据原值（引擎单位，和地图坐标同一套）；游戏界面显示的距离约为它的 2 倍，换算在网页里做。
每个单位：
  id, name, nation（ru/us）, cat（类别）, role, type, cost（默认改装后总费用）, stealth, h / len / wid
  vision: [对地, 低空, 高空], speed: [公路, 越野], arm: [HP, 正面动能, 正面破甲], ab?: 能力标签
  flight?: 全部改装的间射弹药和固定翼空射巡航弹，不随当前默认改装去重
  weapons: 默认配置下的武器列表（修复此前把所有改装武器混在一起的问题）
  baseW?: 固定底座武器（不受任何改装槽位替换的机炮/副武器，供前端动态拼装改装武器）
  mods?: [{id, slot, def, opts: [{id, n, c, sfx?, rn?, lbl?, vis?, spd?, stl?, arm?, ab?, w?, rep?}]}]
  specs: [专精 id]
顶层：gameVersion、specs、units、artillerySmoke（回放的间射烟幕弹参数）
"""
import hashlib
import json
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent.parent
GAME = HERE.parent / "data/game"
OUT = HERE / "public/units.json"
# 沙盘使用的兵种和角色名称。键为客户端枚举值。
CATEGORY = {0: "Recon", 1: "Infantry", 2: "Combat", 3: "Support", 5: "Helicopters", 6: "Air"}
UNIT_TYPE = {2: "Infantry", 4: "Vehicle", 8: "Helicopter", 16: "Plane"}
ROLE = {
    0: "Misc/Crew",
    10: "IFV",
    11: "Main Battle Tank",
    12: "APC/Transport",
    13: "Tank Destroyer",
    14: "Supply Truck",
    15: "Long-range SAM",
    16: "SHORAD AA",
    30: "Line Infantry",
    31: "Assault Infantry",
    32: "Recon Infantry",
    33: "Snipers",
    34: "MANPADS",
    35: "ATGM Infantry",
    36: "Special Forces",
    70: "Scout Helicopter",
    71: "Utility Helicopter",
    72: "Transport Helicopter",
    73: "Attack Helicopter",
    100: "UAV/Drone",
    130: "MLRS",
    131: "Mortar Carrier",
    132: "Ballistic Missile",
    133: "Self-Propelled Artillery",
    160: "CAS Aircraft",
    161: "Strike Aircraft",
    162: "Strategic Bomber",
    163: "Transport Aircraft",
    164: "Fighter",
}

# 规范化的专精全称修正与简称表
SPEC_FULL_OVERRIDE = {
    12: "国民近卫军",  # 修复游戏原本地化中未汉化完的《Russian Guard》
}
SPEC_SHORT_ZH = {
    # 俄联邦
    8: "近坦",
    15: "机步",
    9: "摩步",
    12: "国近",
    7: "VDV",
    10: "海步",
    # 美国
    4: "装甲",
    6: "斯崔克",
    13: "特种",
    5: "空降",
    3: "马润",
    16: "波罗的海",
}

SLOT_ZH = {
    "Custom_Slot_Weapon_package": "武器配置",
    "Custom_Slot_Armor": "装甲套件",
    "Custom_Slot_Squad_loadout": "班组配置",
    "Custom_Slot_Ammunition": "弹药配置",
    "Custom_Slot_Outer_pylons": "外侧挂架",
    "Custom_Slot_Inner_pylons": "内侧挂架",
    "Custom_Slot_Middle_pylons": "中间挂架",
    "Custom_Slot_Central_pylons": "中央挂架",
    "Custom_Slot_Wing_pylons": "机翼挂架",
    "Custom_Slot_Wingtips": "翼尖挂架",
    "Custom_Slot_Fuselage": "机身挂架",
    "Custom_Slot_Centerline": "机腹中线",
    "Custom_Slot_Rear_Pylons": "后部挂架",
    "Custom_Slot_Portside_pylon": "左侧挂架",
    "Custom_Slot_Starboard_pylon": "右侧挂架",
    "Custom_Slot_Bomb_bay": "弹舱",
    "Custom_Slot_Forward_bay": "前弹舱",
    "Custom_Slot_Rear_bay": "后弹舱",
    "Custom_Slot_Portside_bay": "左侧弹舱",
    "Custom_Slot_Starboard_bay": "右侧弹舱",
    "Custom_Slot_Protection_system": "防护系统",
    "Custom_Slot_Engine": "动力系统",
    "Custom_Slot_Selfdefence_weapon": "自卫武器",
    "Custom_Slot_Sensors": "观瞄传感",
    "Custom_Slot_Modernization": "现代化改装",
    "Custom_Slot_Unit_variant": "型号改型",
    "Custom_Slot_Designation_pod": "激光照射吊舱",
    "Custom_Slot_Smoke_launchers": "烟幕发射器",
    "Custom_Slot_ECM": "电子战",
    "Custom_Slot_Fuel": "副油箱",
    "Custom_Slot_Door_guns": "舱门机枪",
    "Custom_Slot_Front_weapon": "前部武器",
    "Custom_Slot_Front_weapons": "前部武器",
    "Custom_Slot_Central_weapon": "中部武器",
    "Custom_Slot_Rear_weapon": "后部武器",
    "Custom_Slot_Rear_weapons": "后部武器",
    "dlc_3_Custom_Slot_Side_slots": "侧部挂架",
    "dlc_3_Custom_Slot_Top_slots": "顶部挂架",
    "ui_arsenal_column_nation": "配属部队",
    "Custom_Slot_ArleighBurke_mobility": "推进系统",
}

OPT_ZH = {
    "Custom_Option_Default": "默认",
    "Custom_Option_Empty": "空挂架",
    "Custom_Option_None": "无",
}


def clean_opt_name(opt: dict, chi_lo: dict[str, str]) -> str:
    ui = (opt.get("UIName") or "").strip()
    if ui in OPT_ZH:
        return OPT_ZH[ui]
    if ui:
        loc = chi_lo.get(ui.lower())
        if loc and loc.strip():
            return loc.strip()
        if not re.match(r"^(?:dlc_\d+_)?Custom_Option_", ui):
            return ui
        s = re.sub(r"^(?:dlc_\d+_)?Custom_Option_", "", ui)
        s = s.replace("_", " ").strip()
        return s or opt.get("Name") or f"#{opt['Id']}"
    return opt.get("Name") or f"#{opt['Id']}"


def format_abilities(ab_ids: list[int], abilities: dict[int, dict]) -> list[str]:
    tags: list[str] = []
    seen = set()
    for aid in ab_ids:
        a = abilities.get(aid)
        if not a:
            continue
        if a.get("IsAPS") and a.get("APSQuantity"):
            t = f"APS×{int(a['APSQuantity'])}"
            if t not in seen:
                seen.add(t)
                tags.append(t)
        if a.get("IsLaserDesignator"):
            t = "激光照射"
            if t not in seen:
                seen.add(t)
                tags.append(t)
        ecm = a.get("ECMAccuracyMultiplier")
        if ecm and 0 < ecm < 0.99:
            pct = round((1.0 - ecm) * 100)
            t = f"ECM {pct}%"
            if t not in seen:
                seen.add(t)
                tags.append(t)
        if a.get("IsSmoke") and a.get("SmokeAmmunitionQuantity"):
            t = f"烟幕×{int(a['SmokeAmmunitionQuantity'])}"
            if t not in seen:
                seen.add(t)
                tags.append(t)
        if a.get("RadarLowAltOpticsModifier", 1.0) > 1.01 or a.get("RadarHighAltOpticsModifier", 1.0) > 1.01:
            t = "雷达"
            if t not in seen:
                seen.add(t)
                tags.append(t)
    return tags


def dedup_weapons(ws: list[dict]) -> list[dict]:
    out = []
    seen = {}
    for w in ws:
        key = (w["n"], tuple(w["r"]), w["g"])
        if key in seen:
            # 同名同射程时保留穿深更高的一条（例如 AP 优于同射程 HE）
            prev_idx = seen[key]
            if w["pen"] > out[prev_idx]["pen"]:
                out[prev_idx] = w
            continue
        seen[key] = len(out)
        out.append(w)
    return out


def main():
    manifest = json.loads((GAME / "manifest.json").read_text())
    raw = (GAME / "database.json").read_bytes()
    if not manifest.get("game_version") or manifest.get("database_sha256") != hashlib.sha256(raw).hexdigest():
        raise ValueError("单位库与版本清单不一致，请先运行 tools/extract_game_data.py")
    db = json.loads(raw)
    if {t: len(rows) for t, rows in db.items()} != manifest["row_counts"]:
        raise ValueError("客户端数据库不完整")
    chi = json.loads((GAME / "localization/chi.json").read_text())
    chi_lo = {k.lower(): v for k, v in chi.items() if isinstance(v, str)}
    nation_of = {1: "ru", 2: "us"}
    specs = []
    for s in db["Specializations"]:
        if s["CountryId"] not in nation_of or not s.get("ShowInHangar", True):
            continue
        sid = s["Id"]
        full_zh = SPEC_FULL_OVERRIDE.get(sid, chi_lo.get(s["UIName"].lower(), s["Name"]))
        specs.append({
            "id": sid,
            "nation": nation_of[s["CountryId"]],
            "name": s["Name"],
            "nameZh": full_zh,
            "shortZh": SPEC_SHORT_ZH.get(sid, full_zh[:2]),
        })
    spec_ids = {s["id"] for s in specs}
    unit_specs: dict[int, list[int]] = {}
    sa_spec: dict[int, int] = {}
    for a in db["SpecializationAvailabilities"]:
        if a["SpecializationId"] in spec_ids:
            sa_spec[a["Id"]] = a["SpecializationId"]
            unit_specs.setdefault(a["UnitId"], []).append(a["SpecializationId"])
    for t in db["TransportAvailabilities"]:
        sp = sa_spec.get(t["SpecializationAvailabilityId"])
        if sp:
            unit_specs.setdefault(t["UnitId"], []).append(sp)

    # 建库索引
    db_units = {r["Id"]: r for r in db["Units"]}
    turrets = {r["Id"]: r for r in db["Turrets"]}
    weapons = {r["Id"]: r for r in db["Weapons"]}
    ammos = {r["Id"]: r for r in db["Ammunitions"]}
    sensors = {r["Id"]: r for r in db["Sensors"]}
    armors = {r["Id"]: r for r in db["Armors"]}
    mobs = {r["Id"]: r for r in db["Mobility"]}
    abilities = {r["Id"]: r for r in db.get("Abilities", [])}

    tu_by_u: dict[int, list[dict]] = {}
    for r in db["TurretUnits"]:
        tu_by_u.setdefault(r["UnitId"], []).append(r)
    tw_by_t: dict[int, list[dict]] = {}
    for r in db["TurretWeapons"]:
        tw_by_t.setdefault(r["TurretId"], []).append(r)
    wa_by_uw: dict[tuple[int, int], list[dict]] = {}
    flight_ids: dict[int, set[int]] = {}
    for r in db["WeaponAmmunitions"]:
        flight_ids.setdefault(r["UnitId"], set()).add(r["AmmunitionId"])
        wa_by_uw.setdefault((r["UnitId"], r["WeaponId"]), []).append(r)
    su_by_u: dict[int, list[dict]] = {}
    for r in db["SensorUnits"]:
        su_by_u.setdefault(r["UnitId"], []).append(r)
    ua_by_u: dict[int, list[dict]] = {}
    for r in db["UnitArmors"]:
        ua_by_u.setdefault(r["UnitId"], []).append(r)
    up_by_u: dict[int, list[dict]] = {}
    for r in db.get("UnitPropulsions", []):
        up_by_u.setdefault(r["UnitId"], []).append(r)
    uab_by_u: dict[int, list[int]] = {}
    for r in db.get("UnitAbilities", []):
        uab_by_u.setdefault(r["UnitId"], []).append(r["AbilityId"])
    sm_by_u: dict[int, list[dict]] = {}
    for r in db["SquadMembers"]:
        sm_by_u.setdefault(r["UnitId"], []).append(r)
    mods_by_u: dict[int, list[dict]] = {}
    for r in db["Modifications"]:
        mods_by_u.setdefault(r["UnitId"], []).append(r)
    opts_by_m: dict[int, list[dict]] = {}
    for r in db["Options"]:
        opts_by_m.setdefault(r["ModificationId"], []).append(r)
    child_turrets: dict[int, list[int]] = {}
    for t in db["Turrets"]:
        if t.get("ParentTurretId"):
            child_turrets.setdefault(t["ParentTurretId"], []).append(t["Id"])

    def weapon_entries(uid: int, wid: int) -> list[dict]:
        w = weapons.get(wid)
        if not w:
            return []
        wname = (w.get("HUDName") or w.get("Name") or "").strip()
        # 同一武器装在不同载具上可以使用不同的弹药，只采用该单位明确的挂载。
        was = wa_by_uw.get((uid, wid), [])
        res = []
        for wa in sorted(was, key=lambda x: x.get("Order", 0)):
            a = ammos.get(wa["AmmunitionId"])
            if not a:
                continue
            r = [max(0, int(round(a.get("GroundRange") or 0))), max(0, int(round(a.get("LowAltRange") or 0))), max(0, int(round(a.get("HighAltRange") or 0)))]
            if not any(r):
                continue
            aname = (a.get("HUDName") or a.get("Name") or "").strip()
            guided = bool((a.get("Seeker") or 0) > 0 or a.get("LaserGuided"))
            top_at = bool(a.get("TopArmorAttack") or a.get("IsTopArmorArmorAttack"))
            res.append({
                "n": wname,
                "a": aname,
                "r": r,
                "min": max(0, int(round(a.get("MinimalRange") or 0))),
                "pen": max(0, int(round(a.get("PenetrationAtMinRange") or 0))),
                "g": guided,
                "at": top_at,
            })
        return res

    def turret_weapons(uid: int, tid: int, allowed_tids: set[int] | None, visited: set[int] | None = None) -> list[dict]:
        if not tid:
            return []
        if visited is None:
            visited = set()
        if tid in visited:
            return []
        visited.add(tid)
        out_w: list[dict] = []
        for tw in sorted(tw_by_t.get(tid, []), key=lambda x: x.get("Order", 0)):
            out_w.extend(weapon_entries(uid, tw["WeaponId"]))
        for cid in child_turrets.get(tid, []):
            if allowed_tids is None or cid in allowed_tids:
                out_w.extend(turret_weapons(uid, cid, allowed_tids, visited))
        return out_w

    def squad_weapons(uid: int) -> list[dict]:
        wids: list[int] = []
        seen_w = set()
        for sm in sm_by_u.get(uid, []):
            for k in ("PrimaryWeaponId", "SpecialWeaponId"):
                wid = sm.get(k)
                if wid and wid not in seen_w:
                    seen_w.add(wid)
                    wids.append(wid)
        out_w: list[dict] = []
        for wid in wids:
            out_w.extend(weapon_entries(uid, wid))
        return out_w

    def unit_sensor_vec(uid: int) -> list[int]:
        sl = [sensors[s["SensorId"]] for s in su_by_u.get(uid, []) if s["SensorId"] in sensors]
        if not sl:
            return [0, 0, 0]
        # 优先取 IsDefault=True 的传感器，若有多个取各向最大
        defs = [s for s in sl if s.get("IsDefault")] or [sl[0]]
        return [
            int(round(max(s.get("OpticsGround") or 0 for s in defs))),
            int(round(max(s.get("OpticsLowAltitude") or 0 for s in defs))),
            int(round(max(s.get("OpticsHighAltitude") or 0 for s in defs))),
        ]

    def unit_armor_vec(uid: int) -> list[int] | None:
        al = [armors[a["ArmorId"]] for a in ua_by_u.get(uid, []) if a["ArmorId"] in armors]
        chosen = next((a for a in al if a.get("IsDefault")), al[0] if al else None)
        if chosen:
            return [int(chosen.get("MaxHealthPoints") or 0), int(chosen.get("KinArmorFront") or 0), int(chosen.get("HeatArmorFront") or 0)]
        return None

    def default_mobility(uid: int) -> dict | None:
        ml = [mobs[p["MobilityId"]] for p in up_by_u.get(uid, []) if p.get("MobilityId") in mobs]
        return next((m for m in ml if m.get("IsDefault")), ml[0] if ml else None)

    def unit_speed_vec(uid: int) -> list[int]:
        chosen = default_mobility(uid)
        if chosen:
            return [int(round(chosen.get("MaxSpeedRoad") or 0)), int(round(chosen.get("MaxCrossCountrySpeed") or 0))]
        return [0, 0]

    def unit_default_weapons_raw(uid: int) -> list[dict]:
        """不看改装时某个单位（或 ReplaceUnitId 目标单位）的全部基础武器。"""
        ws = squad_weapons(uid)
        tus = sorted(tu_by_u.get(uid, []), key=lambda x: x.get("Order", 0))
        if tus:
            allowed = {tu["TurretId"] for tu in tus}
            # 若有 IsDefault=True 的炮塔则优先取默认炮塔，否则全取
            def_tus = [tu for tu in tus if turrets.get(tu["TurretId"], {}).get("IsDefault")]
            pick = def_tus if def_tus else tus
            for tu in pick:
                ws.extend(turret_weapons(uid, tu["TurretId"], allowed))
        return dedup_weapons(ws)

    out = []
    mod_unit_count = 0
    mod_slot_count = 0
    mod_opt_count = 0

    # 可用专精和运输配置决定常规编制。保留军械库及改装子单位的 ID，供旧方案、回放反查。
    # 剧情、训练靶和编辑器对象不作为可部署的单位。
    for uid, du in db_units.items():
        if not (du["DisplayInArmory"] or du["IsUnitModification"] or uid in unit_specs):
            continue
        if du["CountryId"] not in nation_of or du["CategoryType"] == 4:
            if uid in unit_specs:
                raise ValueError(f"尚未支持的编制单位 {uid}: {du['HUDName']}")
            continue
        base_vision = unit_sensor_vec(uid)
        base_speed = unit_speed_vec(uid)
        base_arm = unit_armor_vec(uid)
        base_stealth = du["Stealth"]
        base_cost = int(du["Cost"])
        base_hud = (du["HUDName"] or du["Name"]).strip()
        base_label = du["ThumbnailFileName"]
        common = {
            "id": uid, "nation": nation_of[du["CountryId"]],
            "cat": CATEGORY[du["CategoryType"]], "role": ROLE[du["Role"]], "type": UNIT_TYPE[du["Type"]],
            "h": du["Height"], "len": du["Length"], "wid": du["Width"],
            "specs": sorted(set(unit_specs.get(uid, []))),
        }
        if du["IsUnitModification"] or not common["specs"]:
            common["hidden"] = True

        raw_mods = sorted(mods_by_u.get(uid, []), key=lambda x: (x.get("Order", 0), x["Id"]))
        # 过滤无效单选项或测试槽位
        raw_mods = [m for m in raw_mods if len(opts_by_m.get(m["Id"], [])) >= 2 and m.get("UIName") != "Broken dreams"]

        tus = sorted(tu_by_u.get(uid, []), key=lambda x: x.get("Order", 0))
        allowed_tids = {tu["TurretId"] for tu in tus}

        if not raw_mods:
            ws = unit_default_weapons_raw(uid)
            ab_tags = format_abilities(uab_by_u.get(uid, []), abilities)
            rec = {
                **common, "name": base_hud, "label": base_label, "cost": base_cost,
                "stealth": base_stealth, "vision": base_vision, "speed": base_speed, "weapons": ws,
            }
            if base_arm:
                rec["arm"] = base_arm
            if ab_tags:
                rec["ab"] = ab_tags
            out.append(rec)
            continue

        # 收集所有被改装选项触及到的炮塔 ID（含其子炮塔）和能力 ID
        touched_tids: set[int] = set()
        touched_aids: set[int] = set()
        for m in raw_mods:
            for o in opts_by_m.get(m["Id"], []):
                for k in range(21):
                    tid = o.get(f"Turret{k}Id")
                    if tid:
                        touched_tids.add(tid)
                        for cid in child_turrets.get(tid, []):
                            touched_tids.add(cid)
                for ak in ("Ability1Id", "Ability2Id", "Ability3Id"):
                    if o.get(ak):
                        touched_aids.add(o[ak])

        # 仅保留 IsDefault=True 且不受改装槽位控制的固定基础能力（例如飞机的原生 ECM）
        fixed_ab_ids = [
            aid for aid in uab_by_u.get(uid, [])
            if aid not in touched_aids and abilities.get(aid, {}).get("IsDefault")
        ]
        fixed_ab = format_abilities(fixed_ab_ids, abilities)

        has_any_rep = any(o.get("ReplaceUnitId") for m in raw_mods for o in opts_by_m.get(m["Id"], []))
        fixed_ws: list[dict] = []
        if not has_any_rep:
            fixed_ws.extend(squad_weapons(uid))
            for tu in tus:
                tid = tu["TurretId"]
                t = turrets.get(tid, {})
                if tid in touched_tids or t.get("ParentTurretId") in touched_tids:
                    continue
                if t.get("IsDefault"):
                    fixed_ws.extend(turret_weapons(uid, tid, allowed_tids))
            # 若某些单位只有护甲/机动/观瞄改装（所有改装槽位都没触及炮塔），其武器来自全部默认炮塔
            if not touched_tids and not fixed_ws and tus:
                for tu in tus:
                    fixed_ws.extend(turret_weapons(uid, tu["TurretId"], allowed_tids))
            fixed_ws = dedup_weapons(fixed_ws)

        mods_out = []
        def_opts_chosen: list[dict] = []

        for m in raw_mods:
            ol = sorted(opts_by_m.get(m["Id"], []), key=lambda x: (x.get("Order", 0), x["Id"]))
            def_o = next((o for o in ol if o.get("IsDefault")), ol[0])
            slot_has_weapons = any(
                o.get("ReplaceUnitId") or any(o.get(f"Turret{k}Id") for k in range(21))
                for o in ol
            )
            slot_zh = SLOT_ZH.get(m.get("UIName") or "", (m.get("UIName") or m.get("Name") or "改装").replace("Custom_Slot_", "").replace("_", " "))

            opts_out = []
            for o in ol:
                o_entry: dict = {
                    "id": o["Id"],
                    "n": clean_opt_name(o, chi_lo),
                    "c": int(o.get("Cost") or 0),
                }
                if o.get("ConcatenateWithUnitName"):
                    o_entry["sfx"] = o["ConcatenateWithUnitName"]
                rn_val = (o.get("ReplaceUnitName") or "").strip()
                if rn_val:
                    o_entry["rn"] = rn_val
                if o.get("ThumbnailOverride"):
                    o_entry["lbl"] = o["ThumbnailOverride"]

                rep_uid = o.get("ReplaceUnitId") or 0
                if rep_uid and rep_uid in db_units:
                    ru = db_units[rep_uid]
                    o_entry["rep"] = True
                    o_entry["w"] = unit_default_weapons_raw(rep_uid)
                    if not o_entry.get("rn"):
                        ru_hud = (ru.get("HUDName") or "").strip()
                        if ru_hud and ru_hud != base_hud:
                            o_entry["rn"] = ru_hud
                    if not o_entry.get("lbl") and ru.get("ThumbnailFileName") and ru.get("ThumbnailFileName") != base_label:
                        o_entry["lbl"] = ru["ThumbnailFileName"]
                    rv = unit_sensor_vec(rep_uid)
                    if any(rv):
                        o_entry["vis"] = rv
                    ra = unit_armor_vec(rep_uid)
                    if ra:
                        o_entry["arm"] = ra
                    rs = unit_speed_vec(rep_uid)
                    if any(rs):
                        o_entry["spd"] = rs
                    if ru.get("Stealth") and ru.get("Stealth") != base_stealth:
                        o_entry["stl"] = ru["Stealth"]
                    rab = format_abilities(uab_by_u.get(rep_uid, []), abilities)
                    if rab:
                        o_entry["ab"] = rab
                else:
                    if slot_has_weapons:
                        ow: list[dict] = []
                        for k in range(21):
                            tid = o.get(f"Turret{k}Id")
                            if tid:
                                ow.extend(turret_weapons(uid, tid, allowed_tids))
                        o_entry["w"] = dedup_weapons(ow)
                    # 观瞄传感
                    s_ids = [sid for sid in (o.get("MainSensorId"), o.get("ExtraSensorId")) if sid and sid in sensors]
                    if s_ids:
                        s_objs = [sensors[sid] for sid in s_ids]
                        o_entry["vis"] = [
                            int(round(max(s.get("OpticsGround") or 0 for s in s_objs))),
                            int(round(max(s.get("OpticsLowAltitude") or 0 for s in s_objs))),
                            int(round(max(s.get("OpticsHighAltitude") or 0 for s in s_objs))),
                        ]
                    # 装甲
                    if o.get("ArmorId") and o["ArmorId"] in armors:
                        ar = armors[o["ArmorId"]]
                        o_entry["arm"] = [int(ar.get("MaxHealthPoints") or 0), int(ar.get("KinArmorFront") or 0), int(ar.get("HeatArmorFront") or 0)]
                    # 机动
                    if o.get("MobilityId") and o["MobilityId"] in mobs:
                        mb = mobs[o["MobilityId"]]
                        o_entry["spd"] = [int(round(mb.get("MaxSpeedRoad") or 0)), int(round(mb.get("MaxCrossCountrySpeed") or 0))]
                    # 隐蔽
                    if o.get("StealthOverride") and o["StealthOverride"] > 0:
                        o_entry["stl"] = round(float(o["StealthOverride"]), 2)
                    # 特殊能力
                    o_ab_ids = [o.get(k) for k in ("Ability1Id", "Ability2Id", "Ability3Id") if o.get(k)]
                    o_ab = format_abilities(o_ab_ids, abilities)
                    if o_ab:
                        o_entry["ab"] = o_ab

                opts_out.append(o_entry)
                if o["Id"] == def_o["Id"]:
                    def_opts_chosen.append(o_entry)
                mod_opt_count += 1

            # 保证同一槽位里若默认选项覆盖了 vis/spd/arm/stl，未显式覆盖的兄弟选项回落到单位基础值
            for field, bval in (("vis", base_vision), ("spd", base_speed), ("arm", base_arm), ("stl", base_stealth)):
                if bval is None:
                    continue
                if any(field in x for x in opts_out) and not all(field in x for x in opts_out):
                    for x in opts_out:
                        if field not in x:
                            x[field] = list(bval) if isinstance(bval, list) else bval

            mods_out.append({
                "id": m["Id"],
                "slot": slot_zh,
                "def": def_o["Id"],
                "opts": opts_out,
            })
            mod_slot_count += 1

        # 按默认选项合成默认属性（含真实游戏内默认改型名与默认标牌），使单位库与回放开箱即与游戏 HUD 完全一致
        def_cost = base_cost + sum(o["c"] for o in def_opts_chosen)
        def_name = base_hud
        def_label = base_label
        def_sfxs: list[str] = []
        def_vis = list(base_vision)
        def_spd = list(base_speed)
        def_arm = list(base_arm) if base_arm else None
        def_stl = base_stealth
        def_ab = list(fixed_ab)
        rep_opt = next((o for o in def_opts_chosen if o.get("rep")), None)
        if rep_opt is not None:
            def_ws = list(rep_opt.get("w") or [])
            def_ab = list(rep_opt.get("ab") or [])
        else:
            acc = list(fixed_ws)
            for o in def_opts_chosen:
                if "w" in o:
                    acc.extend(o["w"])
            def_ws = dedup_weapons(acc)
        for o in def_opts_chosen:
            if o.get("rn"):
                def_name = o["rn"]
            if o.get("sfx"):
                def_sfxs.append(o["sfx"])
            if o.get("lbl"):
                def_label = o["lbl"]
            if "vis" in o:
                def_vis = list(o["vis"])
            if "spd" in o:
                def_spd = list(o["spd"])
            if "arm" in o:
                def_arm = list(o["arm"])
            if "stl" in o:
                def_stl = o["stl"]
            if not o.get("rep") and "ab" in o:
                for t in o["ab"]:
                    if t not in def_ab:
                        def_ab.append(t)
        for sfx in def_sfxs:
            if not def_name.endswith(sfx):
                def_name += sfx

        rec = {
            **common, "name": def_name, "label": def_label, "cost": def_cost,
            "stealth": def_stl, "vision": def_vis, "speed": def_spd, "weapons": def_ws,
            "mods": mods_out,
        }
        if def_name != base_hud:
            rec["baseName"] = base_hud
        if base_label and def_label != base_label:
            rec["baseLabel"] = base_label
        if fixed_ws:
            rec["baseW"] = fixed_ws
        if fixed_ab:
            rec["baseAb"] = fixed_ab
        if def_arm:
            rec["arm"] = def_arm
        if def_ab:
            rec["ab"] = def_ab
        out.append(rec)
        mod_unit_count += 1

    # 武器卡按射程合并，测距尺需保留同射程的不同弹种。仅使用明确的单位挂载关系。
    presets = {p["Id"]: p for p in db["PlaneFlyPresets"]}
    for unit in out:
        flight = []
        mobility = (default_mobility(unit["id"]) or {}) if unit["type"] == "Plane" else {}
        preset = presets.get(mobility.get("FlyPresetId"))
        for aid in sorted(flight_ids.get(unit["id"], set())):
            a = ammos.get(aid)
            if not a or aid in (466, 467, 558):  # 工程扫雷弹
                continue
            kind = a["TrajectoryType"]
            if kind not in (20, 30, 40, 200, 300):
                continue
            item = dict(id=aid, name=(a["HUDName"] or a["Name"]).strip(), kind=kind,
                        min=a["MinimalRange"], max=a["GroundRange"], velocity=a["MuzzleVelocity"])
            if kind == 200:
                # 这里只接固定翼的贴地巡航。Kh-32、匕首等有独立爬升高度。
                if not preset or a["LoftHeight"] or a["LoftAngle"] or a["PreEgnitionRotationSpeed"]:
                    continue
                item.update(top=a["MaxSpeed"], accel=a["Acceleration"], burn=a["BurnTime"],
                            ignition=a["MainEngineIgnitionDelay"], guidance=a["AimStartDelay"],
                            turn=a["RotationSpeed"], margin=a["LaunchMarginAngle"])
                unit["airLaunch"] = dict(speed=preset["MaxSpeed"],
                                         boost=preset["AfterburnSpeed"] if mobility["IsAfterburner"] else 0,
                                         highRatio=preset["OverrideAltitideRatio"] if preset["OverrideAltitude"] else 0)
            elif kind in (40, 300):
                # 此模型只覆盖立即点火且在燃尽前达到限速的型号。
                if a["MainEngineIgnitionDelay"] or a["Acceleration"] <= 0 or not (
                    0 <= a["MaxSpeed"] - item["velocity"] <= a["Acceleration"] * a["BurnTime"]
                ):
                    continue
                item.update(top=a["MaxSpeed"], accel=a["Acceleration"])
            flight.append(item)
        if flight:
            unit["flight"] = flight

    out.sort(key=lambda x: (x["nation"] or "", x["cat"] or "", x["cost"] or 0, x["name"]))
    visible_ids = {u["id"] for u in out if not u.get("hidden")}
    if not visible_ids or visible_ids != set(unit_specs):
        raise ValueError(f"可用编制与单位清单不一致：{visible_ids ^ set(unit_specs)}")
    # 回放中的射击事件记录弹药 ID。烟幕弹不能共用一个持续时间。
    smoke = {
        aid: {"r": a["SmokeRadius"], "durMs": round(a["SmokeDuration"] * 1000),
              "speed": a["MaxSpeed"] or a["MuzzleVelocity"]}
        for aid, a in ammos.items()
        if a["GenerateSmoke"] and a["TrajectoryType"] in (20, 30, 40)
    }
    version = manifest["game_version"]
    data = {"gameVersion": version, "specs": specs, "units": out, "artillerySmoke": smoke}
    OUT.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
    print(f"客户端 {version} · {len(visible_ids)} 个可选单位 / {len(out)} 条记录 / {len(specs)} 个专精")
    print(f"{mod_unit_count} 个可改装单位 / {mod_slot_count} 槽位 / {mod_opt_count} 选项 → {OUT.relative_to(HERE)}")


if __name__ == "__main__":
    main()
