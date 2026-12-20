import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import sharp from "sharp";
import { makeGrid, NavigatorGrid, snapPoint, trace } from "../src/navigation.ts";
import { estimateRoute } from "../src/route.ts";

const maps = new URL("../public/maps/", import.meta.url);
const fixture = (...rows) => makeGrid(
  { w: rows[0].length, h: rows.length, px: 1 },
  Uint8Array.from(rows.join(""), Number), new Float32Array(), new Uint32Array(),
);
const speed = [80, 40];
function verify(grid, path) {
  for (let i = 1; i < path.length; i++) assert.ok(trace(grid, path[i - 1], path[i]) >= 0);
}

test("移动避开建筑和水面，拉直后仍不能斜穿格角", () => {
  const grid = fixture("0000000", "0004000", "0001000", "0001000", "0000000");
  const a = [0.5, 2.5], b = [6.5, 2.5];
  const nav = new NavigatorGrid(grid);
  for (const mode of ["move", "fast"]) {
    const {path} = nav.route(a, b, mode, speed);
    assert.deepEqual(path[0], a);
    assert.deepEqual(path.at(-1), b);
    assert.ok(path.length > 2);
    verify(grid, path);
    const corner = fixture("01", "40");
    assert.equal(new NavigatorGrid(corner).route([0.5, 0.5], [1.5, 1.5], mode, speed), null);
  }
  assert.equal(snapPoint([3.5, 2.5], grid, 0.5), null);
  assert.ok(snapPoint([3.5, 2.5], grid, 1));
  assert.equal(snapPoint([-1, 0], grid), null);
});

test("快速移动会自动上下公路，车速相同或公路更慢时无需绕路", () => {
  const grid = fixture("333333333333333", "000000000000000", "000000000000000");
  const nav = new NavigatorGrid(grid);
  const a = [0.5, 2.5], b = [14.5, 2.5];
  const normal = nav.route(a, b, "move", speed);
  assert.deepEqual(normal.path, [a,b]);
  const fast = nav.route(a, b, "fast", speed);
  verify(grid, fast.path);
  assert.ok(fast.roadFraction > 0.6 && fast.roadFraction < 1);
  assert.deepEqual(nav.route(a,b,"fast",[50,50]), normal);
  assert.deepEqual(nav.route(a,b,"fast",[20,40]), normal);
  assert.equal(trace(grid, [0.5, 0], [0.5, 2]), 0.5);
});

test("途经点编号与寻路拐点分离，保存后按整段折线累计时间", () => {
  const pts = [[0,0],[0,300],[400,300],[400,0],[600,0]];
  const plan = {speed:[36,18], legs:[{roadFraction:1, end:3}, {roadFraction:0, end:4}]};
  const r = estimateRoute(pts, plan);
  assert.deepEqual(r.stops.map(s=>s.seconds), [100,140]);
  assert.deepEqual(r.stops.map(s=>s.end), [3,4]);
  plan.legs[1].end = 3;
  assert.equal(estimateRoute(pts, plan), null);
});

async function load(slug) {
  const file = f => new URL(slug + "/" + f, maps);
  const { landcover } = JSON.parse(readFileSync(file("map.json")));
  const land = await sharp(readFileSync(file("landcover.png"))).greyscale().raw().toBuffer();
  const building = await sharp(readFileSync(file("height.png"))).extractChannel(2).raw().toBuffer();
  const roads = new Uint32Array(Uint8Array.from(readFileSync(file("roads.bin"))).buffer);
  return makeGrid(landcover, land, Float32Array.from(building, n => n / 4), roads);
}

test("蜿蜒之河的高架桥允许跨河，水面仍不可通行", async () => {
  const grid = await load("meandering-river");
  const a = [2191,1129], b = [2083,1285];
  assert.equal(grid.cells[400 * grid.w + 713], 3);
  assert.equal(grid.cells[400 * grid.w + 690], 4);
  const result = new NavigatorGrid(grid).route(a, b, "fast", speed);
  verify(grid, result.path);
  assert.ok(result.roadFraction > 0.90);
});

test("半岛实图能沿公路绕行，隔海的两岸不虚构连线", async () => {
  const grid = await load("baltiisk-peninsula");
  const nav = new NavigatorGrid(grid);
  const a = [6525,5895], b = [6041.25,607.5];
  const normal = nav.route(a, b, "move", speed);
  const fast = nav.route(a, b, "fast", speed);
  verify(grid, normal.path);
  verify(grid, fast.path);
  assert.ok(fast.roadFraction > 0.85 && normal.roadFraction < 0.25);
  assert.equal(nav.route([2081.25,6412.5], [4027.5,3228.75], "move", speed), null);
});

test("湿地按越野通过，但湿地旁的水面和建筑仍然阻断", () => {
  const grid = fixture("05550");
  const a = [0.5, 0.5], b = [4.5, 0.5];
  for (const mode of ["move", "fast"]) {
    const path = new NavigatorGrid(grid).route(a, b, mode, speed);
    assert.deepEqual(path.path, [a, b]);
    assert.equal(path.roadFraction + path.forestFraction, 0);
    for (const row of ["05150", "05450"]) {
      assert.equal(new NavigatorGrid(fixture(row)).route(a, b, mode, speed), null);
    }
  }
});

test("快速移动会择路绕林，公路与越野等速时也会考虑林地", () => {
  const grid = fixture("000000000000", "002222222200", "000000000000");
  const nav = new NavigatorGrid(grid);
  const a = [0.5, 1.5], b = [11.5, 1.5];
  const move = nav.route(a, b, "move", speed);
  assert.deepEqual(move.path, [a, b]);
  assert.ok(Math.abs(move.forestFraction - 8 / 11) < 1e-8);
  for (const v of [[50,50], [30,60], speed]) {
    const fast = nav.route(a, b, "fast", v, move);
    verify(grid, fast.path);
    assert.ok(fast.path.length > 2 && fast.forestFraction < 0.1);
    const time = r => estimateRoute(r.path, {speed:v, legs:[{...r,end:r.path.length-1}]}).seconds;
    assert.ok(time(fast) < time(move));
  }
});

test("核电站实战 T-72B3 直穿林地，452 显示米约 36 秒", async () => {
  const grid = await load("ignalina-powerplant");
  const nav = new NavigatorGrid(grid);
  const a = [4685.488,2489.264], b = [4464.917,2538.059], v = [60,45];
  const move = nav.route(a,b,"move",v);
  assert.ok(move.forestFraction > 0.99);
  const plan = {speed:v, legs:[{...move, end:move.path.length-1}]};
  const result = estimateRoute(move.path, plan);
  assert.ok(Math.abs(result.seconds - 36.401) < 1);
  assert.ok(Math.abs(result.forest * 2 - 452) < 1);
});
