import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { gridAt, gridMessage, parseGrid, readGridMessage, GRID_STEP } from "../src/grid.ts";

const size = [9000, 6000];

test("地图内部边线归东南一格，最外沿仍在最后一格", () => {
  assert.equal(gridAt([0, 0], size).code, "A1");
  assert.equal(gridAt([499.99, 500], size).code, "A2");
  assert.equal(gridAt([500, 500], size).code, "B2");
  assert.equal(gridAt(size, size).code, "R12");
  assert.equal(gridAt([-1, 0], size), null);
  assert.equal(gridAt([9000, 6000.1], size), null);
  assert.deepEqual(parseGrid("B2", [600, 800]).center, [550, 650]);
});

test("格号识别兼容中文输入，按所在地图限制范围", () => {
  assert.equal(parseGrid("  ａ ０４ ", size).code, "A4");
  assert.equal(parseGrid("g13", [9000, 9000]).code, "G13");
  assert.equal(parseGrid("x12", [12000, 6000]).code, "X12");
  for (const text of ["G13", "S1", "A0", "A4见", "A4 B5", "AA1", "-4", "A1.5", ""]) {
    assert.equal(parseGrid(text, size), null);
  }
  assert.equal(readGridMessage("我们去 A4"), null);
  assert.equal(readGridMessage("📍 A4"), null);
});

test("每张地图的格心、行列、房间报点可以往返，地图名唯一", () => {
  const dir = new URL("../public/maps/", import.meta.url);
  const names = new Set();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const { nameZh, size } = JSON.parse(readFileSync(new URL(entry.name + "/map.json", dir), "utf8"));
    assert.ok(nameZh && !names.has(nameZh));
    names.add(nameZh);
    for (let x = 0; x < size[0]; x += GRID_STEP) {
      for (let y = 0; y < size[1]; y += GRID_STEP) {
        const cell = gridAt([x, y], size);
        assert.deepEqual(parseGrid(cell.code, size), cell);
        assert.deepEqual(gridAt(cell.center, size), cell);
        assert.deepEqual(readGridMessage(gridMessage(cell, nameZh)), { code: cell.code, mapName: nameZh });
        for (let digit = 1; digit <= 9; digit++) {
          const code = cell.code + "-" + digit;
          const fine = parseGrid(code, size);
          assert.deepEqual(gridAt(fine.center, size, true), fine);
          assert.deepEqual(gridAt(fine.center, size), cell);
          assert.deepEqual(readGridMessage(gridMessage(fine, nameZh)), { code, mapName: nameZh });
        }
      }
    }
  }
  assert.ok(names.size);
});

test("小键盘以地图北方朝上，边线归东南，最外沿不溢出", () => {
  const part = (x, y) => gridAt([x, y], size, true).code;
  assert.equal(part(0, 0), "A1-7");
  assert.equal(part(499, 0), "A1-9");
  assert.equal(part(250, 250), "A1-5");
  assert.equal(part(0, 499), "A1-1");
  assert.equal(part(499, 499), "A1-3");
  assert.equal(part(500 / 3, 500 / 3), "A1-5");
  assert.equal(part(1000 / 3, 1000 / 3), "A1-3");
  assert.equal(part(500, 500), "B2-7");
  assert.equal(part(...size), "R12-3");
  assert.equal(gridAt([600, 800], [600, 800], true).code, "B2-3");
  assert.deepEqual(parseGrid("B2-5", [600, 800]).center, [550, 650]);
});

test("新旧报点并存，兼容全角输入，拒绝无效后缀", () => {
  assert.equal(parseGrid(" ａ０４ － ７ ", size).code, "A4-7");
  assert.equal(parseGrid("a4—9", size).code, "A4-9");
  assert.equal(parseGrid("A4", size).sub, null);
  for (const text of ["A4-0", "A4-10", "A4-1-2", "A4-77", "A4-", "A4 7", "A4-1x"]) {
    assert.equal(parseGrid(text, size), null);
    assert.equal(readGridMessage("📍 " + text + " · 煤山"), null);
  }
  assert.equal(parseGrid("G13-9", size), null);
  assert.equal(parseGrid("G13-9", [9000, 9000]).code, "G13-9");
});
