// 供轨迹和命令两种离线评测共用，采样与网页的 HeightField.ground 一致。
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { GraphNavigator, decodeGraphs } from "../src/game-navigation.ts";
import { makeGrid, NavigatorGrid } from "../src/navigation.ts";

export async function loadNavigation(slug, graphs) {
  if (!/^[a-z0-9-]+$/.test(slug)) throw Error("地图名称异常");
  const file = name => new URL(`../public/maps/${slug}/${name}`, import.meta.url);
  const { landcover, height } = JSON.parse(readFileSync(file("map.json")));
  const land = await sharp(readFileSync(file("landcover.png"))).greyscale().raw().toBuffer();
  const rgb = await sharp(readFileSync(file("height.png"))).removeAlpha().raw().toBuffer();
  const roads = new Uint32Array(Uint8Array.from(readFileSync(file("roads.bin"))).buffer);
  const buildings = new Float32Array(land.length);
  for (let i=0; i<buildings.length; i++) buildings[i] = rgb[3*i+2]/4;
  const grid = makeGrid(landcover, land, buildings, roads);
  // 与 HeightField.ground 一致，分段阈值使用起终点高度差。
  const ground = ([x,y]) => {
    const fx = Math.min(Math.max(x / height.px - 0.5, 0), height.w - 1.001);
    const fy = Math.min(Math.max(y / height.px - 0.5, 0), height.h - 1.001);
    const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx-ix, ay = fy-iy;
    const h = i => height.base + (rgb[i*3]*256 + rgb[i*3+1])/100;
    const row = i => h(i)*(1-ax) + h(i+1)*ax;
    const i = iy*height.w+ix;
    return row(i)*(1-ay) + row(i+height.w)*ay;
  };
  if (!graphs) return {grid, ground, nav:new NavigatorGrid(grid)};
  const raw = Uint8Array.from(gunzipSync(readFileSync(file("navigation.bin"))));
  return {grid, ground, nav:new GraphNavigator(grid, decodeGraphs(raw.buffer,slug,grid))};
}
