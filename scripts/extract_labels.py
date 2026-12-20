#!/usr/bin/env python3
"""从本机游戏导出单位标牌（游戏里单位头顶的白色剪影），供自己部署的版本使用。

  ../.venv/bin/python scripts/extract_labels.py

输出 public/game/labels/<小写名字>.png（缩到 208×108）和 index.json。
public/game/ 不进 git：标牌是游戏美术素材，公开仓库和 GitHub Pages 构建里没有它，页面会自动改用北约军标。
需要先只读挂载游戏分区（udisksctl mount -b /dev/sdb2 -o ro）。
"""
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE.parent / "tools"))
import game_assets as ga  # noqa: E402
import UnityPy  # noqa: E402
import numpy as np  # noqa: E402
from numpy.lib.stride_tricks import sliding_window_view  # noqa: E402
from PIL import Image  # noqa: E402

OUT = HERE / "public/game/labels"


# 游戏标牌有两种画法：约一半是实心剪影，一半是钩边轮廓。游戏里以钩边为主，统一成钩边。
SOLID = 0.55   # 填充率（不透明像素 / 外轮廓面积）高于它算实心
STROKE = 3     # 转换后的描边宽度（像素，按 208 宽的标牌）


def fill_ratio(a):
    rows = [np.nonzero(r)[0] for r in a]
    hull = sum(r[-1] - r[0] + 1 for r in rows if len(r))
    return a.sum() / hull if hull else 0


def to_outline(im):
    """实心剪影 → 钩边：去掉向内收缩 STROKE 像素后的部分，只留一圈边。"""
    rgba = np.array(im)
    a = rgba[..., 3] > 128
    pad = np.pad(a, STROKE, constant_values=False)
    eroded = sliding_window_view(pad, (2 * STROKE + 1, 2 * STROKE + 1)).min(axis=(2, 3))
    edge = a & ~eroded
    out = np.zeros_like(rgba)
    out[edge] = (255, 255, 255, 255)
    return Image.fromarray(out, "RGBA")


def label_key(name: str) -> str:
    """标牌名统一成小写、去路径、以 -label 结尾（DLC2 的大小写和前缀不统一）；网页里用同样的规则查找。"""
    n = name.replace("\\", "/").split("/")[-1].lower()
    return n if n.endswith("-label") else n + "-label"


def main():
    ga.check_game()
    # 本体标牌在 unitlabels 包；DLC 单位的在各自 DLC 包里（名字以 -Label 结尾）
    bundles = [next(ga.AA.glob("unitlabels_assets_all_*.bundle")), *sorted(ga.AA.glob("dlc_*_assets_assets_all_*.bundle"))]
    OUT.mkdir(parents=True, exist_ok=True)
    names, solid = [], 0
    for b in bundles:
      env = UnityPy.load(str(b))
      for o in env.objects:
        if o.type.name != "Texture2D" or not o.peek_name().lower().endswith("-label"):
            continue
        t = o.read()
        im = t.image.convert("RGBA")
        im.thumbnail((208, 108))
        a = np.array(im)[..., 3] > 128
        if a.any() and fill_ratio(a) > SOLID:
            im = to_outline(im)
            solid += 1
        key = label_key(t.m_Name)
        im.save(OUT / f"{key}.png", optimize=True)
        names.append(key)
    (OUT / "index.json").write_text(json.dumps(sorted(names)))
    size = sum(f.stat().st_size for f in OUT.iterdir())
    print(f"{len(names)} 个标牌 → {OUT.relative_to(HERE)}（{size // 1024} KB），其中 {solid} 个实心剪影转成了钩边")


if __name__ == "__main__":
    main()
