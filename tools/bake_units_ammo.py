# 把当前游戏库（tmp-data/game_db）的弹药信息烘进 fusion/public/units.json（v2：按选项炮塔槽位计挂载数）：
# 1) 每条武器行补 ammoId（AmmunitionId）与 max（该选项满弹：Quantity × 挂载数，步兵=Σ 班成员携带数×Quantity）
# 2) 补同一 WeaponId 下缺失的弹药行（例：Stryker MGS 的 M68A2 105mm M393A1 HESH）
# 挂载数 = 选项 Turret0..20Id 槽位里引用到的炮塔（含重复槽位、递归子炮塔）的 TurretWeapons 命中数。
import json, os, collections, shutil

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS_DIR)
GAME_DB = os.path.join(TOOLS_DIR, "game_db")
UNITS = os.path.join(ROOT, "public", "units.json")

def L(n):
    return json.load(open(os.path.join(GAME_DB, n + ".json"), encoding="utf-8"))

db_units = {u["Id"]: u for u in L("Units")}
weapons = {w["Id"]: w for w in L("WeaponsJson")}
ammos = {a["Id"]: a for a in L("AmmunitionsJson")}
wa = L("WeaponAmmunitionsJson")
sm = L("SquadMembersJson")
tw = L("TurretWeaponsJson")
turrets = {t["Id"]: t for t in L("TurretsJson")}
opts = {o["Id"]: o for o in L("OptionsJson")}

children = collections.defaultdict(list)
for t in turrets.values():
    p = t.get("ParentTurretId") or 0
    if p:
        children[p].append(t["Id"])
tw_by_t = collections.defaultdict(list)
for r in tw:
    tw_by_t[r["TurretId"]].append(r["WeaponId"])
sm_by = collections.defaultdict(list)
for m in sm:
    sm_by[m["UnitId"]].append(m)
wa_by_u = collections.defaultdict(list)
wa_by_uw = collections.defaultdict(list)
for r in wa:
    wa_by_u[r["UnitId"]].append(r)
    wa_by_uw[(r["UnitId"], r["WeaponId"])].append(r)

def wname(wid):
    return (weapons.get(wid, {}).get("HUDName") or "").strip()
def aname(aid):
    return (ammos.get(aid, {}).get("HUDName") or "").strip()

def option_slots(opt_id):
    o = opts.get(int(opt_id or 0))
    if not o:
        return []
    return [o.get(f"Turret{k}Id") or 0 for k in range(0, 21) if o.get(f"Turret{k}Id")]

def slot_mounts(slot_ids):
    """炮塔槽位（可重复）→ WeaponId 挂载数（递归子炮塔）。"""
    cnt = collections.Counter()
    def walk(tid):
        if tid not in turrets:
            return
        for wid in tw_by_t.get(tid, []):
            cnt[wid] += 1
        for c in children.get(tid, []):
            walk(c)
    for tid in slot_ids:
        if tid:
            walk(tid)
    return cnt

def default_slots(unit):
    ids = []
    for m in unit.get("mods") or []:
        ids.extend(option_slots(m.get("def")))
    return ids

def find_weapon_id(uid, mounts, n, a):
    """在挂载表里找 (HUDName=n, 弹药名=a) 的 WeaponId；找不到再看该单位 WA 全表。"""
    for wid in mounts:
        if wname(wid) != n:
            continue
        for r in wa_by_uw.get((uid, wid), []):
            if aname(r["AmmunitionId"]) == a:
                return wid
    for wid, rows in wa_by_uw.items():
        if wid[0] != uid:
            continue
        for r in rows:
            if wname(wid[1]) == n and aname(r["AmmunitionId"]) == a:
                return wid[1]
    return None

def calc_max(uid, weapon_id, ammo_id, mounts):
    rows = [r for r in wa_by_uw.get((uid, weapon_id), []) if r["AmmunitionId"] == ammo_id]
    mem = sm_by.get(uid)
    qty = sum((r.get("Quantity") or 0) for r in rows)
    if mem:
        cnt = sum(1 for m in mem if m.get("PrimaryWeaponId") == weapon_id or m.get("SpecialWeaponId") == weapon_id)
        return cnt * qty
    if mounts is not None and len(mounts):
        return qty * (mounts.get(weapon_id) or 1)
    return qty

def weapon_ammo_fields(r):
    a = ammos.get(r["AmmunitionId"], {})
    rr = [max(0, int(round(a.get("GroundRange") or 0))), max(0, int(round(a.get("LowAltRange") or 0))), max(0, int(round(a.get("HighAltRange") or 0)))]
    if not any(rr):
        return None
    guided = bool((a.get("Seeker") or 0) > 0 or a.get("LaserGuided"))
    top_at = bool(a.get("TopArmorAttack") or a.get("IsTopArmorArmorAttack"))
    return {
        "n": wname(r["WeaponId"]), "a": aname(r["AmmunitionId"]), "r": rr,
        "min": max(0, int(round(a.get("MinimalRange") or 0))),
        "pen": max(0, int(round(a.get("PenetrationAtMinRange") or 0))),
        "g": guided, "at": top_at,
    }

def enrich_list(uid, unit, rows, mounts, label, wa_uid=None, add_missing=True):
    """给一组武器行补 ammoId/max，并补齐同 WeaponId 缺失的弹药行。
    wa_uid: 查 WeaponAmmunitions 用的单位 id（ReplaceUnitId 改型选项用替换目标单位）；mounts=None 表示无炮塔信息（名匹配兜底）。"""
    wu = wa_uid or uid
    out = []
    present = set()
    matched_wids = []
    for w in rows:
        n = (w.get("n") or "").strip()
        a = (w.get("a") or "").strip()
        wid = find_weapon_id(wu, mounts, n, a) if mounts is not None else None
        r = None
        if wid is not None:
            cand = [x for x in wa_by_uw.get((wu, wid), []) if aname(x["AmmunitionId"]) == a]
            r = cand[0] if cand else None
        if r is None:
            # 名字兜底
            for x in wa_by_uw.items():
                pass
            for x in wa_by_u.get(wu, []):
                if wname(x["WeaponId"]) == n and aname(x["AmmunitionId"]) == a:
                    r = x; wid = x["WeaponId"]; break
        w = dict(w)
        if r is not None and wid is not None:
            w["ammoId"] = r["AmmunitionId"]
            mx = calc_max(wu, wid, r["AmmunitionId"], mounts)
            if mx:
                w["max"] = mx
            present.add((n, a))
            if wid not in matched_wids:
                matched_wids.append(wid)
        out.append(w)
    if add_missing:
        for wid in matched_wids:
            for r in wa_by_uw.get((wu, wid), []):
                n, a = wname(wid), aname(r["AmmunitionId"])
                if (n, a) in present:
                    continue
                base = weapon_ammo_fields(r)
                if base is None:
                    continue
                base["ammoId"] = r["AmmunitionId"]
                mx = calc_max(wu, wid, r["AmmunitionId"], mounts)
                if mx:
                    base["max"] = mx
                out.append(base)
                present.add((n, a))
                print(f"  [{uid} {unit.get('name')}] + {n} | {a}  (ammoId {r['AmmunitionId']}, max {mx})")
    return out

uj = json.load(open(UNITS, encoding="utf-8"))
shutil.copyfile(UNITS, os.path.join(TOOLS_DIR, "units.json.bak"))
for u in uj["units"]:
    uid = u["id"]
    if uid not in db_units:
        continue
    dmounts = slot_mounts(default_slots(u))
    if u.get("weapons"):
        u["weapons"] = enrich_list(uid, u, u["weapons"], dmounts, "weapons")
    if u.get("baseW"):
        u["baseW"] = enrich_list(uid, u, u["baseW"], dmounts, "baseW")
    for m in u.get("mods") or []:
        for o in m.get("opts") or []:
            if o.get("w"):
                om = slot_mounts(option_slots(o["id"]))
                og = opts.get(o["id"])
                rep_u = (og.get("ReplaceUnitId") or 0) if og else 0
                wu = rep_u if rep_u and rep_u != uid else uid
                o["w"] = enrich_list(uid, u, o["w"], om if om else None, f"opt{o['id']}", wa_uid=wu, add_missing=(wu == uid))
json.dump(uj, open(UNITS, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
tot = with_id = with_max = 0
for u in uj["units"]:
    lists = []
    if u.get("weapons"): lists.append(u["weapons"])
    if u.get("baseW"): lists.append(u["baseW"])
    for m in u.get("mods") or []:
        for o in m.get("opts") or []:
            if o.get("w"): lists.append(o["w"])
    for ws in lists:
        for w in ws:
            tot += 1
            if w.get("ammoId"): with_id += 1
            if w.get("max") is not None: with_max += 1
print("weapon rows:", tot, "with ammoId:", with_id, "with max:", with_max)
print("F-18C (291) check:")
u291 = [x for x in uj["units"] if x["id"] == 291][0]
print("  weapons:", [(w["n"], w["a"], w.get("max")) for w in u291.get("weapons", [])])
for m in u291.get("mods", []):
    for o in m["opts"]:
        if o.get("w"):
            print("  opt", o["id"], o["n"], [(w["a"], w.get("max")) for w in o["w"]])


# ---- 雷达能力倍率（AbilitiesJson: IsRadar → RadarLowAlt/HighAltWeaponRangeModifier）烘进单位与选项 ----
ab_all = L("AbilitiesJson")
ua = L("UnitAbilitiesJson")
radar_ab = {a["Id"]: a for a in ab_all if a.get("IsRadar")}

def radar_mod(a):
    return [float(a.get("RadarLowAltWeaponRangeModifier") or 1), float(a.get("RadarHighAltWeaponRangeModifier") or 1)]

ua_by_u = collections.defaultdict(list)
for r in ua:
    ua_by_u[r["UnitId"]].append(r["AbilityId"])
n_unit = n_opt = 0
for u in uj["units"]:
    uid = u["id"]
    ids = [i for i in ua_by_u.get(uid, []) if i in radar_ab]
    if ids:
        cand = [radar_ab[i] for i in ids]
        d = [a for a in cand if a.get("IsDefault")] or cand
        u["radarMod"] = radar_mod(d[0])
        n_unit += 1
    for m in u.get("mods") or []:
        for o in m.get("opts") or []:
            og = opts.get(o["id"])
            if not og:
                continue
            ids2 = [og.get(f"Ability{k}Id") or 0 for k in (1, 2, 3)]
            ra = [i for i in ids2 if i in radar_ab]
            if ra:
                o["radarMod"] = radar_mod(radar_ab[ra[0]])
                n_opt += 1
print("radarMod: unit", n_unit, "option", n_opt)
json.dump(uj, open(UNITS, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
for uid in (12, 233, 156, 227, 508, 94):
    u = [x for x in uj["units"] if x["id"] == uid][0]
    print("  ", uid, u["name"], "radarMod", u.get("radarMod"), "optMods", [(o["id"], o.get("radarMod")) for m in u.get("mods", []) for o in m["opts"] if o.get("radarMod")][:4])
