import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PerspectiveCamera, Vector3 } from "three";
import { overviewCamera } from "../src/overview.ts";

test("3D 全图取景在宽屏、方屏和竖屏下都能容纳各地图四角，南北居中", () => {
  const maps = JSON.parse(readFileSync(new URL("../public/maps/index.json", import.meta.url), "utf8"));
  assert.ok(maps.length);
  for (const { size: [width, height], slug } of maps) {
    for (const aspect of [21 / 9, 16 / 9, 4 / 3, 1, 9 / 16]) {
      const cam = new PerspectiveCamera(45, aspect, 10, 100000);
      const frame = overviewCamera(width, height, aspect, cam.fov);
      cam.position.set(width / 2, frame.dy, frame.targetZ + frame.dz);
      cam.lookAt(width / 2, 0, frame.targetZ);
      cam.updateMatrixWorld();
      let sum = 0;
      for (const x of [0, width]) for (const z of [0, height]) {
        const p = new Vector3(x, 0, z).project(cam);
        assert.ok(Math.abs(p.x) < 0.911 && Math.abs(p.y) < 0.801 && Math.abs(p.z) < 1, slug);
        sum += p.y;
      }
      assert.ok(Math.abs(sum) < 1e-6, slug);
    }
  }
});
