import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RepeatWrapping, LinearMipmapLinearFilter } from "three";
import { detailedCrown } from "../src/canopy.ts";
import { facadeStyle, wallBase } from "../src/facade.ts";
import { grassTexture } from "../src/grass.ts";

test("独立草地贴图共享相同像素，支持平铺和缩小过滤", () => {
  const a = grassTexture(), b = grassTexture();
  assert.notEqual(a, b);
  assert.equal(a.image.data, b.image.data);
  assert.equal(a.image.data.length, a.image.width * a.image.height * 2);
  assert.equal(a.wrapS, RepeatWrapping);
  assert.equal(a.wrapT, RepeatWrapping);
  assert.ok(a.generateMipmaps);
  assert.equal(a.minFilter, LinearMipmapLinearFilter);
  a.dispose();
  b.dispose();
});

test("附属体块使用简化屋面，非房屋、未知类别不画窗", () => {
  const boxes = [[0, 1, 0, 11, 2, 9], [0, 9, 0, 9, 10, 8]];
  assert.equal(facadeStyle("panel", "box", boxes, 0), -1);
  assert.equal(facadeStyle("panel", "box", boxes, 1), 1);
  assert.equal(facadeStyle("village", "box", boxes, 1), 2);
  assert.equal(facadeStyle("commercial", "box", boxes, 1), 3);
  assert.equal(facadeStyle("industrial", "box", boxes, 1), 4);
  assert.equal(facadeStyle("industrial", "cyl", boxes, 1), 0);
  assert.equal(facadeStyle("misc", "box", boxes, 1), 0);
  assert.equal(facadeStyle("unknown", "box", boxes, 1), 0);
});

test("排窗避开地下部分和裙楼，不受相邻独立体块影响", () => {
  const boxes = [[0, 1, 0, 11, 2, 9], [0, 9, 0, 9, 10, 8], [50, 5, 0, 4, 5, 3]];
  assert.equal(wallBase(boxes, 0, 1, .5), 1.5);
  assert.equal(wallBase(boxes, 1, 1, .5), 4);
  assert.equal(wallBase(boxes, 1, 1.5, .5), 6);
  assert.equal(wallBase(boxes, 2, 1, .5), .5);
  assert.equal(wallBase(boxes, 0, 1, 15), 4);
});

test("在建高楼按名称补全立面，内部体块不遮挡主楼下半段", () => {
  const file = new URL("../public/maps/chernyakhovsky-district/map.json", import.meta.url);
  const map = JSON.parse(readFileSync(file, "utf8"));
  const tower = map.buildings.types.find(b => b.name === "Building_construction_2");
  assert.ok(tower);
  const { cls, shape = "box", boxes, name } = tower;
  assert.equal(facadeStyle(cls, shape, boxes, 1, name), 5);
  assert.ok(Math.abs(wallBase(boxes, 1, 1, .5) - 1.03) < 1e-5);
});

test("筒仓环带只应用于圆柱体", () => {
  const boxes = [[0, 10, 0, 5, 10, 5]];
  assert.equal(facadeStyle("silo", "cyl", boxes, 0), 7);
  assert.equal(facadeStyle("silo", "sphere", boxes, 0), 0);
});

test("近景树冠保留与树干合并所需的顶点属性和归一化高度", () => {
  for (const kind of ["conifer", "broadleaf", "birch", "bush"]) {
    const crown = detailedCrown(kind);
    const count = crown.getAttribute("position").count;
    assert.ok(count > 0 && count <= 360 && count % 3 === 0);
    for (const attr of ["position", "normal", "color", "uv"]) {
      const buffer = crown.getAttribute(attr);
      assert.equal(buffer.count, count);
      assert.ok(buffer.array.every(Number.isFinite));
    }
    crown.computeBoundingBox();
    assert.ok(crown.boundingBox.min.y >= -.02);
    assert.ok(Math.abs(crown.boundingBox.max.y - 1) < .01);
    crown.dispose();
  }
});
