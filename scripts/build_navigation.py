"""将游戏道路连线与沙盘地表对齐，导出补路格号和可选的双图寻路数据。

用法：python scripts/build_navigation.py <BrokenArrow_Data/StreamingAssets/Navigation>
需要 protoc、protobuf、numpy、Pillow。输入是已生成的 public/maps 和本机游戏文件。
"""
import argparse
import gzip
import struct
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
MAPS = HERE.parent / "public/maps"


def read_graph():
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["protoc", f"-I{HERE}", f"--python_out={tmp}", "road_graph.proto"], check=True)
        sys.path.insert(0, tmp)
        from road_graph_pb2 import RoadGraph
        sys.path.pop(0)
    return RoadGraph


def export(entry, graph):
    folder = MAPS / entry["slug"]
    grid = json.loads((folder / "map.json").read_text())["landcover"]
    w, h, px = grid["w"], grid["h"], grid["px"]
    cover = np.asarray(Image.open(folder / "landcover.png"))
    points = {n.id: (int(n.x / px), h - 1 - int(n.z / px)) for n in graph.nodes}
    aligned = sum(0 <= x < w and 0 <= y < h and cover[y, x] == 3 for x, y in points.values())
    if not points or len(points) != graph.count or aligned < 0.95 * len(points):
        raise ValueError(f"{entry['slug']} 道路与地表不对齐")
    lines = Image.new("L", (w, h))
    draw = ImageDraw.Draw(lines)
    for n in graph.nodes:
        for edge in n.links:
            if edge.flags == 8:
                draw.line([points[n.id], points[edge.target]], 1)
    # 桥面在地表中常为开阔地，且高于河床。给道路中线两侧各留一格，
    # 只补开阔/硬化地面，不连接相邻断头路，不把水面或建筑改成路。
    links = np.asarray(lines.filter(ImageFilter.MaxFilter(3)))
    patch = np.flatnonzero((links != 0) & ((cover == 0) | (cover == 6)))
    (folder / "roads.bin").write_bytes(patch.astype("<u4").tobytes())
    print(entry["slug"], aligned, "/", len(points), "补充", len(patch))


def pack_graph(graph, height):
    """CSR 有向边，目标编号相对源点编码，避免规则网格压缩后仍占数十 MB。"""
    n = len(graph.nodes)
    if not n or n != graph.count * graph.rows or not graph.step:
        raise ValueError(f"{graph.scene} 导航图尺寸异常")
    xyz = np.empty((n, 3), dtype="<f4")
    starts = np.zeros(n + 1, dtype="<u4")
    for i, v in enumerate(graph.nodes):
        if v.id * graph.rows + v.row != i or v.row >= graph.rows:
            raise ValueError(f"{graph.scene} 导航图节点序号异常")
        xyz[i] = v.x, height - v.z, v.height
        starts[i+1] = int(starts[i]) + len(v.links)
    edges = int(starts[-1])
    delta = np.empty(edges, dtype="<i4")
    masks = np.empty(edges, dtype="<u4")
    lengths = np.empty(edges, dtype="<f4")
    j = 0
    for i, v in enumerate(graph.nodes):
        for e in v.links:
            if e.target >= graph.count or e.row >= graph.rows:
                raise ValueError(f"{graph.scene} 边索引越界")
            delta[j] = e.target * graph.rows + e.row - i
            masks[j] = e.flags
            lengths[j] = e.length
            j += 1
    if not (np.isfinite(xyz).all() and np.isfinite(lengths).all() and np.all(lengths >= 0)):
        raise ValueError(f"{graph.scene} 导航图坐标或边长异常")
    header = struct.pack("<III", n, edges, graph.step)
    # 将出度而非累积下标写盘，读入后一次前缀和还原。
    return header + b"".join(a.tobytes() for a in
        (xyz[:, 0], xyz[:, 1], xyz[:, 2], np.diff(starts), delta, masks, lengths))


def export_graphs(entry, main, roads):
    if not main.grid or roads.grid or roads.rows != 1:
        raise ValueError(f"{entry['slug']} 主图或公路图类型异常")
    w, h = map(int, entry["size"])
    slug = entry["slug"].encode()
    header = struct.pack("<4sII32s", b"BNG2", w, h, slug)
    data = header + pack_graph(main, h) + pack_graph(roads, h)
    path = MAPS / entry["slug"] / "navigation.bin"
    path.write_bytes(gzip.compress(data, compresslevel=5, mtime=0))
    print(entry["slug"], len(main.nodes), len(roads.nodes), path.stat().st_size, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("navigation", type=Path)
    parser.add_argument("--graphs", action="store_true", help="生成 navigation.bin 双图，保留原有 roads.bin")
    parser.add_argument("--map", action="append", help="指定地图 slug，可多次使用")
    args = parser.parse_args()
    Graph = read_graph()
    for entry in json.loads((MAPS / "index.json").read_text()):
        if args.map and entry["slug"] not in args.map:
            continue
        def read(suffix):
            return Graph.FromString((args.navigation / (entry["scene"] + suffix)).read_bytes())
        roads = read("_roads.ng")
        if args.graphs:
            export_graphs(entry, read(".ng"), roads)
        else:
            export(entry, roads)
