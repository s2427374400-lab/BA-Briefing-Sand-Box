import assert from "node:assert/strict";
import { test } from "node:test";
import { coversMap, gameSpeed, estimateRoute, routeTime, sampleLeg, setRoadMode } from "../src/route.ts";

test("按引擎米和单位卡速度计时，界面 2 km 对应内部 1000 m", () => {
  const pts = [[0, 0], [600, 800], [600, 1800]];
  const plan = { speed: [80, 40], legs: [
    { roadFraction: 1, check: false }, { roadFraction: 0, check: true },
  ] };
  const result = estimateRoute(pts, JSON.parse(JSON.stringify(plan)));
  assert.equal(result.road, 1000);
  assert.equal(result.off, 1000);
  assert.equal(result.check, true);
  assert.deepEqual(result.stops.map(s => routeTime(s.seconds)), ["00:45", "02:15"]);
  assert.equal(routeTime(59.6), "01:00");
});

test("自动路况沿线采样，硬化地面不自动计入公路，手工切换可还原", () => {
  const a = [0, 0], b = [12, 0];
  const leg = sampleLeg(a, b, x => x < 6 ? 3 : 6);
  assert.deepEqual(leg, { roadFraction: 0.5, forestFraction: 0, check: false });
  for (const [mode, seconds] of [["road", 0.6], ["off", 1.2], ["auto", 0.9]]) {
    const plan = { speed: [72, 36], legs: [setRoadMode(leg, mode)] };
    assert.ok(Math.abs(estimateRoute([a, b], plan).seconds - seconds) < 1e-8);
  }
  for (const terrain of [1, 4]) {
    const crossing = sampleLeg(b, a, x => x > 3 && x < 6 ? terrain : 3);
    assert.ok(setRoadMode(crossing, "road").check);
  }
});

test("无效车速、缺失路段、非法比例不生成时间", () => {
  for (const speed of [[1, 0], [-1, 1], [1, Infinity], [NaN, 1], []]) {
    assert.equal(estimateRoute([[0, 0]], { speed, legs: [] }), null);
  }
  for (const legs of [[], [{roadFraction: 1.1}], [null]]) {
    assert.equal(estimateRoute([[0, 0],[2, 1]], { speed: [80, 40], legs }), null);
  }
});

test("全图射程圈以距圆心最远的地图角为界", () => {
  assert.ok(coversMap([3, 4], 5, 6, 8));
  assert.ok(!coversMap([0, 0], 9.99, 6, 8));
  assert.ok(coversMap([6, 8], 10, 6, 8));
});

test("林地计入越野里程，穿林耗时翻倍，路况覆盖可还原", () => {
  const a = [0,0], b = [120,0];
  const leg = sampleLeg(a,b,x => x < 30 ? 3 : x < 90 ? 2 : 5);
  assert.equal(leg.forestFraction, 0.5);
  const speed = [72,36];
  for (const [mode, seconds] of [["road",6],["off",12],["auto",16.5]]) {
    const plan = {speed, legs:[setRoadMode(leg,mode)]};
    const result = estimateRoute([a,b], JSON.parse(JSON.stringify(plan)));
    assert.equal(result.forest, mode === "auto" ? 60 : 0);
    assert.equal(result.road + result.off, 120);
    assert.ok(Math.abs(result.seconds - seconds) < 1e-8);
  }
  for (const forestFraction of [-0.1, 0.8, NaN, Infinity, "0.5"]) {
    assert.equal(estimateRoute([a,b], {speed, legs:[{...leg,forestFraction}]}), null);
  }
});

test("单位卡车速先转为一位小数的米每秒，再计算越野、道路与穿林耗时", () => {
  assert.equal(gameSpeed(70), 19.4);
  assert.equal(gameSpeed(55), 15.3);
  assert.equal(gameSpeed(4.5), 1.2);
  const plan = {speed:[70,55], legs:[{roadFraction:1}, {roadFraction:0, forestFraction:1}]};
  const result = estimateRoute([[0,0],[194,0],[194,153]], plan);
  assert.equal(result.seconds,30);
  assert.deepEqual(plan.speed,[70,55]);
});
