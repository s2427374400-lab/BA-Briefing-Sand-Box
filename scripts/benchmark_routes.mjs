// 从匿名实录轨迹重跑当前寻路。样本单独保存在本机，不随网页发布。
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { strict as assert } from "node:assert";
import { loadNavigation } from "./route_grid.mjs";
import { parseArgs } from "node:util";

const {values, positionals} = parseArgs({
  allowPositionals: true,
  options: {graphs: {type:"boolean"}, output: {type:"string"}},
});
import { snapPoint, trace } from "../src/navigation.ts";
import { estimateRoute } from "../src/route.ts";

const distance = (a,b) => Math.hypot(a[0]-b[0], a[1]-b[1]);

// 沿一条线每隔至多 10 内部米取样，计算到另一条折线的最近距离，换成界面米。
function deviation(from, to) {
  const lengths = from.slice(1).map((b,i) => distance(from[i], b));
  const total = lengths.reduce((a,b) => a+b, 0);
  const count = Math.ceil(total / 10);
  let sum = 0, near = 0, index = 0, start = 0;
  for (let i = 0; i < count; i++) {
    const pos = total * (i+0.5) / count;
    while (start + lengths[index] < pos) start += lengths[index++];
    const a = from[index], b = from[index+1], t = (pos-start) / lengths[index];
    const x = a[0]+t*(b[0]-a[0]), y = a[1]+t*(b[1]-a[1]);
    let best = Infinity;
    for (let j = 1; j < to.length; j++) {
      const p = to[j-1], q = to[j], dx = q[0]-p[0], dy = q[1]-p[1];
      const u = Math.max(0, Math.min(1, ((x-p[0])*dx+(y-p[1])*dy)/(dx*dx+dy*dy || 1)));
      best = Math.min(best, (x-p[0]-dx*u)**2 + (y-p[1]-dy*u)**2);
    }
    sum += Math.sqrt(best);
    if (best <= 25*25) near++;
  }
  return {mean: 2 * sum / count, near: near/count};
}

function measure(grid, result, trip, a, b) {
  const {path, roadFraction, forestFraction} = result;
  assert.ok(path.length >= 2);
  for (let i = 1; i < path.length; i++) assert.ok(trace(grid, path[i-1], path[i]) >= 0);
  const leg = {end:path.length-1, roadFraction, forestFraction, check:false};
  const {seconds} = estimateRoute(path, {speed:trip.speed, legs:[leg]});
  assert.deepEqual(path[0], a);
  assert.deepEqual(path.at(-1), b);
  const actual = deviation(trip.path, path);
  return {
    path:values.output ? path : undefined, source:result.source ?? "grid",
    road:roadFraction, forest:forestFraction, overlap:actual.near,
    seconds, error:Math.abs(seconds - trip.time),
    offset:(actual.mean + deviation(path, trip.path).mean) / 2,
  };
}

function median(values) {
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length/2);
  return ((values[mid]+values[values.length-1-mid])/2).toFixed(2);
}

const input = positionals[0] ?? new URL("../../notes/route-validation/trips.json.gz", import.meta.url);
const trips = JSON.parse(gunzipSync(readFileSync(input)));
const results = [];
const indices = new Map(trips.map((trip, i) => [trip, i]));
for (const [slug, group] of Object.entries(Object.groupBy(trips, t => t.map))) {
  const {grid,ground,nav} = await loadNavigation(slug, values.graphs);
  for (const trip of group) {
    const a = snapPoint(trip.path[0], grid), b = snapPoint(trip.path.at(-1), grid);
    assert.ok(a && b);
    const startHeight = ground(a), elevation = startHeight-ground(b);
    const move = nav.route(a,b,"move",trip.speed,undefined,elevation,startHeight);
    assert.ok(move, `${slug} 无法规划 ${a} → ${b}`);
    const fast = nav.route(a,b,"fast",trip.speed,move,elevation,startHeight);
    const m = measure(grid,move,trip,a,b), f = measure(grid,fast,trip,a,b);
    if (!values.graphs) assert.ok(f.seconds <= m.seconds + 1e-6);
    results.push({idx:indices.get(trip), map:slug, group:trip.group, move:m, fast:f});
  }
}
for (const [group, rows] of Object.entries(Object.groupBy(results, r => r.group))) {
  for (const mode of ["move","fast"]) {
    const seconds = median(rows.map(r => r[mode].error));
    const offset = median(rows.map(r => r[mode].offset));
    console.log(`${group} / ${mode} (${rows.length})　时间绝对误差中位数 ${seconds} 秒　平均偏离中位数 ${offset} 米`);
  }
}
if (values.output) writeFileSync(values.output, JSON.stringify(results));
