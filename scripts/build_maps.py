#!/usr/bin/env python3
"""把上级项目 data/maps/ 的导出结果转成沙盘网页用的地图文件（public/maps/）。

先在上级项目跑 tools/export_map.py all，再：
  ../.venv/bin/python scripts/build_maps.py            # 全部地图
  ../.venv/bin/python scripts/build_maps.py black-coast

每张图输出 public/maps/<slug>/：
  map.json       名称、尺寸、高程编码、占领点和部署区（米，原点左上，y 向下）
  height.png     3 m 网格 RGBA：R·256+G = 视线高度（厘米，加 map.json 的 base）；水面取水面高度，不是河床
                 B = 建筑高出地面的高度（0.25 m 一级，最多 63.75 m）；A 恒为 255
  landcover.png  灰度：0 开阔 1 水 2 林 3 路 4 建筑 5 湿地/浅水 6 硬化地面（3 m，来自 bake 地形类型码；
                 没有 bake 的图用小地图分类，7.5 m 或 10 m，只有 0–4）
  tactical.png   游戏小地图风格底图，缺图时按地物分类生成
  buildings.bin  float32 × 8 / 栋：x, y, 底部高度, yaw, 缩放 x, 缩放 y, 缩放 z, 种类序号（种类和体块在 map.json 的 buildings.types）
  trees.bin      8 字节 / 棵：uint16 x, uint16 y（按地图尺寸量化到 0–65535）, uint8 宽缩放×100, uint8 高缩放×100, uint8 树种, uint8 0
                 树的底部高度在网页里按地面算；树种表在 map.json 的 trees.types
public/maps/index.json 是地图清单。
"""
import json
import pathlib
import shutil
import sys

import numpy as np
from PIL import Image

HERE = pathlib.Path(__file__).resolve().parent.parent
PROJ = HERE.parent
DATA = PROJ / "data/maps"
OUT = HERE / "public/maps"
WATER, FOREST, BUILDING, WETLAND = 1, 2, 4, 5


def max3x3(a):
    p = np.pad(a, 1, mode="edge")
    return np.maximum.reduce([p[dy:dy + a.shape[0], dx:dx + a.shape[1]] for dy in range(3) for dx in range(3)])


def block_mean(a, k):
    h, w = a.shape[0] // k, a.shape[1] // k
    return a[:h * k, :w * k].reshape(h, k, w, k).mean(axis=(1, 3))


def resample_nearest(a, shape):
    iy = (np.arange(shape[0]) + .5) * a.shape[0] / shape[0]
    ix = (np.arange(shape[1]) + .5) * a.shape[1] / shape[1]
    return a[iy.astype(int)][:, ix.astype(int)]


# 建筑按预制体名归类，网页里按类别配色
BUILDING_CLASSES = [
    ("church", r"kathedral|church|cathedral|chapel|dom_sovetov|castle|pils|tower_ivangorod|wall_ivangorod|tower_roof"),
    ("military", r"barrak|bunker|bastion|military|hangar|air_|npp"),
    ("silo", r"oilsilo|gazsilo|oil_pipe|bcooltower"),
    ("container", r"containerblock"),
    ("industrial", r"factory|foundry|ind|oil|elevator|domna|powerplant|cement|storage|warehouse|silo|material|plant|depot|garage|crane"),
    ("farm", r"farm|barn|log_block"),
    ("panel", r"panel|apartment|vapp|vbig|khrush|block"),
    ("brick", r"brick|cityb|city"),
    ("commercial", r"comm|mall|shop|office|hub|stadium|market|hotel"),
    ("village", r"village|voo|house|dacha|vb"),
]


def building_class(name):
    import re
    n = name.lower()
    return next((c for c, rx in BUILDING_CLASSES if re.search(rx, n)), "misc")


def build_instances(src, out, W, H):
    p = src / "instances.npz"
    if not p.exists():
        return None, None
    d = np.load(p)
    meta = json.loads(str(d["meta"]))
    bld = np.concatenate([d["bld"], d["bld_type"][:, None].astype(np.float32)], 1).astype("<f4")
    # 地图外的建筑下面没有地形，会悬空，去掉
    bld = bld[(bld[:, 0] >= 0) & (bld[:, 0] <= W) & (bld[:, 1] >= 0) & (bld[:, 1] <= H)]
    (out / "buildings.bin").write_bytes(bld.tobytes())
    t = d["tree"]
    t, tt = t[(t[:, 0] >= 0) & (t[:, 0] <= W) & (t[:, 1] >= 0) & (t[:, 1] <= H)], d["tree_type"][(t[:, 0] >= 0) & (t[:, 0] <= W) & (t[:, 1] >= 0) & (t[:, 1] <= H)]
    tb = np.zeros((len(t), 4), "<u2")
    tb[:, 0] = np.clip(np.round(t[:, 0] / W * 65535), 0, 65535)
    tb[:, 1] = np.clip(np.round(t[:, 1] / H * 65535), 0, 65535)
    small = tb.view(np.uint8).reshape(len(t), 8)
    small[:, 4] = np.clip(np.round(t[:, 3] * 100), 1, 255)
    small[:, 5] = np.clip(np.round(t[:, 4] * 100), 1, 255)
    small[:, 6] = tt
    small[:, 7] = 0
    (out / "trees.bin").write_bytes(small.tobytes())
    types = [
        {
            "name": b["name"],
            "cls": building_class(b["name"]),
            "boxes": b["boxes"],
            **({"enterable": False} if b.get("enterable") is False else {}),
            **({"shape": b["shape"]} if b.get("shape", "box") != "box" else {}),
            **{k: b[k] for k in ("eye", "cap", "dur", "ruinH", "ruinEye", "ruinCap", "ruinEnterable") if k in b},
        }
        for b in meta["bld_types"]
    ]
    trees = [{**tt, "fall": "fall" in tt["name"].lower()} for tt in meta["tree_types"]]
    return {"count": int(len(bld)), "types": types}, {"count": int(len(t)), "types": trees}


def build(slug):
    src = DATA / slug
    meta = json.loads((src / "meta.json").read_text())
    W, H = meta["mapSize"]
    g = np.load(src / "ground_1p5m.npz"); G = g["cm"].astype(np.float32) / 100 + float(g["base"])
    G3 = block_mean(G, 2)
    lc_file = src / "landcover_3m.npy" if (src / "landcover_3m.npy").exists() else next(src.glob("landcover_*m.npy"), None)
    cls = np.load(lc_file) if lc_file else np.zeros((1, 1), np.uint8)
    c3 = resample_nearest(cls, G3.shape)
    los, bld = G3, np.zeros(G3.shape, np.float32)
    if (src / "surface_3m.npz").exists():
        S3 = np.load(src / "surface_3m.npz")["surface"]
        water = (c3 == WATER) | (c3 == WETLAND)
        los = np.where(water, np.maximum(S3, G3), G3)
        h, w = G3.shape
        g3_max = np.maximum.reduce([G[0:2 * h:2, 0:2 * w:2], G[0:2 * h:2, 1:2 * w:2],
                                    G[1:2 * h:2, 0:2 * w:2], G[1:2 * h:2, 1:2 * w:2]])
        g3_dil = max3x3(g3_max)
        dh = np.clip(S3 - G3, 0, 63.75)
        # 除可进人建筑（c3 == BUILDING）外，油罐、气罐、冷却塔、集装箱、城墙等不可进人的实心构筑物在 landcover 里常标为开阔地，
        # 但已烘焙在 surface_3m 里；与 3×3 局部最高地面比较以剔除陡坡重采样误差，保留真实障碍高度供视线计算。
        solid = (c3 == BUILDING) | ((~water) & ((S3 - g3_dil) > 2.0))
        bld = np.where(solid, dh, 0)
    base = float(np.floor(los.min()))
    cm = np.clip(np.round((los - base) * 100), 0, 65535).astype(np.uint16)
    rgba = np.zeros((*cm.shape, 4), np.uint8)
    rgba[..., 0] = cm >> 8; rgba[..., 1] = cm & 255
    rgba[..., 2] = np.round(bld * 4).astype(np.uint8); rgba[..., 3] = 255

    out = OUT / slug
    out.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(out / "height.png", optimize=True)
    Image.fromarray(cls.astype(np.uint8), "L").save(out / "landcover.png", optimize=True)
    tac = PROJ / "whiteboard/maps" / slug / "tactical.png"
    if tac.exists():
        shutil.copy(tac, out / "tactical.png")
    elif lc_file:
        # 维堡只有预览图。按与高程对齐的地物栅格生成底图，保留原始长宽比。
        palette = np.array([
            (14, 16, 18), (8, 5, 130), (95, 123, 49), (181, 171, 161),
            (136, 140, 126), (5, 130, 116), (115, 110, 106),
        ], dtype=np.uint8)
        image = Image.fromarray(palette[cls])
        image.thumbnail((1600, 1600), Image.Resampling.BOX)
        image.save(out / "tactical.png", optimize=True)

    buildings, trees = build_instances(src, out, W, H)
    # 占领区和部署区：优先用游戏任务文件导出的官方数据（tools/export_objectives.py），否则退回白板的第三方数据
    official = src / "objectives_game.json"
    wb = PROJ / "whiteboard/maps" / slug / "map.json"
    obj = json.loads(official.read_text()) if official.exists() else json.loads(wb.read_text()) if wb.exists() else {}
    dry = (c3 != WATER) & (c3 != WETLAND)
    land = los[dry] if dry.any() else los
    info = {
        "slug": slug, "name": meta["name"], "nameZh": meta["nameZh"], "size": [W, H],
        "height": {"w": int(cm.shape[1]), "h": int(cm.shape[0]), "px": W / cm.shape[1], "base": base,
                   "min": round(float(los.min()), 2), "max": round(float(los.max()), 2),
                   "display": [round(float(np.percentile(land, 1)), 2), round(float(np.percentile(land, 99.5)), 2)]},
        "landcover": {"w": int(cls.shape[1]), "h": int(cls.shape[0]), "px": W / cls.shape[1]},
        "tactical": tac.exists() or lc_file is not None,
        "caps": obj.get("caps", []), "spawns": obj.get("spawns", []), "playable": obj.get("playable"),
        "objectivesSource": "game" if official.exists() else "brokenarrowstats" if obj else None,
        "buildings": buildings, "trees": trees,
    }
    (out / "map.json").write_text(json.dumps(info, ensure_ascii=False, separators=(",", ":")))
    kb = sum(f.stat().st_size for f in out.iterdir()) // 1024
    print(f"{slug:<26} {meta['nameZh']:<12} {kb:>6} KB  占领点 {len(info['caps'])}  建筑 {buildings and buildings['count']}  树 {trees and trees['count']}")
    return info


def main():
    index = json.loads((DATA / "index.json").read_text())
    want = sys.argv[1:] or [m["slug"] for m in index]
    for s in want:
        build(s)
    built = []
    for m in index:
        p = OUT / m["slug"] / "map.json"
        if p.exists():
            d = json.loads(p.read_text())
            built.append({k: d[k] for k in ("slug", "name", "nameZh", "size")} | {"scene": m.get("scene", ""), "caps": len(d["caps"])})
    built.sort(key=lambda m: m["nameZh"])
    (OUT / "index.json").write_text(json.dumps(built, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
