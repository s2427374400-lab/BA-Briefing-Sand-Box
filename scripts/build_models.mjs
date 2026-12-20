// 把 assets_src/ 里的原始模型压缩成网页用的 GLB：合并、减面、贴图缩小转 WebP、meshopt 压缩，并统一原点和尺度。
//   node scripts/build_models.mjs            # 全部
//   node scripts/build_models.mjs tank_ru    # 指定几个
// 兵模（assets_src/models/<key>/）：包围盒居中、底面贴 y=0，最长水平边缩放到 1，运行时按单位真实车长放大。
// 摆件（assets_src/props/<id>/）：保留真实尺寸（米），只做居中贴底。
// 输出 public/models/<key>.glb 和 public/models/index.json（尺寸、面数、文件大小）。
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, flatten, getBounds, join, meshopt, prune, simplify, textureCompress, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";
import fs from "fs";
import path from "path";

const SRC = { unit: "assets_src/models", prop: "assets_src/props" };
const OUT = "public/models";
/** 目标三角形数（减面上限） */
const TARGET = { unit: 14000, prop: 6000, infantry: 7000, chess_set: 16000 };
const TEX = { unit: 1024, prop: 512 };
const YAW = Object.fromEntries(JSON.parse(fs.readFileSync("scripts/models.json", "utf8")).map((m) => [m.key, m.yaw ?? 0]));

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.encoder": MeshoptEncoder, "meshopt.decoder": MeshoptDecoder });

function sourceFile(dir) {
  const files = fs.readdirSync(dir, { recursive: true }).map(String);
  const f = files.find((x) => x.endsWith(".glb")) ?? files.find((x) => x.endsWith(".gltf"));
  return f && path.join(dir, f);
}

function triCount(doc) {
  let n = 0;
  for (const m of doc.getRoot().listMeshes())
    for (const p of m.listPrimitives()) {
      const i = p.getIndices();
      n += (i ? i.getCount() : p.getAttribute("POSITION").getCount()) / 3;
    }
  return Math.round(n);
}

/**
 * 把场景包进根节点：先绕 Y 转 yaw 度让车头朝 −Z（沙盘里朝向角 0 = 面朝北），再居中、贴底，可选缩放到最长水平边 = 1。
 * yaw 见 scripts/models.json，是用俯视校准图逐个确认的。
 */
function normalize(doc, unitScale, yaw = 0) {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  const a = (yaw * Math.PI) / 180;
  const rot = doc.createNode("yaw").setRotation([0, Math.sin(a / 2), 0, Math.cos(a / 2)]);
  for (const c of scene.listChildren()) {
    scene.removeChild(c);
    rot.addChild(c);
  }
  scene.addChild(rot);
  const b = getBounds(scene);
  const sx = b.max[0] - b.min[0], sz = b.max[2] - b.min[2];
  const s = unitScale ? 1 / Math.max(sx, sz) : 1;
  const root = doc.createNode("root").setScale([s, s, s])
    .setTranslation([-(b.min[0] + b.max[0]) / 2 * s, -b.min[1] * s, -(b.min[2] + b.max[2]) / 2 * s]);
  for (const c of scene.listChildren()) {
    scene.removeChild(c);
    root.addChild(c);
  }
  scene.addChild(root);
  return [sx * s, (b.max[1] - b.min[1]) * s, sz * s].map((v) => +v.toFixed(4));
}

/**
 * 贴图改色：只把色相落在 [from0, from1] 度、饱和度够高的像素换成目标色相，其余（米色拨盘、黑色听筒）不动。
 * prop_phone：原模型是绿色的苏联电话，按要求改成红色。
 */
const RECOLOR = { prop_phone: { from: [65, 185], to: 356, sat: 1.15 } };

async function recolor(doc, { from, to, sat }) {
  for (const tex of doc.getRoot().listTextures()) {
    const used = tex.listParents().some((p) => p.propertyType === "Material" && p.getBaseColorTexture() === tex);
    if (!used) continue;
    const { data, info } = await sharp(Buffer.from(tex.getImage())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      if (d < 0.08 || max === 0) continue;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
      const sv = d / max;
      if (h < from[0] || h > from[1] || sv < 0.18) continue;
      // HSV → RGB，换色相、略增饱和度，明度不变
      const S = Math.min(1, sv * sat), V = max, C = V * S, H = to / 60, X = C * (1 - Math.abs((H % 2) - 1)), m = V - C;
      const [rr, gg, bb] = H < 1 ? [C, X, 0] : H < 2 ? [X, C, 0] : H < 3 ? [0, C, X] : H < 4 ? [0, X, C] : H < 5 ? [X, 0, C] : [C, 0, X];
      data[i] = (rr + m) * 255; data[i + 1] = (gg + m) * 255; data[i + 2] = (bb + m) * 255;
    }
    tex.setImage(new Uint8Array(await sharp(data, { raw: info }).png().toBuffer())).setMimeType("image/png");
  }
}

const want = new Set(process.argv.slice(2));
const indexPath = path.join(OUT, "index.json");
const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, "utf8")) : {};
fs.mkdirSync(OUT, { recursive: true });

for (const [dirKind, dir] of Object.entries(SRC)) {
  if (!fs.existsSync(dir)) continue;
  for (const key of fs.readdirSync(dir).sort()) {
    if (want.size && !want.has(key)) continue;
    // Sketchfab 下载的摆件（prop_*）和兵模在同一目录，按摆件处理：保留真实尺寸
    const kind = key.startsWith("prop_") ? "prop" : dirKind;
    const file = sourceFile(path.join(dir, key));
    if (!file) { console.log(`${key}: 没有 .glb/.gltf，跳过`); continue; }
    const doc = await io.read(file);
    const before = triCount(doc);
    if (RECOLOR[key]) await recolor(doc, RECOLOR[key]);
    const target = TARGET[key] ?? (key.startsWith("inf_") ? TARGET.infantry : TARGET[kind]);
    await doc.transform(dedup(), prune(), flatten(), join(), weld());
    const ratio = Math.min(1, target / Math.max(1, triCount(doc)));
    if (ratio < 1) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.06 }));
    await doc.transform(
      textureCompress({ encoder: sharp, targetFormat: "webp", resize: [TEX[kind], TEX[kind]], quality: 82 }),
      prune(),
    );
    const size = normalize(doc, kind === "unit", YAW[key] ?? 0);
    await doc.transform(meshopt({ encoder: MeshoptEncoder, level: "medium" }));
    const out = path.join(OUT, `${key}.glb`);
    await io.write(out, doc);
    const bytes = fs.statSync(out).size;
    index[key] = { file: `${key}.glb`, kind, size, tris: triCount(doc), bytes };
    console.log(`${key.padEnd(22)} ${String(before).padStart(7)} → ${String(index[key].tris).padStart(6)} 三角  ${(bytes / 1024).toFixed(0).padStart(5)} KB  尺寸 ${size.join("×")}`);
  }
}
fs.writeFileSync(indexPath, JSON.stringify(index, null, 1));
const total = Object.values(index).reduce((s, v) => s + v.bytes, 0);
console.log(`合计 ${(total / 1024 / 1024).toFixed(1)} MB`);
