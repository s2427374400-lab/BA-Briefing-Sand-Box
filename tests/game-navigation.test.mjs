import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { GraphNavigator, decodeGraphs, spliceRoadPath, roadPoint } from "../src/game-navigation.ts";
import { makeGrid, trace } from "../src/navigation.ts";
import { estimateRoute } from "../src/route.ts";

const maps = new URL("../public/maps/", import.meta.url);
function pair(slug, grid) {
  const data = gunzipSync(readFileSync(new URL(slug + "/navigation.bin", maps)));
  return decodeGraphs(Uint8Array.from(data).buffer, slug, grid);
}

async function load(slug) {
  const file = name => readFileSync(new URL(slug + "/" + name, maps));
  const { landcover } = JSON.parse(file("map.json"));
  const land = await sharp(file("landcover.png")).greyscale().raw().toBuffer();
  const building = await sharp(file("height.png")).extractChannel(2).raw().toBuffer();
  const roads = new Uint32Array(Uint8Array.from(file("roads.bin")).buffer);
  const grid = makeGrid(landcover, land, Float32Array.from(building, n => n / 4), roads);
  return {grid, nav:new GraphNavigator(grid, pair(slug,grid))};
}

test("全部地图的双图都与底图对齐，公路图有独立的道路边", () => {
  for (const {slug} of JSON.parse(readFileSync(new URL("index.json", maps)))) {
    const {landcover} = JSON.parse(readFileSync(new URL(slug + "/map.json", maps)));
    const {main,roads} = pair(slug,landcover);
    assert.ok(main.mask.includes(1) && main.mask.includes(8),slug);
    assert.ok(roads.mask.length && roads.mask.every(m => m === 8),slug);
    assert.ok(main.x.length > roads.x.length,slug);
  }
  assert.throws(() => pair("black-coast", {w:2,h:2,px:3}), /不匹配/);
});

test("黑海岸实战 Stryker ESV 长途使用公路图，逐段可通行", async () => {
  const {grid,nav} = await load("black-coast");
  const a = [5571.605,30.013], b = [6990.474,3437.55], speed = [100,50];
  const r = nav.route(a,b,"fast",speed);
  assert.equal(r.source, "roads");
  assert.deepEqual(r.path[0], a);
  assert.deepEqual(r.path.at(-1), b);
  for (let i=1; i<r.path.length; i++) assert.ok(trace(grid, r.path[i-1],r.path[i]) >= 0);
  const plan = {speed,legs:[{...r,end:r.path.length-1}]};
  assert.ok(Math.abs(estimateRoute(r.path,plan).seconds - 166.7) < 5);
});

test("区分直行、局部和长程搜索，含高度差，混合水面边不会用于陆路", () => {
  const grid = {w:1100,h:1,px:1,cells:new Uint8Array(1100)};
  const graph = {
    x:[0.5,150.5,900.5], y:[0.5,0.5,0.5], height:[0,0,0], step:30,
    start:[0,1,3,4],target:[1,0,2,1],mask:[1,1,1,1],length:[150,150,750,750],
  };
  const nav = new GraphNavigator(grid, {main:graph,roads:graph});
  const run = (x,h=0,mode="fast") => nav.route([0.5,0.5],[x+0.5,0.5],mode,[80,40],undefined,h);
  assert.equal(run(74).source, "direct");
  assert.equal(run(74,20).source, "local");
  assert.equal(run(75).source, "local");
  assert.equal(run(149).source, "local");
  assert.equal(run(150).source, "main");
  assert.equal(run(900,0,"move").source, "direct");
  graph.mask[0] = 513;
  assert.equal(run(900).source, "fallback");
  grid.cells[80] = 4;
  assert.equal(run(900),null);
});

test("主图不能把半岛两岸连成虚构的陆路", async () => {
  const {nav} = await load("baltiisk-peninsula");
  assert.equal(nav.route([2081.25,6412.5],[4027.5,3228.75],"move",[80,40]),null);
});

const node = (x, y=0, h=100) => ({xy:[x,y], h});

test("只拼接第一段连续纯公路，忽略孤立边，保留主图出口和真实目标", () => {
  const main = Array.from({length:9},(_,i)=>node(30*i));
  const goal = node(245);
  const flags = [8,9,8,8,9,8,8,8];
  let calls = 0;
  const result = spliceRoadPath(main,flags,goal,30,(entry,exit,radius)=>{
    calls++;
    assert.deepEqual(entry,[60,0]);
    assert.deepEqual(exit,[120,0]);
    assert.equal(radius,60);
    return [node(61),node(90),node(118)];
  });
  assert.equal(calls,1);
  assert.equal(result.roadStart,2);
  assert.deepEqual(result.nodes.map(p=>p.xy[0]),[0,30,61,90,118,120,150,180,210,245]);
  assert.equal(main.at(-1).xy[0],240);
  const failed = spliceRoadPath(main,flags,goal,30,()=>undefined);
  assert.equal(failed.roadStart,-1);
  assert.deepEqual(failed.nodes,[...main.slice(0,-1),goal]);
});

test("接路前替换终点，按三维距离修剪出口处的局部回头路", () => {
  const main = [node(0),node(30),node(60)];
  const result = spliceRoadPath(main,[8,8],node(55),30,(_,exit)=>{
    assert.deepEqual(exit,[55,0]);
    return [node(0),node(20),node(100)];
  });
  assert.deepEqual(result.nodes.map(p=>p.xy[0]),[0,55]);
  assert.equal(result.roadStart,-1);
  const high = spliceRoadPath(main,[8,8],node(55,0,200),30,()=>[node(0),node(20),node(100)]);
  assert.deepEqual(high.nodes.map(p=>p.xy[0]),[0,20,100,55]);
  assert.equal(high.roadStart,0);
});

test("宽路按行驶方向靠右 2.8 米，探测不到路面或隔着障碍时不偏移", () => {
  const grid = {w:20,h:20,px:1,cells:new Uint8Array(400).fill(3)};
  assert.deepEqual(roadPoint(grid,[0,10],[10,10]),[10,12.8]);
  assert.deepEqual(roadPoint(grid,[19,10],[10,10]),[10,7.2]);
  grid.cells[13*20+10] = 0;
  assert.deepEqual(roadPoint(grid,[0,10],[10,10]),[10,10]);
  grid.cells[13*20+10] = 3;
  grid.cells[11*20+10] = 4;
  assert.deepEqual(roadPoint(grid,[0,10],[10,10]),[10,10]);
});

test("黑海岸单次快速移动按预测位置重寻路，三种车都走西侧岔路", async () => {
  const {grid,nav}=await load("black-coast");
  const a=[5571.60498,30.012695];
  for (const [b,speed] of [
    [[6539.201,2311.29],[95,45]], [[6459.203,2413.724],[105,50]], [[6783.18,2309.882],[100,50]],
  ]) {
    const route=nav.route(a,b,"fast",speed,undefined,-18,100);
    assert.equal(route.source,"roads");
    assert.deepEqual(route.path.at(-1),b);
    assert.ok(route.path.some(([x,y])=>x<5240 && y>1600 && y<1910));
    for (let i=1;i<route.path.length;i++) assert.ok(trace(grid,route.path[i-1],route.path[i])>=0);
  }
});
