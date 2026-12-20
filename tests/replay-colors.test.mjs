import assert from "node:assert/strict";
import { test } from "node:test";
import { ReplayColors, teamColor } from "../src/replay-colors.ts";
import { outlineMask, softenMask } from "../src/label-mask.ts";

const roster = [4, 2, 1, 0, 3].flatMap(slotIdx =>
  [1, 0].map(team => Object.freeze({ id: 10 * team + slotIdx, team, slotIdx })));

test("同一回放允许不同的我方和本人，槽位顺序与加载顺序无关", () => {
  const a = new ReplayColors(roster, 0, 0);
  const b = new ReplayColors(roster, 1, 12);
  const colors = (view, team) => [0, 1, 2, 3, 4].map(slot => view.player(team * 10 + slot, team));
  assert.deepEqual(colors(a, 0), ["#0023DA", "#00FF66", "#008F0E", "#B9FA74", "#062B00"]);
  assert.deepEqual(colors(b, 1), ["#00FF66", "#008F0E", "#0023DA", "#B9FA74", "#062B00"]);
  assert.deepEqual(colors(a, 1), ["#E52C23", "#FFB606", "#6A0400", "#DC7A76", "#FE5403"]);
  assert.deepEqual(colors(b, 0), colors(a, 1));
  assert.equal(b.key(0), "enemy");
  assert.equal(b.name(1), "Bravo · 我方");
  assert.equal(a.key(0), "own");
});

test("过期的本人选择回到首个槽位，缺少玩家时按当前我方着色", () => {
  assert.equal(new ReplayColors(roster, 0, 11).self, 0);
  assert.equal(new ReplayColors(roster, 1, -1).self, 10);
  const empty = new ReplayColors([], 1);
  assert.equal(empty.self, null);
  assert.equal(empty.player(45, 1), "#0023DA");
  assert.equal(empty.player(46, 0), teamColor(0, 1));
  assert.equal(teamColor(0, 1), "#E52C23");
});

test("兵牌着色层统一为轮廓，保留同图内的细线和镂空", () => {
  const render = rows => {
    const data = new Uint8ClampedArray(rows.join("").length * 4);
    for (const [i, pixel] of [...rows.join("")].entries()) data[4 * i + 3] = pixel === "#" ? 255 : 0;
    outlineMask(data, rows[0].length, rows.length);
    return data.filter((_, i) => i % 4 === 3);
  };
  const solid = ["#####...", "#####.#.", "#####.#.", "#####.#.", "#####..."];
  const open = ["#####...", "#...#.#.", "#...#.#.", "#...#.#.", "#####..."];
  const expected = Uint8ClampedArray.from(open.join(""), c => c === "#" ? 255 : 0);
  assert.deepEqual(render(solid), expected);
  assert.deepEqual(render(open), expected);
  const detail = ["#######", "#..#..#", "#..#..#", "#..#..#", "#######"];
  assert.deepEqual(render(detail), Uint8ClampedArray.from(detail.join(""), c => c === "#" ? 255 : 0));
});

test("标牌底衬的实心和闭合轮廓得到相同半透明内部，开放缺口保持透明", () => {
  function mask(solid, gap) {
    const data = new Uint8ClampedArray(7 * 7 * 4);
    for (let y = 1; y <= 5; y++) for (let x = 1; x <= 5; x++) {
      if (gap && x === 3 && y === 1) continue;
      if (solid || x === 1 || x === 5 || y === 1 || y === 5) data[(y * 7 + x) * 4 + 3] = 255;
    }
    softenMask(data, 7, 7);
    return data.filter((_, i) => i % 4 === 3);
  }
  const closed = mask(false, false);
  assert.deepEqual(closed, mask(true, false));
  assert.equal(closed[0], 0);
  assert.equal(closed[8], 255);
  assert.equal(closed[24], 168);
  assert.equal(mask(false, true)[24], 0);
});
