import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { optionIdsToMods, replaySmokeAmmo, resolveUnit } from "../src/units.ts";

const db = JSON.parse(readFileSync(new URL("../public/units.json", import.meta.url), "utf8"));
const units = new Map(db.units.map(u => [u.id, u]));

test("单位库标明游戏版本，所有可选单位都归属本阵营专精，改装默认值有效", () => {
  assert.match(db.gameVersion, /^\d+\.\d+\.\d+(?:\.\d+)?$/);
  assert.equal(units.size, db.units.length);
  const nations = new Map(db.specs.map(s => [s.id, s.nation]));
  const covered = new Set();
  for (const u of units.values()) {
    if (!u.hidden) assert.ok(u.specs.length, u.name);
    for (const id of u.specs) {
      assert.equal(nations.get(id), u.nation, u.name);
      if (!u.hidden) covered.add(id);
    }
    for (const m of u.mods ?? []) {
      const ids = new Set(m.opts.map(o => o.id));
      assert.equal(ids.size, m.opts.length, u.name);
      assert.ok(ids.has(m.def), u.name);
    }
  }
  assert.deepEqual(covered, new Set(nations.keys()));
});

test("新版机械化步兵的回放改装能切换班组、武器、生命与点数", () => {
  for (const [id, opt, variant, weapon, cost] of [
    [57, 3346, 707, "M3 MAAWS", 50],
    [146, 3348, 708, "M72A10 LAW", 55],
  ]) {
    const base = units.get(id);
    const child = units.get(variant);
    assert.ok(child.hidden);
    const changed = resolveUnit(base, optionIdsToMods(base, [opt]));
    assert.equal(base.cost, cost);
    assert.equal(base.arm[0], 30);
    assert.equal(changed.cost, 60);
    assert.equal(changed.arm[0], 35);
    assert.equal(changed.name, child.name);
    assert.deepEqual(changed.weapons, child.weapons);
    assert.ok(changed.weapons.some(w => w.n === weapon));
    assert.ok(!base.weapons.some(w => w.n === weapon));
  }
});

test("机动规划和空射巡航预设读取更新后的车速与导弹限速", () => {
  assert.deepEqual(units.get(15).speed, [60, 45]);
  for (const [id, ammo] of [[317, 453], [293, 902], [299, 901]]) {
    assert.equal(units.get(id).flight.find(a => a.id === ammo).top, 300);
  }
});

test("回放的间射烟幕时长区分弹种，载具自烟另行处理", () => {
  for (const version of ["1.3.0", "1.3.0.1"]) {
    const old = replaySmokeAmmo(version, db.artillerySmoke);
    assert.ok(Object.values(old).every(a => a.durMs === 60000));
    assert.equal(old[73].r, 30);
  }
  const smoke = replaySmokeAmmo("1.5.0.1", db.artillerySmoke);
  assert.equal(replaySmokeAmmo("1.5.0", db.artillerySmoke), smoke);
  assert.equal(replaySmokeAmmo(undefined, db.artillerySmoke), smoke);
  assert.equal(smoke[132].durMs, 30000);
  assert.equal(smoke[87].durMs, 40000);
  assert.equal(smoke[149].durMs, 60000);
  assert.deepEqual(smoke[73], { r: 30, durMs: 40000, speed: 280 });
  assert.equal(smoke[268], undefined);
});
