#!/usr/bin/env python3
"""从 Sketchfab 下载兵模原始文件（清单见 scripts/models.json，全部 CC-BY）。

Sketchfab 的下载接口需要账号的 API 令牌：登录 sketchfab.com → Settings → Password & API → API Token。
令牌只从环境变量读，不写进任何文件：

  SKETCHFAB_TOKEN=你的令牌 ../.venv/bin/python scripts/fetch_models.py          # 全部
  SKETCHFAB_TOKEN=你的令牌 ../.venv/bin/python scripts/fetch_models.py tank_ru  # 指定几个

下载到 assets_src/models/<key>/（不进 git，原始文件可能有几十 MB），已下载的会跳过。
之后用 scripts/build_models.mjs 减面、压缩贴图，输出到 public/models/。
同时根据清单重新生成 CREDITS.md（CC-BY 要求署名）。
"""
import io
import json
import os
import pathlib
import sys
import urllib.request
import zipfile

HERE = pathlib.Path(__file__).resolve().parent.parent
MODELS = json.loads((HERE / "scripts/models.json").read_text())
OUT = HERE / "assets_src/models"


def credits():
    lines = ["# 素材署名", "", "兵模来自 Sketchfab，按各自的 Creative Commons 许可证使用；沙盘里做了减面和贴图压缩。", "",
             "| 用途 | 模型 | 作者 | 许可证 |", "|---|---|---|---|"]
    for m in MODELS:
        lines.append(f"| {m['key']} | [{m['name']}]({m['url']}) | {m.get('authorName') or m['author']} | {m['license']} |")
    props = sorted(p.name for p in (HERE / "assets_src/props").iterdir()) if (HERE / "assets_src/props").exists() else []
    if props:
        lines += ["", "桌面摆件另有以下 Poly Haven 模型（CC0，公有领域）：", ""]
        lines += [f"- [{p}](https://polyhaven.com/a/{p})" for p in props]
    lines += ["", "北约军标由 [milsymbol](https://github.com/spatialillusions/milsymbol)（MIT）生成。",
              "游戏单位标牌（public/game/）从本机游戏提取，只用于自己部署的版本，不在仓库里分发。"]
    (HERE / "CREDITS.md").write_text("\n".join(lines) + "\n")


def main():
    credits()
    token = os.environ.get("SKETCHFAB_TOKEN")
    if not token:
        sys.exit("先设置环境变量 SKETCHFAB_TOKEN（Sketchfab → Settings → Password & API）")
    want = set(sys.argv[1:])
    OUT.mkdir(parents=True, exist_ok=True)
    for m in MODELS:
        if want and m["key"] not in want:
            continue
        dst = OUT / m["key"]
        if dst.exists() and any(dst.iterdir()):
            print(f"{m['key']:<9} 已存在，跳过"); continue
        req = urllib.request.Request(f"https://api.sketchfab.com/v3/models/{m['uid']}/download", headers={"Authorization": f"Token {token}"})
        try:
            info = json.loads(urllib.request.urlopen(req, timeout=60).read())
        except urllib.error.HTTPError as e:
            print(f"{m['key']:<9} 下载失败：HTTP {e.code}（令牌不对，或该模型需要先在网页上接受许可）"); continue
        pick = info.get("glb") or info.get("gltf")
        data = urllib.request.urlopen(pick["url"], timeout=600).read()
        dst.mkdir(parents=True, exist_ok=True)
        if data[:4] == b"glTF":
            (dst / "model.glb").write_bytes(data)
        else:
            zipfile.ZipFile(io.BytesIO(data)).extractall(dst)
        print(f"{m['key']:<9} {len(data) // 1024 // 1024:>4} MB  {m['name']}")


if __name__ == "__main__":
    main()
