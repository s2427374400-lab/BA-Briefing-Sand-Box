// 打包 Windows 单文件可执行程序：断箭沙盘（静态站点 + 房间同步服务 一体化）
// 依赖：当前 node（v24+，含 SEA）、esbuild 与 postject（从 PACK_TOOLS 或 ../../packager/node_modules 解析）。
// 用法：node scripts/package-win.mjs [输出名，默认 断箭沙盘.exe]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACK = path.join(ROOT, "pack");
const DIST = path.join(ROOT, "dist");
const RELEASE = path.join(ROOT, "release");
const NODE = process.execPath;
const OUT_NAME = process.argv[2] || "断箭沙盘.exe";
const TOOLS = process.env.PACK_TOOLS
  || (fs.existsSync(path.join(ROOT, "packager", "node_modules"))
    ? path.join(ROOT, "packager", "node_modules")
    : path.resolve(ROOT, "..", "packager", "node_modules"));
const require = createRequire(TOOLS + "/");
const esbuild = require("esbuild");
const postjectCli = path.join(TOOLS, "postject", "dist", "cli.js");
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

const log = (...a) => console.log("[package]", ...a);
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

if (!fs.existsSync(path.join(DIST, "index.html"))) {
  console.error("dist/index.html 不存在，先运行 pnpm build");
  process.exit(1);
}
fs.mkdirSync(PACK, { recursive: true });
fs.mkdirSync(RELEASE, { recursive: true });

// 1) 把 dist 打成单个资源包 static.bin：[4 字节 LE 清单长度][清单 JSON][文件字节...]
const files = [];
(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.isFile()) {
      const buf = fs.readFileSync(p);
      files.push([path.relative(DIST, p).split(path.sep).join("/"), buf]);
    }
  }
})(DIST);
const manifest = { files: {} };
let off = 0;
for (const [rel, buf] of files) {
  manifest.files[rel] = [off, buf.length];
  off += buf.length;
}
const manifestBuf = Buffer.from(JSON.stringify(manifest), "utf8");
const header = Buffer.alloc(4);
header.writeUInt32LE(manifestBuf.length, 0);
const staticBin = path.join(PACK, "static.bin");
fs.writeFileSync(staticBin, Buffer.concat([header, manifestBuf, ...files.map(([, b]) => b)]));
log(`static.bin：${files.length} 个文件，${mb(fs.statSync(staticBin).size)}`);

// 2) SEA 入口（CJS，环境设置后再加载服务）
const seaMain = path.join(PACK, "sea-main.cjs");
fs.writeFileSync(seaMain, `// 断箭沙盘 打包入口：设置数据目录 / 默认端口 / 自动开浏览器，再加载内置服务（静态站点 + 房间同步）
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
if (process.env.BA_OPEN === undefined) process.env.BA_OPEN = "1";
if (!process.env.PORT) process.env.PORT = "4173";
if (!process.env.DATA_DIR) {
  // 便携：优先用 exe 同目录的 data\（房间文档 / 共享回放）；不可写时回退到 %LOCALAPPDATA%\ba-sandbox\data
  let dir = path.join(path.dirname(process.execPath), "data");
  try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); }
  catch {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), ".ba-sandbox");
    dir = path.join(base, "ba-sandbox", "data");
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
  process.env.DATA_DIR = dir;
}
require("./server.bundle.cjs");
`, "utf8");

// 3) esbuild 打包服务（server.mjs + 依赖 → CJS），再把入口也打进去
const external = ["bufferutil", "utf-8-validate"];
await esbuild.build({
  entryPoints: [path.join(ROOT, "server", "server.mjs")],
  bundle: true, platform: "node", format: "cjs", target: "node24",
  outfile: path.join(PACK, "server.bundle.cjs"), external, logLevel: "warning",
});
await esbuild.build({
  entryPoints: [seaMain],
  bundle: true, platform: "node", format: "cjs", target: "node24",
  outfile: path.join(PACK, "app.cjs"), external, logLevel: "warning",
});
log(`app.cjs：${mb(fs.statSync(path.join(PACK, "app.cjs")).size)}`);

// 4) SEA 配置 + 生成 blob
const cfgPath = path.join(PACK, "sea-config.json");
fs.writeFileSync(cfgPath, JSON.stringify({
  main: "pack/app.cjs",
  output: "pack/sea-prep.blob",
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: true,
  assets: { "static.bin": "pack/static.bin" },
}, null, 2), "utf8");
execFileSync(NODE, ["--experimental-sea-config", path.relative(ROOT, cfgPath)], { cwd: ROOT, stdio: "inherit" });
const blob = path.join(PACK, "sea-prep.blob");
log(`sea-prep.blob：${mb(fs.statSync(blob).size)}`);

// 5) 复制 node.exe → 注入 blob → release
const staged = path.join(PACK, "ba-sandbox.exe");
fs.copyFileSync(NODE, staged);
execFileSync(NODE, [postjectCli, staged, "NODE_SEA_BLOB", blob, "--sentinel-fuse", FUSE], { cwd: ROOT, stdio: "inherit" });
const out = path.join(RELEASE, OUT_NAME);
fs.copyFileSync(staged, out);
log(`完成：${out}（${mb(fs.statSync(out).size)}）`);
