import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { relative, join, sep } from "node:path";
import { defineConfig } from "vite";

// 只给随镜像发布的数据生成版本号。单张地图更新不会让其他地图的缓存失效。
function dataVersions() {
  const versions: Record<string, string> = {};
  const files = ["units.json"];
  for (const dir of ["maps", "models"]) {
    for (const entry of readdirSync(`public/${dir}`, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(relative("public", join(entry.parentPath, entry.name)).split(sep).join("/"));
    }
  }
  for (const file of files.sort()) {
    versions[file] = createHash("sha256").update(readFileSync(`public/${file}`)).digest("hex").slice(0, 16);
  }
  return versions;
}

// base 用相对路径，GitHub Pages 子路径和自己的服务器都能直接放
export default defineConfig(({ command }) => ({
  define: { __DATA_VERSIONS__: JSON.stringify(command === "build" ? dataVersions() : {}) },
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  // 开发时 /ws 转给本机的同步服务（cd server && npm start），同时支持 HTTP（/ws/lobby、/ws/replays）与 WebSocket
  server: { port: 5180, proxy: { "/ws": { target: "http://127.0.0.1:1234", ws: true } } },
  // 预览（构建后）同一套代理：房间同步服务（server/server.mjs，127.0.0.1:1234）走同源 /ws
  preview: { host: true, port: 4173, proxy: { "/ws": { target: "http://127.0.0.1:1234", ws: true } } },
}));
