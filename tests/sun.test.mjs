import assert from "node:assert/strict";
import { test } from "node:test";
import { DirectionalLight, Mesh, Scene, Vector3 } from "three";
import { renderBuildingShadows, updateSun } from "../src/sun.ts";

test("日间远景缓存建筑阴影，镜头平移复用，失效、远近景切换后重绘", () => {
  const sun = new DirectionalLight();
  const focus = new Vector3(3000, 100, 2000);
  const center = new Vector3(4500, 100, 3000);
  const update = (span, on = true, day = true) => updateSun(sun, focus, span, on, day, center, 5600);
  const sh = sun.shadow;
  update(12000);
  assert.ok(sun.castShadow && !sh.autoUpdate && sh.needsUpdate);
  assert.deepEqual(sun.target.position, center);
  sh.needsUpdate = false; // 模拟 Three.js 完成本帧阴影贴图
  focus.x += 800;
  update(9800);
  assert.ok(!sh.needsUpdate);
  assert.deepEqual(sun.target.position, center);
  sh.needsUpdate = true;
  update(9800);
  assert.ok(sh.needsUpdate);
  update(2200);
  assert.ok(sh.autoUpdate && sun.castShadow);
  assert.ok(Math.abs(sh.bias) * (sh.camera.far - sh.camera.near) < 0.5);
  assert.deepEqual(sun.target.position, focus);
  update(12000);
  assert.ok(sh.needsUpdate && !sh.autoUpdate);
  update(12000, false);
  assert.ok(!sun.castShadow);
  update(12000, true, false);
  assert.ok(!sun.castShadow && sh.autoUpdate);
  assert.equal(sh.intensity, 1);
  update(12000);
  assert.ok(sh.needsUpdate && sun.castShadow);
});

test("远景只缓存建筑，绘制结束后恢复动态物体的投影开关", () => {
  const scene = new Scene();
  const sun = new DirectionalLight(), tree = new Mesh(), building = new Mesh(), off = new Mesh();
  building.userData.building = true;
  building.castShadow = tree.castShadow = sun.castShadow = true;
  scene.add(sun, tree, building, off);
  renderBuildingShadows(scene, () => {
    assert.ok(building.castShadow && sun.castShadow);
    assert.ok(!tree.castShadow && !off.castShadow);
  });
  assert.ok(tree.castShadow && !off.castShadow);
  assert.throws(() => renderBuildingShadows(scene, () => { throw new Error("test"); }), /test/);
  assert.ok(tree.castShadow && !off.castShadow);
});
