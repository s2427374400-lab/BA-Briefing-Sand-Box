// 列出模型的面数、尺寸、贴图、蒙皮和动画：node scripts/inspect_models.mjs [目录...]
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { getBounds } from "@gltf-transform/functions";
import fs from "fs"; import path from "path";
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const roots = process.argv.slice(2).length ? process.argv.slice(2) : ["assets_src/models", "assets_src/props"];
for (const r of roots) for (const k of fs.readdirSync(r).sort()) {
  const dir = path.join(r, k); const f = fs.readdirSync(dir).find((x) => /\.(glb|gltf)$/.test(x)) ?? fs.readdirSync(dir).map((x) => path.join(x)).find(() => false);
  let file = f ? path.join(dir, f) : null;
  if (!file) { const sub = fs.readdirSync(dir).find((x) => fs.statSync(path.join(dir, x)).isFile()); file = sub && path.join(dir, sub); }
  try {
    const doc = await io.read(file); const root = doc.getRoot();
    let tris = 0; for (const m of root.listMeshes()) for (const p of m.listPrimitives()) { const i = p.getIndices(); tris += (i ? i.getCount() : p.getAttribute("POSITION").getCount()) / 3; }
    const b = getBounds(root.getDefaultScene() ?? root.listScenes()[0]);
    const size = b.max.map((v, i) => (v - b.min[i]).toFixed(2));
    const tex = root.listTextures().map((t) => t.getSize()?.[0] ?? 0);
    console.log(`${k.padEnd(22)} 三角 ${String(Math.round(tris)).padStart(7)}  尺寸 ${size.join("×")}  贴图 ${tex.length}(最大 ${Math.max(0, ...tex)})  材质 ${root.listMaterials().length}  蒙皮 ${root.listSkins().length}  动画 ${root.listAnimations().length}`);
  } catch (e) { console.log(k, "读取失败", e.message); }
}
