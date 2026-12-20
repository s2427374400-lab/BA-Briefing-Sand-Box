import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { launchHeight } from "../src/cruise.ts";
import { flightTime, launchSlope } from "../src/flight.ts";

const units = JSON.parse(readFileSync(new URL("../public/units.json", import.meta.url))).units;
const ammo = new Map(units.flatMap(u => (u.flight ?? []).map(a => [a.id, a])));

function release(id, options = {}) {
  const plane = units.find(u => u.id === id).airLaunch;
  return { plane, ground: () => 100, low: false, boost: false, heading: 0, ...options };
}

test("武器库保留同射程的多种挂载，区间端点可测，射程外不给时间", () => {
  const himars = units.find(u => u.id === 11);
  // 1.5.0.1 中 M142 与 M270A2 使用不同的 227 mm 弹药记录。
  const mlrs = units.find(u => u.id === 190);
  const ids = u => u.flight.map(a => a.id).sort((a, b) => a - b);
  assert.deepEqual(ids(himars), [34, 427, 928, 929]);
  assert.deepEqual(ids(mlrs), [15, 34, 38, 903]);
  for (const a of ammo.values()) {
    assert.equal(flightTime(a, a.min - 0.1, 0).status, "short");
    assert.equal(flightTime(a, a.max + 0.1, 0).status, "long");
    for (const d of [a.min, a.max]) {
      const launcher = units.find(u => u.flight?.some(b => b.id === a.id));
      const result = flightTime(a, d, 0, a.kind === 200 ? release(launcher.id) : undefined);
      assert.equal(result.status, "estimate");
      assert.ok(Number.isFinite(result.seconds) && result.seconds > 0);
    }
  }
});

test("三类曲线的首段斜率与回放发射俯仰角一致", () => {
  for (const [id, distance, height, pitch] of [
    [237, 1632.1592, -0.00988, 38.16098],
    [136, 883.6890, -0.00988, 68.32709],
    [15, 2993.4108, -0.000145, 41.40796],
  ]) {
    const actual = Math.atan(launchSlope(ammo.get(id), distance, height)) * 180 / Math.PI;
    assert.ok(Math.abs(actual - pitch) < 0.06);
  }
});

test("同一条 3 km 界面测距线换弹重算，普通炮弹受高差影响", () => {
  const shell = ammo.get(261);
  const t = dh => flightTime(shell, 1500, dh).seconds;
  assert.equal(t(0).toFixed(1), "4.5");
  assert.ok(t(-25) < t(0) && t(0) < t(25));
  assert.equal(flightTime(ammo.get(6), 1500, 0).status, "long");
  assert.equal(flightTime(ammo.get(15), 1500, 0).seconds.toFixed(1), "7.2");
  assert.equal(flightTime(ammo.get(34), 1500, 0).seconds.toFixed(1), "14.0");
});

test("短程火箭弹在加速阶段抵达，缺少发动机参数不猜测", () => {
  const a = ammo.get(178);
  const { seconds } = flightTime(a, a.min, 0);
  assert.ok(seconds < (a.top - a.velocity) / a.accel);
  const length = seconds * (a.velocity + seconds * a.accel / 2);
  assert.ok(Math.abs(length - a.min * Math.hypot(1, launchSlope(a, a.min, 0))) < 1e-6);
  assert.equal(flightTime({ ...a, accel: undefined }, a.min, 0).status, "unknown");
});

test("空射巡航从载机预设读取速度和高低空档，同型弹换飞机要重算", () => {
  const eagle = release(289), bomber = release(298);
  assert.equal(launchHeight(eagle.plane, false), 400);
  assert.equal(launchHeight(bomber.plane, false), 595);
  assert.equal(launchHeight(bomber.plane, true), 100);
  const t = shot => flightTime(ammo.get(302), 3000, 0, shot).seconds;
  assert.ok(t(eagle) < t(bomber));
  assert.ok(t(release(289, { boost: true })) < t(eagle));
  assert.ok(t(release(289, { low: true })) < t(eagle));
  assert.equal(t(release(298, { boost: true })), t(bomber));
});

test("空射巡航使用挂载和飞行参数，任意射程内可计算，换弹药编号不改变结果", () => {
  const jet = release(44);
  const a = ammo.get(477);
  const t = flightTime(a, 1234, 0, jet);
  assert.equal(t.status, "estimate");
  assert.deepEqual(t, flightTime({ ...a, id: -1 }, 1234, 0, jet));
  assert.equal(flightTime(a, 1234, 0).status, "unknown");
  assert.equal(flightTime(a, 1234, 0, release(44, { heading: 90 })).status, "unknown");
  for (const u of units) {
    for (const missile of u.flight ?? []) {
      if (missile.kind !== 200) continue;
      assert.equal(u.type, "Plane");
      assert.ok(u.airLaunch.speed > 0);
      assert.ok(missile.ignition > 0 && missile.guidance > missile.ignition);
      assert.equal(flightTime(missile, 2300, 0, release(u.id)).status, "estimate");
    }
  }
});

test("掉头延长航程，平地左右对称，转弯后沿飞行方向取样", () => {
  const a = ammo.get(339);
  const t = heading => flightTime(a, 4400, 0, release(331, { heading }));
  assert.ok(t(90).seconds > t(0).seconds + 1);
  assert.equal(t(-90).seconds, t(90).seconds);
  assert.ok(t(170).max - t(170).min > 0.5);
  let lateral = 0;
  const ground = (x, y) => {
    lateral = Math.max(lateral, Math.abs(y));
    return 100 + 70 * Math.exp(-(((x - 2100) / 160) ** 2));
  };
  const hill = flightTime(a, 4400, 0, release(331, { heading: 90, ground }));
  assert.ok(lateral > 200);
  assert.equal(hill.status, "estimate");
  assert.notEqual(hill.seconds, t(90).seconds);
});
